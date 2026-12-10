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
