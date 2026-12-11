// JxtTap 2.0: alerts (driver incident reports, detected congestion, full buses).
// Saves each alert, then pushes it to dashboards and to drivers on the same route.
const pool = require('../db');
const realtime = require('../realtime');
const { sendSmsAlertToRoute } = require('./sms');

const formatAlertId = id => `A-${String(id).padStart(4, '0')}`;

function toApiAlert(row) {
  return {
    alertId: formatAlertId(row.id),
    kind: row.kind,
    subtype: row.subtype,
    routeId: row.route_id,
    segmentId: row.segment_id,
    lat: row.lat,
    lng: row.lng,
    message: row.message,
    timestamp: row.created_at,
  };
}

async function createAlert({
  kind,
  subtype = null,
  routeId,
  segmentId = null,
  lat = null,
  lng = null,
  message,
  smsMessage = null,
  deliverSms = true,
}) {
  const hasPoint = typeof lat === 'number' && typeof lng === 'number';
  const result = await pool.query(
    `INSERT INTO alerts (kind, subtype, route_id, segment_id, geom, message)
     VALUES ($1, $2, $3, $4,
             CASE WHEN $5::boolean THEN ST_SetSRID(ST_MakePoint($6::float8, $7::float8), 4326)::geography END,
             $8)
     RETURNING id, kind, subtype, route_id, segment_id,
               ST_Y(geom::geometry) AS lat, ST_X(geom::geometry) AS lng, message, created_at`,
    [kind, subtype, routeId, segmentId, hasPoint, hasPoint ? lng : null, hasPoint ? lat : null, message],
  );

  const alert = toApiAlert(result.rows[0]);
  realtime.toDashboards('alert:new', alert);
  realtime.toRouteDrivers(routeId, 'alert:new', alert);

  // SMS downlink: conductors on this route with consent get a 160-char warning,
  // which works over basic cellular coverage with no mobile data.
  if (deliverSms) {
    const smsPayload = { ...alert, id: result.rows[0].id, smsMessage };
    sendSmsAlertToRoute(routeId, smsPayload).catch(err =>
      console.error('SMS dispatch failed:', err),
    );
  }

  return alert;
}

module.exports = { createAlert, toApiAlert };
