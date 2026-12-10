import { PermissionsAndroid, Platform } from 'react-native';
import BackgroundActions from 'react-native-background-actions';
import Geolocation from '@react-native-community/geolocation';
import { accelerometer, setUpdateIntervalForType } from 'react-native-sensors';

import {
  MAX_PING_BATCH,
  MOVING_SPEED_KMH,
  PING_INTERVAL_MOVING_MS,
  PING_INTERVAL_STOPPED_MS,
} from '../config';
import {
  getQueuedHazardEvents,
  getQueuedPingCount,
  getQueuedPings,
  getQueuedRoughness,
  getSetting,
  queuePing,
  queueRoughnessEvent,
  removeQueuedHazardEvents,
  removeQueuedPings,
  removeQueuedRoughness,
  setSetting,
} from './OfflineDb';
import { ensureDeviceRegistered } from './DeviceService';
import { confirmHazard, sendHazardReport, sendPings, sendRoughnessSpikes, setVehicleShift } from './ApiService';
import { syncPendingOccupancy, requestOccupancyReset } from './OccupancyService';

export type TrackingState = {
  active: boolean;
  startedAt: string | null;
  lastPingAt: string | null; // last location fix
  lastSyncedAt: string | null; // last ping the server accepted
  queued: number;
  lastError: string | null;
};

export type Position = {
  latitude: number;
  longitude: number;
  speed?: number | null; // metres per second
  heading?: number | null; // degrees
  accuracy?: number | null; // metres
};

export type TrackingParams = {
  driverId: number;
  vehicleId: string;
  routeId: number;
};

// --- ping ids ---------------------------------------------------------------

// Client-generated UUID v4 (pure JS; no crypto polyfill needed).
export function uuidV4(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, ch => {
    const random = Math.floor(Math.random() * 16);
    if (ch === 'x') return random.toString(16);
    return ((random % 4) + 8).toString(16);
  });
}

// --- state + listeners -----------------------------------------------------

let state: TrackingState = {
  active: false,
  startedAt: null,
  lastPingAt: null,
  lastSyncedAt: null,
  queued: 0,
  lastError: null,
};

type Listener = (s: TrackingState) => void;
const listeners = new Set<Listener>();

export const subscribeTracking = (listener: Listener) => {
  listeners.add(listener);
  listener(state);
  return () => {
    listeners.delete(listener);
  };
};

function patchState(partial: Partial<TrackingState>) {
  state = { ...state, ...partial };
  listeners.forEach(l => l(state));
}

async function refreshQueued() {
  try {
    patchState({ queued: await getQueuedPingCount() });
  } catch {
    /* local db may not be ready */
  }
}

// --- permissions -----------------------------------------------------------

async function requestLocationPermissions(): Promise<boolean> {
  if (Platform.OS === 'android') {
    const basic = await PermissionsAndroid.requestMultiple([
      PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION,
      PermissionsAndroid.PERMISSIONS.ACCESS_COARSE_LOCATION,
    ]);
    const granted =
      basic[PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION] ===
        PermissionsAndroid.RESULTS.GRANTED ||
      basic[PermissionsAndroid.PERMISSIONS.ACCESS_COARSE_LOCATION] ===
        PermissionsAndroid.RESULTS.GRANTED;
    if (!granted) return false;

    // Background location is requested separately (Android 10+); it needs
    // location above granted first. Some phones route this to settings.
    try {
      await PermissionsAndroid.request('android.permission.ACCESS_BACKGROUND_LOCATION');
    } catch {
      /* not enforced on every API level */
    }

    // Foreground-service notification on Android 13+
    const androidVersion =
      typeof Platform.Version === 'number'
        ? Platform.Version
        : parseInt(String(Platform.Version), 10);
    if (androidVersion >= 33) {
      try {
        await PermissionsAndroid.request('android.permission.POST_NOTIFICATIONS');
      } catch {
        /* non-fatal */
      }
    }
    return true;
  }

  if (Platform.OS === 'ios') {
    Geolocation.setRNConfiguration({
      skipPermissionRequests: false,
      authorizationLevel: 'always',
      enableBackgroundLocationUpdates: true,
      locationProvider: 'auto',
    });
    return await new Promise(resolve => {
      try {
        Geolocation.requestAuthorization(
          () => resolve(true),
          () => resolve(false),
        );
      } catch {
        resolve(false);
      }
    });
  }

  return true;
}

// --- location --------------------------------------------------------------

export function getCurrentPosition(): Promise<{ coords: Position; timestamp?: number }> {
  return new Promise((resolve, reject) => {
    Geolocation.getCurrentPosition(
      (pos: { coords: Position; timestamp?: number }) => resolve(pos),
      (error: unknown) => reject(error),
      { enableHighAccuracy: true, timeout: 20_000, maximumAge: 5_000 },
    );
  });
}

// --- pings -----------------------------------------------------------------

async function recordFix(
  params: TrackingParams,
  pos: Position,
  deviceTimestampMs?: number,
) {
  const speedMps = typeof pos.speed === 'number' && pos.speed >= 0 ? pos.speed : null;
  const speedKmh = speedMps === null ? null : Math.round(speedMps * 3.6 * 10) / 10;
  const recordedAt =
    typeof deviceTimestampMs === 'number' && deviceTimestampMs > 0
      ? new Date(deviceTimestampMs).toISOString()
      : new Date().toISOString();

  lastKnownPosition = pos;

  await queuePing({
    ping_id: uuidV4(),
    vehicle_id: params.vehicleId,
    route_id: `R${params.routeId}`,
    lat: pos.latitude,
    lng: pos.longitude,
    speed_kmh: speedKmh,
    heading:
      typeof pos.heading === 'number' && pos.heading >= 0 ? pos.heading : null,
    accuracy: typeof pos.accuracy === 'number' ? pos.accuracy : null,
    recorded_at: recordedAt,
  });

  patchState({ lastPingAt: new Date().toISOString(), lastError: null });
  await refreshQueued();
  return speedKmh ?? 0;
}

export const flushPendingHazards = async (): Promise<boolean> => {
  try {
    for (;;) {
      const queued = await getQueuedHazardEvents(50);
      if (queued.length === 0) break;
      const sentIds: number[] = [];
      for (const item of queued) {
        const payload = JSON.parse(item.payload);
        const ok = item.kind === 'confirm'
          ? await confirmHazard(String(payload.hazard_id || payload.hazardId), payload)
          : await sendHazardReport(payload);
        if (!ok) break;
        sentIds.push(item.id);
      }
      if (sentIds.length > 0) await removeQueuedHazardEvents(sentIds);
      if (sentIds.length < queued.length || queued.length < 50) break;
    }
    return (await getQueuedHazardEvents(1)).length === 0;
  } catch (error) {
    console.error('Hazard sync failed:', error);
    return false;
  }
};

export const flushPendingRoughness = async (): Promise<boolean> => {
  try {
    for (;;) {
      const queued = await getQueuedRoughness(ROUGHNESS_BATCH_MAX);
      if (queued.length === 0) break;
      const events = queued.map(item => JSON.parse(item.payload));
      const ok = await sendRoughnessSpikes(events);
      if (!ok) break;
      await removeQueuedRoughness(queued.map(item => item.id));
      if (queued.length < ROUGHNESS_BATCH_MAX) break;
    }
    return true;
  } catch (error) {
    console.error('Roughness sync failed:', error);
    return false;
  }
};

// Sends queued pings in chronological order, in batches, oldest first. Stops
// at the first failure, leaving the rest queued. Sent pings are deleted only
// after the server accepted them; the backend ignores duplicate ping_ids.
export const flushPendingPings = async (): Promise<boolean> => {
  try {
    for (;;) {
      const queued = await getQueuedPings(MAX_PING_BATCH);
      if (queued.length === 0) break;

      const pings = queued.map(p => ({
        ping_id: p.ping_id,
        vehicleId: p.vehicle_id,
        routeId: p.route_id,
        lat: p.lat,
        lng: p.lng,
        speedKmh: p.speed_kmh,
        heading: p.heading,
        accuracy: p.accuracy,
        timestamp: p.recorded_at,
        source: 'device' as const,
      }));

      const ok = await sendPings(pings);
      if (!ok) break;

      await removeQueuedPings(queued.map(p => p.id));
      patchState({ lastSyncedAt: new Date().toISOString(), lastError: null });
      await refreshQueued();
      if (queued.length < MAX_PING_BATCH) break;
    }
    await syncPendingOccupancy();
    await flushPendingHazards();
    await flushPendingRoughness();
    return (await getQueuedPingCount()) === 0;
  } catch (error) {
    console.error('Ping sync failed:', error);
    patchState({ lastError: 'Could not sync location' });
    return false;
  }
};

// --- trip loop -------------------------------------------------------------

let tripParams: TrackingParams | null = null;
let foregroundTimeout: ReturnType<typeof setTimeout> | null = null;
let currentSpeedKmh = 0;
let startedBackground = false;
let foregroundRunning = false;
let lastKnownPosition: Position | null = null;
let accelerometerSubscription: { unsubscribe: () => void } | null = null;
let roughnessFlushTimer: ReturnType<typeof setInterval> | null = null;
let lastRoughnessSpikeAt = 0;

const ROUGHNESS_SAMPLE_INTERVAL_MS = 200;
const ROUGHNESS_SPIKE_THRESHOLD_MPS2 = 2.5;
const ROUGHNESS_MIN_SPIKE_GAP_MS = 500;
const ROUGHNESS_BATCH_MAX = 50;
const ROUGHNESS_FLUSH_INTERVAL_MS = 30_000;
const GRAVITY_MPS2 = 9.80665;

export type VerticalAccelerationSample = { x: number; y: number; z: number; timestamp?: number };

export function isVerticalAccelerationSpike(
  sample: VerticalAccelerationSample,
  thresholdMps2 = ROUGHNESS_SPIKE_THRESHOLD_MPS2,
): boolean {
  if (!Number.isFinite(sample.z)) return false;
  return Math.abs(Math.abs(sample.z) - GRAVITY_MPS2) >= thresholdMps2;
}

const sleep = (ms: number) =>
  new Promise<void>(resolve => {
    setTimeout(resolve, ms);
  });

async function trackTick(): Promise<void> {
  if (!tripParams) return;
  try {
    const pos = await getCurrentPosition();
    currentSpeedKmh = await recordFix(tripParams, pos.coords, pos.timestamp);
    setAccelerometerCapture(currentSpeedKmh >= MOVING_SPEED_KMH);
  } catch {
    // No fix (tunnel, basement, timeout); keep queued pings.
    patchState({ lastError: 'No location fix' });
    setAccelerometerCapture(false);
  }
  await flushPendingPings(); // retry whatever is queued
}

function currentIntervalMs(): number {
  return currentSpeedKmh >= MOVING_SPEED_KMH
    ? PING_INTERVAL_MOVING_MS
    : PING_INTERVAL_STOPPED_MS;
}

async function backgroundTask() {
  while (BackgroundActions.isRunning()) {
    await trackTick();
    await sleep(currentIntervalMs());
  }
}

async function foregroundLoop() {
  foregroundRunning = true;
  while (foregroundRunning) {
    await trackTick();
    await sleep(currentIntervalMs());
  }
}

function handleAccelerometer(sample: VerticalAccelerationSample) {
  if (!tripParams || currentSpeedKmh < MOVING_SPEED_KMH) return;
  if (!isVerticalAccelerationSpike(sample)) return;
  if (!lastKnownPosition) return;

  const now = Date.now();
  if (now - lastRoughnessSpikeAt < ROUGHNESS_MIN_SPIKE_GAP_MS) return;
  lastRoughnessSpikeAt = now;

  const eventId = uuidV4();
  const recordedAt = new Date().toISOString();
  const payload = {
    event_id: eventId,
    vehicle_id: tripParams.vehicleId,
    route_id: `R${tripParams.routeId}`,
    route_segment_id: null,
    lat: lastKnownPosition.latitude,
    lng: lastKnownPosition.longitude,
    speed_kmh: currentSpeedKmh,
    vertical_acceleration_mps2: sample.z,
    acceleration_mps2: sample.z,
    intensity: Math.max(0, Math.abs(Math.abs(sample.z) - GRAVITY_MPS2) / ROUGHNESS_SPIKE_THRESHOLD_MPS2),
    recorded_at: recordedAt,
    source: 'device',
  };

  queueRoughnessEvent(payload).catch(error => console.error('Could not queue roughness:', error));
}

function setAccelerometerCapture(enabled: boolean) {
  if (enabled && !accelerometerSubscription) {
    try {
      setUpdateIntervalForType('accelerometer', ROUGHNESS_SAMPLE_INTERVAL_MS);
      accelerometerSubscription = accelerometer.subscribe(handleAccelerometer);
    } catch (error) {
      console.warn('Accelerometer roughness sensing unavailable:', error);
      accelerometerSubscription = null;
    }
  } else if (!enabled && accelerometerSubscription) {
    accelerometerSubscription.unsubscribe();
    accelerometerSubscription = null;
  }
}

function startRoughnessSensing() {
  if (roughnessFlushTimer) return;
  roughnessFlushTimer = setInterval(() => {
    flushPendingRoughness().catch(() => {});
  }, ROUGHNESS_FLUSH_INTERVAL_MS);
}

function stopRoughnessSensing() {
  setAccelerometerCapture(false);
  if (roughnessFlushTimer) {
    clearInterval(roughnessFlushTimer);
    roughnessFlushTimer = null;
  }
}

async function persistActive(active: boolean, params?: TrackingParams) {
  await setSetting('tracking_active', active ? '1' : '0');
  if (params) await setSetting('tracking_params', JSON.stringify(params));
}

// --- public API ------------------------------------------------------------

export const startTrip = async (params: TrackingParams): Promise<void> => {
  if (state.active) return;

  const permitted = await requestLocationPermissions();
  if (!permitted) {
    patchState({ lastError: 'Location permission denied' });
    throw new Error('Location permission denied');
  }

  tripParams = params;

  try {
    const smsConsentSetting = (await getSetting('sms_consent')) === '1';
    const conductorPhone = smsConsentSetting
      ? await getSetting('conductor_phone')
      : null;
    await ensureDeviceRegistered(
      params.driverId,
      params.vehicleId,
      conductorPhone,
      smsConsentSetting,
    );
  } catch {
    /* registration retries are harmless; demo mode needs no token */
  }

  setVehicleShift(params.vehicleId, true).catch(() => {});

  const startedAt = new Date().toISOString();
  patchState({
    active: true,
    startedAt,
    lastError: null,
  });
  await persistActive(true, params);
  startRoughnessSensing();
  await flushPendingPings();

  try {
    startedBackground = true;
    await BackgroundActions.start(backgroundTask, {
      taskName: 'JxtTap trip tracking',
      taskTitle: 'Tracking on',
      taskDesc: 'Sharing live position with your dispatcher',
      taskIcon: { name: 'ic_launcher', type: 'mipmap' },
      color: '#026B6B',
      linkingURI: '',
      foregroundServiceType: ['location'],
      parameters: params,
    });
  } catch (error) {
    startedBackground = false;
    console.warn('Background tracking unavailable; foreground only:', error);
    foregroundLoop().catch(loopError => {
      console.error('Foreground tracking stopped:', loopError);
    }); // runs while the app is in the foreground
  }
};

export const stopTrip = async (): Promise<void> => {
  const vehicleId = tripParams?.vehicleId || null;
  tripParams = null;
  stopRoughnessSensing();

  if (startedBackground) {
    try {
      await BackgroundActions.stop();
    } catch {
      /* already stopped */
    }
    startedBackground = false;
  }
  foregroundRunning = false;
  if (foregroundTimeout) {
    clearTimeout(foregroundTimeout);
    foregroundTimeout = null;
  }

  patchState({ active: false, startedAt: null });
  if (vehicleId) await setVehicleShift(vehicleId, false).catch(() => {});
  await persistActive(false);
  await flushPendingPings(); // push anything still queued
  if (vehicleId) await requestOccupancyReset(vehicleId); // forced empty on trip stop
};

// Re-start tracking after an app restart if a trip was active.
export const resumeTrackingIfActive = async (): Promise<void> => {
  try {
    const active = await getSetting('tracking_active');
    if (active !== '1' || state.active) return;
    const raw = await getSetting('tracking_params');
    if (!raw) return;
    const params = JSON.parse(raw) as TrackingParams;
    await startTrip(params);
  } catch {
    /* conductor can restart */
  }
};
