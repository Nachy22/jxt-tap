import { getSetting, setSetting } from './OfflineDb';
import { registerDevice } from './ApiService';

async function setting(key: string) {
  return (await getSetting(key)) || null;
}

// Registers this phone once per driver/vehicle and keeps the bearer token in
// the local SQLite store. In DEMO_MODE the backend accepts writes without it,
// but registering anyway means the app works unchanged when auth is enforced.
export const ensureDeviceRegistered = async (
  driverId: number,
  vehicleId: string,
  conductorPhone?: string | null,
  smsConsent = false,
): Promise<boolean> => {
  const token = await setting('device_token');
  const storedDriver = await setting('device_driver_id');
  const storedVehicle = await setting('device_vehicle_id');
  const storedPhone = await setting('conductor_phone');
  const registeredPhone = await setting('registered_conductor_phone');
  const registeredConsent = (await setting('registered_sms_consent')) === '1';

  const tokenMatches =
    token && storedDriver === String(driverId) && storedVehicle === vehicleId;

  // Simple restart path: no provisioning change requested.
  if (tokenMatches && conductorPhone === undefined && !smsConsent) return true;

  const requestedPhone = conductorPhone === undefined ? storedPhone : conductorPhone;
  const requestedConsent = smsConsent;
  const effectivePhone = requestedConsent ? requestedPhone?.trim() || '' : '';

  if (
    tokenMatches &&
    registeredConsent === requestedConsent &&
    (registeredPhone || '') === effectivePhone
  ) {
    return true;
  }

  const registration = await registerDevice(
    driverId,
    vehicleId,
    effectivePhone || null,
    requestedConsent,
  );
  if (!registration) return false;

  await Promise.all([
    setSetting('device_token', registration.token),
    setSetting('device_id', registration.deviceId),
    setSetting('device_driver_id', String(driverId)),
    setSetting('device_vehicle_id', registration.vehicleId),
    setSetting('registered_conductor_phone', effectivePhone || ''),
    setSetting('registered_sms_consent', requestedConsent ? '1' : '0'),
  ]);
  return true;
};
