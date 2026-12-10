import db from './OfflineDb';
import {
  OccupancyState,
  resetOccupancy,
  submitCashFareOccupancy,
  submitOccupancyOverride,
} from './ApiService';

type OverridePayload = { vehicleId: string; state: OccupancyState };
type ResetPayload = { vehicleId: string };
type CashFarePayload = {
  vehicleId: string;
  routeId: number;
  fromStopId: number;
  toStopId: number;
};
type PendingAction = { id: number; action_type: string; payload: string };

let syncing = false;

async function enqueue(actionType: string, payload: object) {
  await db.execute(
    `INSERT INTO pending_occupancy (action_type, payload, created_at) VALUES (?, ?, ?)`,
    [actionType, JSON.stringify(payload), new Date().toISOString()],
  );
}

export async function syncPendingOccupancy(): Promise<boolean> {
  if (syncing) return false;
  syncing = true;
  try {
    const result = await db.execute(
      `SELECT * FROM pending_occupancy ORDER BY id ASC LIMIT 100`,
    );
    const queued = (result.rows ?? []) as unknown as PendingAction[];
    if (queued.length === 0) return true;

    for (const action of queued) {
      let payload: any;
      try {
        payload = JSON.parse(action.payload);
      } catch {
        await db.execute(`DELETE FROM pending_occupancy WHERE id = ?`, [action.id]);
        continue;
      }

      let ok = false;
      if (action.action_type === 'override') {
        ok = Boolean(await submitOccupancyOverride(payload.vehicleId, payload.state));
      } else if (action.action_type === 'reset') {
        ok = await resetOccupancy(payload.vehicleId);
      } else if (action.action_type === 'cash') {
        ok = await submitCashFareOccupancy(payload);
      } else {
        await db.execute(`DELETE FROM pending_occupancy WHERE id = ?`, [action.id]);
        continue;
      }

      if (!ok) return false;
      await db.execute(`DELETE FROM pending_occupancy WHERE id = ?`, [action.id]);
    }
    return true;
  } finally {
    syncing = false;
  }
}

export async function requestOccupancyOverride(
  vehicleId: string,
  state: OccupancyState,
) {
  const payload: OverridePayload = { vehicleId, state };
  await enqueue('override', payload);
  await syncPendingOccupancy();
}

export async function requestOccupancyReset(vehicleId: string) {
  const payload: ResetPayload = { vehicleId };
  await enqueue('reset', payload);
  await syncPendingOccupancy();
}

export async function requestCashFareOccupancy(payload: CashFarePayload) {
  await enqueue('cash', payload);
  await syncPendingOccupancy();
}
