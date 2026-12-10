// Shared runtime configuration for the JxtTap driver app.
//
// Auth and tracking talk to the deployed backend. Point BASE_URL at your local
// machine (e.g. http://10.0.2.2:3000 on an Android emulator) during development.

export const BASE_URL = 'https://jxt-tap.onrender.com';

// Demo driver seeded by backend/src/db/seed.js.
export const DRIVER = {
  id: 1,
  name: 'Tadesse Girma',
};

// Adaptive ping cadence: faster while the bus moves, slower when stopped.
export const PING_INTERVAL_MOVING_MS = 20_000;
export const PING_INTERVAL_STOPPED_MS = 60_000;
export const MOVING_SPEED_KMH = 5;
export const MAX_PING_BATCH = 100;

// Cap on queued pings when offline. When it fills, the oldest pings are
// dropped; paid fares are kept in a separate table and always sync first.
export const MAX_PENDING_PINGS = 5000;
