import { getSetting } from './OfflineDb';

// Reads the device token issued by POST /api/v1/devices.
export const getDeviceToken = async (): Promise<string | null> =>
  getSetting('device_token');
