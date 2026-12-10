import { open } from '@op-engineering/op-sqlite';
import { MAX_PENDING_PINGS } from '../config';

const db = open({ name: 'jxttap-offline.db' });

// Create the offline tables if they don't exist yet
db.execute(`
  CREATE TABLE IF NOT EXISTS pending_transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    card_uid TEXT NOT NULL,
    driver_id INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
`);

db.execute(`
  CREATE TABLE IF NOT EXISTS pending_pings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ping_id TEXT NOT NULL UNIQUE,
    vehicle_id TEXT NOT NULL,
    route_id TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    speed_kmh REAL,
    heading REAL,
    accuracy REAL,
    recorded_at TEXT NOT NULL
  );
`);

db.execute(`
  CREATE TABLE IF NOT EXISTS alert_history (
    alert_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    subtype TEXT,
    route_id TEXT,
    segment_id TEXT,
    lat REAL,
    lng REAL,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL,
    acknowledged INTEGER NOT NULL DEFAULT 0
  );
`);

db.execute(`
  CREATE TABLE IF NOT EXISTS pending_occupancy (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action_type TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`);

db.execute(`
  CREATE TABLE IF NOT EXISTS pending_hazards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('report', 'confirm')),
    payload TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`);

db.execute(`
  CREATE TABLE IF NOT EXISTS pending_roughness (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    payload TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`);

db.execute(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

export type PendingTransaction = {
  id: number;
  card_uid: string;
  driver_id: number;
  created_at: string;
};

export type PendingPing = {
  id: number;
  ping_id: string;
  vehicle_id: string;
  route_id: string;
  lat: number;
  lng: number;
  speed_kmh: number | null;
  heading: number | null;
  accuracy: number | null;
  recorded_at: string;
};

export type PendingHazardEvent = {
  id: number;
  event_id: string;
  kind: 'report' | 'confirm';
  payload: string;
  recorded_at: string;
  created_at: string;
};

export type PendingRoughnessEvent = {
  id: number;
  event_id: string;
  payload: string;
  recorded_at: string;
  created_at: string;
};

export type StoredAlert = {
  alert_id: string;
  kind: string;
  subtype: string | null;
  route_id: string | null;
  segment_id: string | null;
  lat: number | null;
  lng: number | null;
  message: string;
  created_at: string;
  acknowledged: number;
};

export type NewPing = Omit<PendingPing, 'id'>;

// --- Fares -----------------------------------------------------------------

export const queueTransaction = async (cardUid: string, driverId: number) => {
  await db.execute(
    `INSERT INTO pending_transactions (card_uid, driver_id, created_at) VALUES (?, ?, ?)`,
    [cardUid, driverId, new Date().toISOString()],
  );
};

export const getQueuedTransactions = async () => {
  const result = await db.execute(
    `SELECT * FROM pending_transactions ORDER BY id ASC`,
  );
  return (result.rows ?? []) as unknown as PendingTransaction[];
};

export const removeQueuedTransaction = async (id: number) => {
  await db.execute(`DELETE FROM pending_transactions WHERE id = ?`, [id]);
};

export const getQueuedCount = async () => {
  const result = await db.execute(
    `SELECT COUNT(*) as count FROM pending_transactions`,
  );
  const rows = (result.rows ?? []) as unknown as { count: number }[];
  return rows[0]?.count ?? 0;
};

// --- Location pings --------------------------------------------------------

export const queuePing = async (ping: NewPing) => {
  await db.execute(
    `INSERT OR IGNORE INTO pending_pings
       (ping_id, vehicle_id, route_id, lat, lng, speed_kmh, heading, accuracy, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      ping.ping_id,
      ping.vehicle_id,
      ping.route_id,
      ping.lat,
      ping.lng,
      ping.speed_kmh,
      ping.heading,
      ping.accuracy,
      ping.recorded_at,
    ],
  );

  await pruneOldPings();
};

export const pruneOldPings = async () => {
  const result = await db.execute(`SELECT COUNT(*) as count FROM pending_pings`);
  const rows = (result.rows ?? []) as unknown as { count: number }[];
  const overflow = (rows[0]?.count ?? 0) - MAX_PENDING_PINGS;
  if (overflow <= 0) return;

  // Keep paid fares safe elsewhere; inside the ping cap, drop the oldest.
  await db.execute(
    `DELETE FROM pending_pings WHERE id IN (
       SELECT id FROM pending_pings ORDER BY recorded_at ASC, id ASC LIMIT ?
     )`,
    [overflow],
  );
};

export const getQueuedPings = async (limit = 100) => {
  const result = await db.execute(
    `SELECT * FROM pending_pings ORDER BY recorded_at ASC, id ASC LIMIT ?`,
    [limit],
  );
  return (result.rows ?? []) as unknown as PendingPing[];
};

export const removeQueuedPings = async (ids: number[]) => {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => '?').join(',');
  await db.execute(
    `DELETE FROM pending_pings WHERE id IN (${placeholders})`,
    ids,
  );
};

export const getQueuedPingCount = async () => {
  const result = await db.execute(
    `SELECT COUNT(*) as count FROM pending_pings`,
  );
  const rows = (result.rows ?? []) as unknown as { count: number }[];
  return rows[0]?.count ?? 0;
};

// --- Alerts ----------------------------------------------------------------

export const getStoredAlert = async (alertId: string) => {
  const result = await db.execute(
    `SELECT * FROM alert_history WHERE alert_id = ?`,
    [alertId],
  );
  const rows = (result.rows ?? []) as unknown as StoredAlert[];
  return rows[0] ?? null;
};

export const saveAlert = async (
  alert: Omit<StoredAlert, 'acknowledged'>,
) => {
  await db.execute(
    `INSERT OR IGNORE INTO alert_history
       (alert_id, kind, subtype, route_id, segment_id, lat, lng, message, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      alert.alert_id,
      alert.kind,
      alert.subtype,
      alert.route_id,
      alert.segment_id,
      alert.lat,
      alert.lng,
      alert.message,
      alert.created_at,
    ],
  );
};

export const markAlertAcknowledged = async (alertId: string) => {
  await db.execute(
    `UPDATE alert_history SET acknowledged = 1 WHERE alert_id = ?`,
    [alertId],
  );
};

export const getAlertHistory = async (limit = 50) => {
  const result = await db.execute(
    `SELECT * FROM alert_history ORDER BY created_at DESC LIMIT ?`,
    [limit],
  );
  return (result.rows ?? []) as unknown as StoredAlert[];
};

// --- Hazards + roughness ----------------------------------------------------

export const queueHazardEvent = async (
  kind: 'report' | 'confirm',
  payload: Record<string, unknown>,
  eventId?: string,
) => {
  const id =
    eventId ||
    String(
      payload.event_id ||
      payload.confirm_event_id ||
      `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
  await db.execute(
    `INSERT OR IGNORE INTO pending_hazards (event_id, kind, payload, recorded_at, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    [
      id,
      kind,
      JSON.stringify(payload),
      String(payload.recorded_at || new Date().toISOString()),
      new Date().toISOString(),
    ],
  );
};

export const getQueuedHazardEvents = async (limit = 50) => {
  const result = await db.execute(
    `SELECT * FROM pending_hazards ORDER BY recorded_at ASC, id ASC LIMIT ?`,
    [limit],
  );
  return (result.rows ?? []) as unknown as PendingHazardEvent[];
};

export const removeQueuedHazardEvents = async (ids: number[]) => {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => '?').join(',');
  await db.execute(`DELETE FROM pending_hazards WHERE id IN (${placeholders})`, ids);
};

export const queueRoughnessEvent = async (payload: Record<string, unknown>) => {
  const eventId = String(payload.event_id || `${Date.now()}-${Math.random()}`);
  await db.execute(
    `INSERT OR IGNORE INTO pending_roughness (event_id, payload, recorded_at, created_at)
     VALUES (?, ?, ?, ?)`,
    [
      eventId,
      JSON.stringify(payload),
      String(payload.recorded_at || new Date().toISOString()),
      new Date().toISOString(),
    ],
  );

  const countResult = await db.execute(`SELECT COUNT(*) as count FROM pending_roughness`);
  const countRows = (countResult.rows ?? []) as unknown as { count: number }[];
  const overflow = Number(countRows[0]?.count ?? 0) - 2000;
  if (overflow > 0) {
    await db.execute(
      `DELETE FROM pending_roughness WHERE id IN (
         SELECT id FROM pending_roughness ORDER BY recorded_at ASC, id ASC LIMIT ?
       )`,
      [overflow],
    );
  }
};

export const getQueuedRoughness = async (limit = 50) => {
  const result = await db.execute(
    `SELECT * FROM pending_roughness ORDER BY recorded_at ASC, id ASC LIMIT ?`,
    [limit],
  );
  return (result.rows ?? []) as unknown as PendingRoughnessEvent[];
};

export const removeQueuedRoughness = async (ids: number[]) => {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => '?').join(',');
  await db.execute(`DELETE FROM pending_roughness WHERE id IN (${placeholders})`, ids);
};

// --- Settings --------------------------------------------------------------

export const getSetting = async (key: string) => {
  const result = await db.execute(`SELECT value FROM settings WHERE key = ?`, [
    key,
  ]);
  const rows = (result.rows ?? []) as unknown as { value: string }[];
  return rows[0]?.value ?? null;
};

export const setSetting = async (key: string, value: string) => {
  await db.execute(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    [key, value],
  );
};

export const removeSetting = async (key: string) => {
  await db.execute(`DELETE FROM settings WHERE key = ?`, [key]);
};

export default db;
