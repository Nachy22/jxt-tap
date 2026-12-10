import { BASE_URL } from '../config';
import { getDeviceToken } from './DeviceToken';

export type TransactionResult =
  | {
      success: true;
      fare: string;
      cardUid: string;
      routeStage: string;
      remainingBalance: string;
    }
  | {
      success: false;
      reason: string;
      cardBalance: string;
      fare: string;
      cardUid: string;
      routeStage: string;
    };

export type DriverSummary = {
  total: string;
  trips: number;
};

export type FareTransaction = {
  id: string;
  time: string;
  route: string;
  fare: number;
};

export type DriverInfo = {
  id: number;
  name: string;
  routeId: number;
  routeName: string;
  vehicleId: string | null;
  currentLeg: string | null;
  fromStopId: number | null;
  toStopId: number | null;
};

export type RouteLeg = {
  fromStopId: number;
  toStopId: number;
  label: string;
  fare: string;
};

export type OccupancyState = 'empty' | 'seats' | 'standing' | 'full';

export type Occupancy = {
  vehicleId: string;
  routeId: string | null;
  estimatedLoad: number;
  capacity: number;
  standingAllowance: number;
  state: OccupancyState;
  confidence: number;
  source: 'estimate' | 'manual';
  updatedAt: string;
};

export type HazardType =
  | 'accident'
  | 'flooding'
  | 'roadblock'
  | 'broken_road'
  | 'police_stop';

export type Hazard = {
  hazard_id: string;
  event_id?: string;
  type: HazardType;
  route_id: string;
  route_segment_id: string | null;
  severity: 'moderate' | 'severe';
  reporter_vehicle_id: string | null;
  recorded_at: string;
  received_at?: string;
  expires_at: string;
  cleared_at: string | null;
  confirmation_count: number;
  lat: number;
  lng: number;
};

export type NearbyOccupancy = {
  state: 'empty' | 'seats' | 'standing' | 'full' | 'unknown';
  estimated_load: number;
  source: 'estimate' | 'manual';
  is_stale: boolean;
};

export type NearbyBus = {
  vehicle_id: string;
  route_id?: string;
  direction?: 'forward' | 'reverse' | 'unknown';
  position?: { lat: number; lng: number } | null;
  eta_minutes?: number | null;
  occupancy?: NearbyOccupancy;
  updated_at?: string | null;
  age_sec?: number | null;
  gap_sec?: number | null;
};

export type NearbyBuses = {
  vehicle_id: string;
  route_id?: string;
  direction?: 'forward' | 'reverse' | 'unknown';
  ahead: NearbyBus | null;
  behind: NearbyBus | null;
  bunching_ahead: boolean;
  gap_behind: boolean;
  sms_preview: string;
  updated_at?: string | null;
  age_sec?: number | null;
};

export type HazardReport = {
  event_id: string;
  type: HazardType;
  route_id: string;
  vehicle_id: string;
  reporter_vehicle_id?: string;
  route_segment_id?: string | null;
  lat: number;
  lng: number;
  speed_kmh?: number | null;
  recorded_at: string;
  source?: 'device' | 'sim';
};

export type RoughnessSpike = {
  event_id: string;
  vehicle_id: string;
  route_id: string;
  route_segment_id?: string | null;
  lat: number;
  lng: number;
  speed_kmh: number | null;
  vertical_acceleration_mps2: number;
  intensity?: number;
  recorded_at: string;
  source?: 'device' | 'sim';
};

export type Ping = {
  ping_id: string;
  vehicleId: string;
  routeId: string;
  lat: number;
  lng: number;
  speedKmh: number | null;
  heading: number | null;
  accuracy: number | null;
  timestamp: string;
  source?: 'device' | 'sim';
};

export type DeviceRegistration = {
  deviceId: string;
  driverId: number;
  vehicleId: string;
  token: string;
};

const authHeaders = async (): Promise<Record<string, string>> => {
  const token = await getDeviceToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
};

const apiFetch = async (path: string, init: RequestInit = {}) => {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(await authHeaders()),
    ...((init.headers as Record<string, string>) || {}),
  };
  return fetch(`${BASE_URL}${path}`, { ...init, headers });
};

// --- Devices ---------------------------------------------------------------

export const registerDevice = async (
  driverId: number,
  vehicleId: string,
  conductorPhone?: string | null,
  smsConsent = false,
): Promise<DeviceRegistration | null> => {
  try {
    const response = await fetch(`${BASE_URL}/api/v1/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        driverId,
        vehicleId,
        conductorPhone: conductorPhone || null,
        smsConsent,
      }),
    });
    if (!response.ok) return null;
    return (await response.json()) as DeviceRegistration;
  } catch (error) {
    console.error('Network error calling /api/v1/devices/register:', error);
    return null;
  }
};

// --- Telemetry -------------------------------------------------------------

export const sendPings = async (pings: Ping[]): Promise<boolean> => {
  try {
    const response = await apiFetch('/api/v1/pings', {
      method: 'POST',
      body: JSON.stringify({ pings }),
    });
    return response.ok;
  } catch (error) {
    console.error('Network error calling /api/v1/pings:', error);
    return false;
  }
};

// --- Alerts ----------------------------------------------------------------

export const acknowledgeAlert = async (alertId: string): Promise<boolean> => {
  try {
    const response = await apiFetch(
      `/api/v1/alerts/${encodeURIComponent(alertId)}/ack`,
      { method: 'POST' },
    );
    return response.ok;
  } catch (error) {
    console.error('Network error acknowledging alert:', error);
    return false;
  }
};

// --- Hazards + road roughness -----------------------------------------------

export const sendHazardReport = async (report: HazardReport): Promise<boolean> => {
  try {
    const response = await apiFetch('/api/v1/hazards', {
      method: 'POST',
      body: JSON.stringify(report),
    });
    return response.ok;
  } catch (error) {
    console.error('Network error calling /api/v1/hazards:', error);
    return false;
  }
};

export const confirmHazard = async (
  hazardId: string,
  payload: { confirm_event_id: string; vehicle_id: string; recorded_at: string; event_id?: string },
): Promise<boolean> => {
  try {
    const response = await apiFetch(`/api/v1/hazards/${encodeURIComponent(hazardId)}/confirm`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return response.ok;
  } catch (error) {
    console.error('Network error confirming hazard:', error);
    return false;
  }
};

export const getNearbyBuses = async (vehicleId: string): Promise<NearbyBuses | null> => {
  try {
    const response = await apiFetch(`/api/v1/vehicles/${encodeURIComponent(vehicleId)}/neighbors`);
    if (!response.ok) return null;
    return (await response.json()) as NearbyBuses;
  } catch (error) {
    console.error('Network error reading nearby buses:', error);
    return null;
  }
};

export const getCurrentRouteSegmentId = async (vehicleId: string): Promise<string | null> => {
  try {
    const response = await apiFetch(`/api/v1/vehicles/${encodeURIComponent(vehicleId)}/route-segment`);
    if (!response.ok) return null;
    const data = await response.json();
    return data.route_segment_id || null;
  } catch (error) {
    console.error('Network error reading current route segment:', error);
    return null;
  }
};

export const getHazards = async (includeCleared = true): Promise<Hazard[]> => {
  try {
    const response = await apiFetch(`/api/v1/hazards?includeCleared=${includeCleared ? 'true' : 'false'}`);
    if (!response.ok) return [];
    const data = await response.json();
    return (data.hazards || []) as Hazard[];
  } catch (error) {
    console.error('Network error reading hazards:', error);
    return [];
  }
};

export const sendRoughnessSpikes = async (events: RoughnessSpike[]): Promise<boolean> => {
  if (events.length === 0) return true;
  try {
    const response = await apiFetch('/api/v1/telemetry/roughness', {
      method: 'POST',
      body: JSON.stringify({ events }),
    });
    return response.ok;
  } catch (error) {
    console.error('Network error calling /api/v1/telemetry/roughness:', error);
    return false;
  }
};

// --- Occupancy --------------------------------------------------------------

export const getVehicleOccupancy = async (
  vehicleId: string,
): Promise<Occupancy | null> => {
  try {
    const response = await apiFetch(
      `/api/v1/vehicles/${encodeURIComponent(vehicleId)}/occupancy`,
    );
    if (!response.ok) return null;
    return await response.json();
  } catch (error) {
    console.error('Network error reading occupancy:', error);
    return null;
  }
};

export const submitOccupancyOverride = async (
  vehicleId: string,
  state: OccupancyState,
): Promise<Occupancy | null> => {
  try {
    const response = await apiFetch(
      `/api/v1/vehicles/${encodeURIComponent(vehicleId)}/occupancy/override`,
      { method: 'POST', body: JSON.stringify({ state }) },
    );
    if (!response.ok) return null;
    return await response.json();
  } catch (error) {
    console.error('Network error applying occupancy override:', error);
    return null;
  }
};

export const resetOccupancy = async (vehicleId: string): Promise<boolean> => {
  try {
    const response = await apiFetch(
      `/api/v1/vehicles/${encodeURIComponent(vehicleId)}/occupancy/reset`,
      { method: 'POST' },
    );
    return response.ok;
  } catch (error) {
    console.error('Network error resetting occupancy:', error);
    return false;
  }
};

export const setVehicleShift = async (
  vehicleId: string,
  active: boolean,
): Promise<boolean> => {
  try {
    const response = await apiFetch(
      `/api/v1/vehicles/${encodeURIComponent(vehicleId)}/shift`,
      { method: 'POST', body: JSON.stringify({ active }) },
    );
    return response.ok;
  } catch (error) {
    console.error('Network error updating shift:', error);
    return false;
  }
};

export const submitCashFareOccupancy = async (payload: {
  vehicleId: string;
  routeId: number;
  fromStopId: number;
  toStopId: number;
}): Promise<boolean> => {
  try {
    const response = await apiFetch('/api/v1/occupancy/cash', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return response.ok;
  } catch (error) {
    console.error('Network error recording cash fare occupancy:', error);
    return false;
  }
};

// --- Fares -----------------------------------------------------------------

export const processTransaction = async (
  cardUid: string,
  driverId: number,
): Promise<TransactionResult | null> => {
  try {
    const response = await apiFetch('/transactions', {
      method: 'POST',
      body: JSON.stringify({ cardUid, driverId }),
    });

    const data = await response.json();

    if (!response.ok) {
      console.error('Transaction request failed:', data);
      return null;
    }

    return data;
  } catch (error) {
    console.error('Network error calling /transactions:', error);
    return null;
  }
};

export const getDriverSummary = async (
  driverId: number,
): Promise<DriverSummary | null> => {
  try {
    const response = await apiFetch(`/driver/${driverId}/summary`);
    if (!response.ok) return null;
    return await response.json();
  } catch (error) {
    console.error('Network error calling /driver/summary:', error);
    return null;
  }
};

export const getDriverTransactions = async (
  driverId: number,
): Promise<FareTransaction[] | null> => {
  try {
    const response = await apiFetch(`/driver/${driverId}/transactions`);
    if (!response.ok) return null;
    return await response.json();
  } catch (error) {
    console.error('Network error calling /driver/transactions:', error);
    return null;
  }
};

export const getDriverInfo = async (
  driverId: number,
): Promise<DriverInfo | null> => {
  try {
    const response = await apiFetch(`/driver/${driverId}`);
    if (!response.ok) return null;
    return await response.json();
  } catch (error) {
    console.error('Network error calling /driver:', error);
    return null;
  }
};

export const getRouteLegs = async (
  routeId: number,
): Promise<RouteLeg[] | null> => {
  try {
    const response = await apiFetch(`/routes/${routeId}/legs`);
    if (!response.ok) return null;
    return await response.json();
  } catch (error) {
    console.error('Network error calling /routes/legs:', error);
    return null;
  }
};

export const setCurrentLeg = async (
  driverId: number,
  fromStopId: number,
  toStopId: number,
): Promise<boolean> => {
  try {
    const response = await apiFetch(`/driver/${driverId}/current-leg`, {
      method: 'PATCH',
      body: JSON.stringify({ fromStopId, toStopId }),
    });
    return response.ok;
  } catch (error) {
    console.error('Network error calling /driver/current-leg:', error);
    return false;
  }
};
