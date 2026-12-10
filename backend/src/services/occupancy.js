const pool = require('../db');
const network = require('./network');
const realtime = require('../realtime');

const OCCUPANCY_STATES = ['empty', 'seats', 'standing', 'full'];
const DEFAULT_CAPACITY = 12;
const DEFAULT_STANDING_ALLOWANCE = 3;
const OVERRIDE_TTL_MS = Number(process.env.OCCUPANCY_OVERRIDE_TTL_MS ?? 120_000);
const OVERRIDE_EXPIRE_ON_STOP = String(process.env.OCCUPANCY_OVERRIDE_EXPIRE_ON_STOP ?? 'true').toLowerCase() !== 'false';

const isOccupancyState = value => OCCUPANCY_STATES.includes(value);

function stateForLoad(estimatedLoad, capacity, standingAllowance) {
  if (estimatedLoad <= 0) return 'empty';
  if (estimatedLoad < capacity) return 'seats';
  if (estimatedLoad < capacity + standingAllowance) return 'standing';
  return 'full';
}

function confidenceForLoad(estimatedLoad) {
  if (estimatedLoad === 0) return 0.5;
  return 0.85;
}

function metresBetween(aLat, aLng, bLat, bLng) {
  const kx = Math.cos((aLat * Math.PI) / 180);
  return Math.hypot((bLng - aLng) * kx, bLat - aLat) * 111_320;
}

async function resolveVehicleId(id) {
  const value = String(id);
  if (/^\d+$/.test(value)) {
    const result = await pool.query('SELECT plate_number FROM vehicles WHERE id = $1', [Number(value)]);
    if (result.rows[0]?.plate_number) return result.rows[0].plate_number;
  }

  const result = await pool.query('SELECT plate_number FROM vehicles WHERE plate_number = $1', [value]);
  return result.rows[0]?.plate_number || value;
}

async function vehicleConfig(vehicleId) {
  const result = await pool.query(
    `SELECT capacity, standing_allowance FROM vehicles WHERE plate_number = $1`,
    [vehicleId],
  );
  const row = result.rows[0] || {};
  const capacity = Number(row.capacity) > 0 ? Number(row.capacity) : DEFAULT_CAPACITY;
  const standingAllowance = Number(row.standing_allowance) >= 0
    ? Number(row.standing_allowance)
    : DEFAULT_STANDING_ALLOWANCE;
  return { capacity, standingAllowance };
}

async function ensureRow(vehicleId, routeId = null) {
  await pool.query(
    `INSERT INTO vehicle_occupancy (vehicle_id, route_id)
     VALUES ($1, $2)
     ON CONFLICT (vehicle_id) DO NOTHING`,
    [vehicleId, routeId],
  );
  if (routeId) {
    await pool.query(
      `UPDATE vehicle_occupancy SET route_id = COALESCE($2, route_id) WHERE vehicle_id = $1`,
      [vehicleId, routeId],
    );
  }
}

function publicOccupancy(vehicleId, routeId, row, config, legCount, overrideActive) {
  const estimatedLoad = Number(row?.estimated_load ?? legCount ?? 0);
  const autoState = stateForLoad(estimatedLoad, config.capacity, config.standingAllowance);
  const manualState = row?.override_state && isOccupancyState(row.override_state) ? row.override_state : null;
  const state = overrideActive && manualState ? manualState : autoState;

  return {
    vehicleId,
    routeId: routeId || row?.route_id || null,
    estimatedLoad,
    estimated_load: estimatedLoad,
    capacity: config.capacity,
    standingAllowance: config.standingAllowance,
    standing_allowance: config.standingAllowance,
    state,
    confidence: Number(row?.confidence ?? confidenceForLoad(estimatedLoad)),
    source: overrideActive && manualState ? 'manual' : 'estimate',
    updatedAt: row?.updated_at || new Date().toISOString(),
    updated_at: row?.updated_at || new Date().toISOString(),
  };
}

async function recompute(vehicleId, routeId = null, emit = true) {
  await ensureRow(vehicleId, routeId);
  const legs = await pool.query(
    `SELECT COUNT(*)::int AS count FROM occupancy_legs WHERE vehicle_id = $1`,
    [vehicleId],
  );
  const estimatedLoad = Number(legs.rows[0]?.count || 0);
  const config = await vehicleConfig(vehicleId);
  const current = await pool.query(`SELECT * FROM vehicle_occupancy WHERE vehicle_id = $1`, [vehicleId]);
  const row = current.rows[0] || {};
  const overrideActive =
    Boolean(row.override_state) &&
    (!row.override_expires_at || new Date(row.override_expires_at).getTime() > Date.now());
  const provisional = stateForLoad(estimatedLoad, config.capacity, config.standingAllowance);
  const nextState = overrideActive && row.override_state ? row.override_state : provisional;
  const nextSource = overrideActive && row.override_state ? 'manual' : 'estimate';
  const nextConfidence = overrideActive && row.override_state ? 1 : confidenceForLoad(estimatedLoad);

  await pool.query(
    `UPDATE vehicle_occupancy
     SET estimated_load = $2, state = $3, confidence = $4, source = $5, updated_at = now(),
         route_id = COALESCE($6, route_id)
     WHERE vehicle_id = $1`,
    [vehicleId, estimatedLoad, nextState, nextConfidence, nextSource, routeId],
  );

  const occupancy = publicOccupancy(
    vehicleId,
    routeId || row.route_id,
    { ...row, estimated_load: estimatedLoad, confidence: nextConfidence, source: nextSource, updated_at: new Date().toISOString() },
    config,
    estimatedLoad,
    overrideActive,
  );

  if (emit) realtime.toDashboards('occupancy', occupancy);
  return occupancy;
}

async function clearExpiredOverride(vehicleId) {
  await pool.query(
    `UPDATE vehicle_occupancy
     SET override_state = NULL, override_created_at = NULL, override_created_stop_count = NULL,
         override_expires_at = NULL, source = 'estimate', confidence = $2, updated_at = now()
     WHERE vehicle_id = $1
       AND override_state IS NOT NULL
       AND override_expires_at IS NOT NULL
       AND override_expires_at <= now()`,
    [vehicleId, confidenceForLoad(0)],
  );
}

async function getOccupancy(id) {
  const vehicleId = await resolveVehicleId(id);
  const current = await pool.query(`SELECT route_id FROM vehicle_occupancy WHERE vehicle_id = $1`, [vehicleId]);
  await clearExpiredOverride(vehicleId);
  return recompute(vehicleId, current.rows[0]?.route_id || null, false);
}

async function getAllOccupancy() {
  const expired = await pool.query(
    `UPDATE vehicle_occupancy
     SET override_state = NULL, override_created_at = NULL, override_created_stop_count = NULL,
         override_expires_at = NULL, source = 'estimate', updated_at = now()
     WHERE override_state IS NOT NULL
       AND override_expires_at IS NOT NULL
       AND override_expires_at <= now()
     RETURNING vehicle_id, route_id`,
  );
  for (const row of expired.rows) await recompute(row.vehicle_id, row.route_id || null, false);

  const result = await pool.query(
    `SELECT vo.*,
            COALESCE(v.capacity, $1::int) AS capacity,
            COALESCE(v.standing_allowance, $2::int) AS standing_allowance
     FROM vehicle_occupancy vo
     LEFT JOIN vehicles v ON v.plate_number = vo.vehicle_id
     ORDER BY vo.vehicle_id`,
    [DEFAULT_CAPACITY, DEFAULT_STANDING_ALLOWANCE],
  );

  return result.rows.map(row => {
    const capacity = Number(row.capacity) > 0 ? Number(row.capacity) : DEFAULT_CAPACITY;
    const standingAllowance = Number(row.standing_allowance) >= 0 ? Number(row.standing_allowance) : DEFAULT_STANDING_ALLOWANCE;
    return publicOccupancy(
      row.vehicle_id,
      row.route_id,
      row,
      { capacity, standingAllowance },
      Number(row.estimated_load || 0),
      Boolean(row.override_state) && (!row.override_expires_at || new Date(row.override_expires_at).getTime() > Date.now()),
    );
  });
}

async function addLeg({ vehicleId, routeId, boardStopId, alightStopId, kind = 'paid' }) {
  if (!vehicleId || !routeId || !alightStopId) return null;
  if (boardStopId && alightStopId === boardStopId) return null;

  await ensureRow(vehicleId, routeId);
  await pool.query(
    `INSERT INTO occupancy_legs (vehicle_id, route_id, board_stop_id, alight_stop_id, kind)
     VALUES ($1, $2, $3, $4, $5)`,
    [vehicleId, routeId, boardStopId || null, alightStopId, kind],
  );
  return recompute(vehicleId, routeId);
}

async function applyManualOverride(id, requestedState) {
  if (!isOccupancyState(requestedState)) {
    const err = new Error(`state must be one of ${OCCUPANCY_STATES.join(', ')}`);
    err.statusCode = 400;
    throw err;
  }

  const vehicleId = await resolveVehicleId(id);
  await ensureRow(vehicleId);

  const expiresAt = OVERRIDE_TTL_MS > 0 ? new Date(Date.now() + OVERRIDE_TTL_MS) : null;
  await pool.query(
    `UPDATE vehicle_occupancy
     SET override_state = $2, override_created_at = now(), override_created_stop_count = stop_count,
         override_expires_at = $3, source = 'manual', confidence = 1, updated_at = now()
     WHERE vehicle_id = $1`,
    [vehicleId, requestedState, expiresAt],
  );
  return recompute(vehicleId);
}

async function resetOccupancy(vehicleId, { manual = false } = {}) {
  await ensureRow(vehicleId);
  await pool.query(`DELETE FROM occupancy_legs WHERE vehicle_id = $1`, [vehicleId]);
  await pool.query(
    `UPDATE vehicle_occupancy
     SET estimated_load = 0, state = 'empty', source = 'estimate', confidence = $2,
         override_state = NULL, override_created_at = NULL, override_created_stop_count = NULL,
         override_expires_at = NULL, last_stop_id = NULL, last_stop_at = NULL,
         stop_count = 0, updated_at = now()
     WHERE vehicle_id = $1`,
    [vehicleId, confidenceForLoad(0)],
  );

  const occupancy = await recompute(vehicleId, null, false);
  const output = { ...occupancy, source: manual ? 'manual' : 'estimate' };
  realtime.toDashboards('occupancy', output);
  return output;
}

async function reset(id) {
  const vehicleId = await resolveVehicleId(id);
  return resetOccupancy(vehicleId);
}

async function processPing(ping) {
  const vehicleId = ping.vehicleId || ping.vehicle_id;
  const routeId = ping.routeId || ping.route_id;
  if (!vehicleId || !routeId) return null;

  const segment = network.locateSegment(routeId, Number(ping.lat), Number(ping.lng));
  if (!segment) return null;

  const currentStopId = segment.fromStop.stopId;
  await ensureRow(vehicleId, routeId);
  const current = await pool.query(`SELECT last_stop_id FROM vehicle_occupancy WHERE vehicle_id = $1`, [vehicleId]);
  const previousStopId = current.rows[0]?.last_stop_id;

  if (previousStopId === currentStopId) return null;

  await pool.query(`DELETE FROM occupancy_legs WHERE vehicle_id = $1 AND alight_stop_id = $2`, [vehicleId, currentStopId]);

  const currentStopRow = await pool.query(
    `UPDATE vehicle_occupancy
     SET last_stop_id = $2, last_stop_at = $3, stop_count = stop_count + 1, updated_at = now()
     WHERE vehicle_id = $1
     RETURNING stop_count`,
    [vehicleId, currentStopId, ping.timestamp ? new Date(ping.timestamp) : new Date()],
  );
  const stopCount = Number(currentStopRow.rows[0]?.stop_count || 0);

  const occupancyRow = await pool.query(`SELECT override_state, override_created_stop_count FROM vehicle_occupancy WHERE vehicle_id = $1`, [vehicleId]);
  const occupancy = occupancyRow.rows[0] || {};
  if (occupancy.override_state && OVERRIDE_EXPIRE_ON_STOP) {
    const createdAtStop = Number(occupancy.override_created_stop_count ?? stopCount);
    if (stopCount > createdAtStop) {
      await pool.query(
        `UPDATE vehicle_occupancy
         SET override_state = NULL, override_created_at = NULL, override_created_stop_count = NULL,
             override_expires_at = NULL, source = 'estimate', updated_at = now()
         WHERE vehicle_id = $1`,
        [vehicleId],
      );
    }
  }

  const route = network.getRoute(routeId);
  const stops = route?.stops || [];
  const terminus = stops[stops.length - 1];
  if (terminus && currentStopId !== terminus.stopId && metresBetween(Number(ping.lat), Number(ping.lng), terminus.lat, terminus.lng) < 30) {
    return resetOccupancy(vehicleId);
  }
  if (terminus && currentStopId === terminus.stopId) return resetOccupancy(vehicleId);

  return recompute(vehicleId, routeId);
}

module.exports = {
  OCCUPANCY_STATES,
  stateForLoad,
  getOccupancy,
  getAllOccupancy,
  addLeg,
  addCashFare: payload => addLeg({ ...payload, kind: 'cash' }),
  applyManualOverride,
  reset: reset,
  resetOccupancy,
  processPing,
};
