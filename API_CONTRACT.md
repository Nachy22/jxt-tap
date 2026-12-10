# JxtTap 2.0 – API Contract

The agreed data format between the **driver app**, the **simulator**, the **backend** and the **dashboard**.
If you need to change anything here, agree it with the other person first, then update this file in the same pull request.

- **Backend + driver app:** Nachi
- **Simulator + dashboard:** Hawi

---

## 1. General rules

| Rule | Value |
|---|---|
| Base URL | `/api/v1` |
| Format | JSON, `Content-Type: application/json` |
| Timestamps | ISO 8601 in UTC, e.g. `"2026-12-08T07:42:10Z"` |
| Coordinates | Decimal degrees (WGS84): `lat`, `lng` |
| Speed | `speedKmh` (number, km/h) |
| Data source | `"source": "device"` (real phone) or `"sim"` (simulator) |
| Auth | `Authorization: Bearer <device token>` on ping, event, transaction and ack endpoints. Ignored when `DEMO_MODE` is on (default on for local demos). |
| Batch caps | 500 pings or 200 events per request |
| Rate limits | 60 requests/min per device on telemetry, 120/min on transactions, 30/min on acks |

### ID formats

| ID | Example | Meaning |
|---|---|---|
| `vehicleId` | `BUS-07` | One minibus |
| `routeId` | `R1` | One minibus route |
| `stopId` | `R1-S03` | Stop 3 on route R1 |
| `segmentId` | `R1-S03-S04` | The stretch of road between two consecutive stops |

**Road segments** are simply the stretch between one stop and the next on a route. That keeps congestion detection simple and easy to show on the map.

**Matching the existing database:** `routeId` = `"R"` + the `routes.id` number in the database, and `stopId` = `routeId` + `"-S"` + the stop's `sequence_order` as two digits. Example: database route 1 (Route 23: Town → Megenagna → CMC) is `R1`, and Megenagna (sequence_order 2) is `R1-S02`. Simulator-only routes use the next free numbers (`R2`, `R3`, …).

---

## 2. Route data (Hawi creates, both use)

One file in the repo: `data/routes.geojson`, a GeoJSON `FeatureCollection`.

**Route** = a `LineString`:
```json
{
  "type": "Feature",
  "geometry": { "type": "LineString", "coordinates": [[38.7613, 9.0108], [38.7650, 9.0150]] },
  "properties": { "kind": "route", "routeId": "R1", "name": "Route 23: Town – Megenagna – CMC", "normalSpeedKmh": 30 }
}
```

**Stop** = a `Point`:
```json
{
  "type": "Feature",
  "geometry": { "type": "Point", "coordinates": [38.7613, 9.0108] },
  "properties": { "kind": "stop", "stopId": "R1-S01", "routeId": "R1", "name": "Town", "order": 1 }
}
```

Note: GeoJSON coordinates are **[lng, lat]** (longitude first). Everywhere else in this contract we use named `lat` and `lng` fields.

`normalSpeedKmh` = the usual speed on that route when traffic is light. Congestion is measured against it.

---

## 3. Sending data to the backend (driver app + simulator → backend)

Both endpoints accept **batches**, so phones can send queued data after being offline.

### 3.1 Location pings

`POST /api/v1/pings`

```json
{
  "pings": [
    {
      "vehicleId": "BUS-07",
      "routeId": "R1",
      "ping_id": "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
      "lat": 9.0108,
      "lng": 38.7613,
      "speedKmh": 12.4,
      "heading": 87.5,
      "accuracy": 4.2,
      "timestamp": "2026-12-08T07:42:10Z",
      "source": "sim"
    }
  ]
}
```

- Real phones: adaptive batching, faster while moving and slower when stopped,
  sent in batches; offline pings are re-sent in chronological order after reconnect.
- Simulator: may send more often (e.g. every 5 seconds) so the demo map moves smoothly.
- `ping_id` is a client-generated UUID for each ping. Re-sending a batch after
  reconnecting is safe: the backend ignores duplicate `ping_id`s.

Response `202 Accepted`:
```json
{ "accepted": 1 }
```

### 3.2 Events

`POST /api/v1/events`

```json
{
  "events": [
    {
      "vehicleId": "BUS-07",
      "routeId": "R1",
      "type": "incident",
      "subtype": "accident",
      "stopId": null,
      "lat": 9.0108,
      "lng": 38.7613,
      "timestamp": "2026-12-08T07:43:02Z",
      "source": "device"
    }
  ]
}
```

| `type` | Meaning | `subtype` | `stopId` |
|---|---|---|---|
| `tap` | A passenger paid by card | – | Boarding stop (required) |
| `cash_fare` | Conductor counted a cash passenger | – | Boarding stop (required) |
| `full` | Bus is full; people may be left waiting | – | Stop where it happened (if known) |
| `seats_available` | Bus has free seats again | – | Optional |
| `incident` | Driver report | `accident`, `jam`, `roadblock`, `police_check` | Optional |

Notes:
- Real card payments still go through the **existing payment flow**. The backend also records each successful payment as a `tap` event, so all demand data sits in one place.
- The simulator sends `tap` events directly.

Response `202 Accepted`:
```json
{ "accepted": 1 }
```

---

## 4. Congestion rule (backend)

For each segment, every minute:

1. Take pings from the **last 5 minutes** on that segment.
2. Need pings from **at least 2 different vehicles**, otherwise the status is `unknown`.
3. Compare average speed with the route's `normalSpeedKmh`:

| Status | Average speed |
|---|---|
| `free` | 70% of normal or more |
| `slow` | 40–70% of normal |
| `congested` | Below 40% of normal |
| `unknown` | Not enough data |

These thresholds are a starting point and can be tuned after testing.

---

## 5. Reading data (dashboard → backend)

### 5.1 Routes and stops
`GET /api/v1/routes` → returns the contents of `data/routes.geojson`.

### 5.2 Current segment status
`GET /api/v1/segments/status`
```json
{
  "updatedAt": "2026-12-08T07:45:00Z",
  "segments": [
    { "segmentId": "R1-S03-S04", "routeId": "R1", "avgSpeedKmh": 9.5, "normalSpeedKmh": 30,
      "status": "congested", "vehicleCount": 3 }
  ]
}
```

### 5.3 Current vehicle positions
`GET /api/v1/vehicles`
```json
{
  "vehicles": [
    { "vehicleId": "BUS-07", "routeId": "R1", "lat": 9.0108, "lng": 38.7613,
      "speedKmh": 12.4, "status": "full", "lastSeen": "2026-12-08T07:42:10Z", "source": "sim" }
  ]
}
```
`status` = `full` or `seats_available` (latest reported; `seats_available` if never reported).

### 5.4 Alerts
`GET /api/v1/alerts?since=2026-12-08T07:00:00Z`
```json
{
  "alerts": [
    { "alertId": "A-0012", "kind": "incident", "subtype": "accident", "routeId": "R1",
      "segmentId": "R1-S03-S04", "lat": 9.0108, "lng": 38.7613,
      "message": "Accident reported between Stop 3 and Stop 4",
      "timestamp": "2026-12-08T07:43:02Z" }
  ]
}
```
`kind` = `incident` (driver report), `congestion` (detected automatically) or `full` (bus full at a stop).

### 5.5 Busy stops
`GET /api/v1/stats/busy-stops?routeId=R1&from=2026-12-01&to=2026-12-08`
```json
{
  "stops": [
    { "stopId": "R1-S01", "name": "Town", "boardings": 1240, "cashShare": 0.18, "fullReports": 31 }
  ]
}
```
`boardings` = `tap` + `cash_fare`. `cashShare` = share of boardings paid in cash.

### 5.6 Peak hours
`GET /api/v1/stats/peak-hours?routeId=R1&from=2026-12-01&to=2026-12-08`
```json
{
  "hours": [
    { "hour": 7, "boardings": 410, "fullReports": 12, "avgSpeedKmh": 14.2 }
  ]
}
```
`hour` is local time (0–23).

---

## 6. Devices, auth and acknowledgements

### 6.1 Register a device

`POST /api/v1/devices/register`

```json
{ "driverId": 1, "vehicleId": "AA-1234", "conductorPhone": "+251911111111", "smsConsent": true }
```

`conductorPhone` is the conductor's mobile number for SMS alerts. It is stored
only when `smsConsent` is `true`; registration fails if consent is given without
a number. Conductor phone numbers are never returned in vehicle list or telemetry
responses.

Response `201 Created` (the token is shown once and stored hashed):

```json
{ "deviceId": "8c1e...", "driverId": 1, "vehicleId": "AA-1234", "token": "64-hex-chars", "createdAt": "..." }
```

`vehicleId` is the plate number and must belong to the driver. Send the token as
`Authorization: Bearer <token>` on every write request.

### 6.2 SMS dispatch log

`GET /api/v1/sms/log?limit=50`

```json
{
  "messages": [
    { "id": 12, "alertId": "A-0012", "kind": "congestion", "routeId": "R1",
      "status": "delivered", "createdAt": "...", "sentAt": "...", "deliveredAt": "...",
      "recipientMasked": "+2519••••11", "error": null, "retryCount": 0 }
  ]
}
```

Messages are at most 160 characters. Status moves `queued` → `sent` →
`delivered`, or `failed`. Conductor phone numbers are not exposed here; recipients
are shown masked.

### 6.3 Gateway delivery receipts

`POST /api/v1/sms/webhook`

```json
{ "providerMessageId": "SM...", "status": "delivered", "timestamp": "2026-12-08T07:50:00Z" }
```

Matching messages are updated in place. `queued`, `sent`, `delivered`, `failed`
are accepted. When `DEMO_MODE=false`, set `SMS_WEBHOOK_SECRET` and send it in
the `x-webhook-secret` header.

### 6.4 Acknowledge an alert (extra)

`POST /api/v1/alerts/A-0012/ack` (device token required)

```json
{ "success": true, "alreadyAcknowledged": false, "alertId": "A-0012", "acknowledgedAt": "2026-12-08T07:50:00Z" }
```

Acknowledgements are stored with the device ID and timestamp, and are
idempotent per device. Dashboards receive `alert:ack` over Socket.IO.

---

## 7. Live updates (Socket.IO)

The backend pushes updates so the dashboard and driver app don't need to keep asking.

| Event name | Sent to | Payload |
|---|---|---|
| `vehicle:position` | Dashboard | One vehicle object (as in 5.3) |
| `segment:status` | Dashboard | One segment object (as in 5.2) |
| `alert:new` | Dashboard | One alert object (as in 5.4) |
| `alert:new` | Drivers on the same route only | One alert object (as in 5.4) |
| `alert:ack` | Dashboard | `{ "alertId": "A-0012", "deviceId": 3, "timestamp": "..." }` |

Drivers join a room named `route:<routeId>` (e.g. `route:R1`) when they start a shift, so they only receive alerts for their own route.

---

## 8. Errors

```json
{ "error": "routeId is required" }
```

| Code | Meaning |
|---|---|
| `400` | Missing or invalid field |
| `401` | Missing or invalid device token (outside demo mode) |
| `403` | Token is for a different driver or vehicle |
| `404` | Unknown route, stop or vehicle |
| `413` | Batch above the size cap |
| `429` | Rate limit exceeded |
| `500` | Server error |

---

## 9. Working without the backend (for Hawi)

Until the backend is ready, the dashboard can load **sample JSON files** in `dashboard/mock/` that match sections 5.1–5.6 exactly. Switching to the real backend should then only mean changing the base URL.

---

## 10. Deployment notes

- `DEMO_MODE` defaults to **on** when unset, so the simulator, dashboard and
  local demos keep working without tokens. Set `DEMO_MODE=false` in production
  to require device tokens on write endpoints.
- The hosted backend runs on a free tier that sleeps when idle. The first request
  after a pause can take 30-60 seconds (cold start). The app treats a slow first
  response as normal and keeps queued pings/fares until a request succeeds.

---

## 11. Occupancy estimation and conductor override

Vehicles have `capacity` (default **12**) and `standing_allowance` (default **3**;
`0` disables automatic `standing`, configurable per vehicle). Occupancy output:

```json
{
  "vehicleId": "AA-1234",
  "routeId": "R1",
  "estimatedLoad": 14,
  "estimated_load": 14,
  "capacity": 12,
  "standingAllowance": 3,
  "standing_allowance": 3,
  "state": "standing",
  "confidence": 0.85,
  "source": "estimate",
  "updatedAt": "2026-12-08T07:45:00Z",
  "updated_at": "2026-12-08T07:45:00Z"
}
```

`state`: `empty`, `seats`, `standing`, `full`. `source`: `estimate`, `manual`.
Auto state uses `estimated_load`, `capacity`, `standing_allowance`:

- `empty`: load `0`
- `seats`: `1 <= estimated_load < capacity`
- `standing`: `capacity <= estimated_load < capacity + standing_allowance`
- `full`: `estimated_load >= capacity + standing_allowance`

For paid fares, `board_stop_id` (app `fromStopId` / `stopId`) and
`alight_stop_id` (app `toStopId`, backend `alightStopId` / `alight_stop_id`)
define which stop-to-stop leg carries a passenger. Cash fares are added by
`POST /api/v1/occupancy/cash` or `cash_fare` events. `POST /api/v1/events`
also accepts `alightStopId`. Boarding increases load; load drops after the
vehicle passes `alight_stop_id`; terminus or trip-stop reset forces `empty`.

### Endpoints

- `GET /api/v1/vehicles/:id/occupancy`
- `POST /api/v1/vehicles/:id/occupancy/override` `{ "state": "full" }`
  (`empty`, `seats`, `standing`, `full`; conductor token required outside
  `DEMO_MODE`). `source` becomes `manual`, confidence `1`.
- `POST /api/v1/vehicles/:id/occupancy/reset`
- `POST /api/v1/occupancy/cash`
  `{ "vehicleId": "AA-1234", "routeId": 1, "fromStopId": 1, "toStopId": 2 }`
- `GET /api/v1/vehicles` includes per-vehicle `occupancy`.
- Socket.IO `occupancy` emits changed occupancy objects.

Manual override replaces the automatic state until expiry. `OCCUPANCY_OVERRIDE_TTL_MS`
defaults to **120000**; `0` disables time expiry. `OCCUPANCY_OVERRIDE_EXPIRE_ON_STOP`
defaults to **true** and expires an override when the vehicle passes a stop.
Expired overrides return to `source=estimate`.

The app keeps offline occupancy actions (`override`, `reset`, `cash`) in
SQLite, sends them in order after reconnect, and applies `empty` on trip stop.
Local estimates shown before reconnect re-sync when server telemetry
and queued occupancy actions arrive.

### Reversible migration

- Up: `node backend/src/db/migrate.js` applies `occupancy-migration.sql`.
- Down: `node backend/src/db/migrate-occupancy-down.js`.

---

## 12. Congestion engine v2 + targeted conductor SMS

### Segment output (extends 5.2)

`GET /api/v1/segments/status` returns per segment `segmentId`, `routeId`,
`avgSpeedKmh`, `normalSpeedKmh`, `baselineSpeedKmh`, `baselineSource`, `status`
(backward-compatible `free|slow|congested|unknown`), `state`
(`active|cleared|unknown`), `severity` (`moderate|severe|null`),
`vehicleCount`, `speedRatio`, `estimatedDelayMin`, `nextStopEtaMin`,
`lastTelemetryAt`, `telemetryAgeSeconds`, `activeSince`, `updatedAt`.

**Baselines.** Historical `segment_baselines` are keyed by
`(segment_id, hour_of_day, day_of_week)`, learned from recorded pings including
late-synced batches over `CONGESTION_BASELINE_DAYS` (90); fallback is route
`normalSpeedKmh`. Pings inside `CONGESTION_STOP_GEOFENCE_RADIUS_M` around stops
are excluded; stopped dwell is not road slowdown. Live evaluation uses
`recorded_at`, never `received_at`, and only pings in `CONGESTION_WINDOW_MINUTES`.
Stale or late-synced offline pings do not trigger live alerts; segments without
fresh telemetry are `unknown`. GPS is matched to verified route/stop segments
loaded from `routes.geojson`; unmatched/off-route pings are ignored.

**Condition.** Raise `moderate` when speed/baseline is below
`CONGESTION_RAISE_MODERATE_RATIO` (0.55); raise `severe` below
`CONGESTION_RAISE_SEVERE_RATIO` (0.35); clear at or above
`CONGESTION_CLEAR_RATIO` (0.70); severe?moderate threshold is
`CONGESTION_CLEAR_SEVERE_TO_MODERATE_RATIO`. Raise requires `>=
CONGESTION_MIN_VEHICLES` (2 live vehicles) **or** `>=
CONGESTION_SUSTAINED_SLOWDOWN_MS` (5 min) sustained slowdown. Separate
raise/clear ratios provide hysteresis. `estimatedDelayMin` uses segment length
and observed speed vs baseline; `nextStopEtaMin` uses current speed.

### Socket.IO

- `segment:status` � changed segment
- `congestion:raised` � active raised
- `congestion:updated` � severity/active details changed or escalated
- `congestion:cleared` � active?cleared
- history API `GET /api/v1/congestion/history?segmentId=R1-S01-S02&routeId=R1&limit=50`
- `POST /api/v1/vehicles/:id/shift` `{ "active": true }` Start/Stop Trip shift lifecycle

`segment_state_history` records `raised`, `escalated`, `cleared`, `unknown`
as emitted, `from_state`, `to_state`, `severity`, `vehicle_count`, speeds,
`duration_ms`, timestamp. Raw pings + segment history are pruned after
`CONGESTION_HISTORY_DAYS` (90); `segment_baselines` are retained as rollups.

### SMS targeting + templates (Ethio Telecom Direct / generic webhook)

Congestion SMS replaces in-app FCM push. Recipients are active registered
conductors with `sms_consent` on the route, **active shifts**, on-route,
**ahead** vehicles only; vehicles already passed, opposite-direction, off-route,
or `Stop Trip` vehicles receive nothing. Unknown latest stop/leg cannot confirm
ahead. `CONGESTION_REQUIRE_ACTIVE_SHIFT=false` disables shift filtering.

One SMS per congestion event per segment per vehicle. Shared per-bus daily total
`SMS_DAILY_MAX_PER_DEVICE` (18 recommended); congestion `SMS_CONGESTION_DAILY_PER_BUS`
default **5**; global `SMS_DAILY_MAX_TOTAL`, per-minute `SMS_DEVICE_RATE_PER_MINUTE`,
`SMS_DAILY_SPEND_CAP`, `SMS_ESTIMATED_COST`, `SMS_MAX_RETRIES`, and `SMS_MODE=mock`
or `DEMO_MODE`. `CONGESTION_ALERT_COOLDOWN_MS` limits alert cooldown. Clear SMS is only
sent when `CONGESTION_CLEAR_SMS=true`, only to approaching vehicles that received
the active alert and have not yet passed the segment. Dispatch log + receipts are in SMS
sections 6.2�6.3; congestion `kind=congestion`; no Unicode/Amharic UCS-2.

Template, max **160 GSM-7 ASCII**, truncated:
```text
JxtTap: Heavy traffic ahead (Bole-Megenagna), ~12m delay. Next stop ETA +8m.
```
Moderate uses `Moderate traffic`. Fields: affected stretch, `moderate|severe`,
estimated delay, updated next-stop ETA. Clear template `JxtTap: Clear ahead (...).`
Provider receipts `queued`, `sent`, `delivered`, `failed`. `SMS_GATEWAY_URL`
+ optional `SMS_GATEWAY_API_KEY`, `SMS_FROM_NUMBER`, `SMS_WEBHOOK_SECRET`;
Ethio Telecom Direct requires deployment-specific base URL/credentials adapter
configuration. Retry + rate limits use durable `sms_messages`, not FCM.

`SMS_PROVIDER=ethio-telecom-direct` selects the Ethio Telecom Direct Bulk SMS
adapter. It sends one JSON POST per recipient with recipient, message, and optional
sender fields. `ETHIO_TELECOM_DIRECT_BASE_URL` (aliases `_URL`, `_ENDPOINT`) is
required; `ETHIO_TELECOM_DIRECT_API_KEY` or `_TOKEN`, `_API_KEY_HEADER`
(default `Authorization`), `_AUTH_SCHEME` (default `Bearer`),
`_USERNAME` + `_PASSWORD`, `_SENDER` or `_SENDER_ID`, `_SENDER_FIELD`,
`_RECIPIENT_FIELD`, `_MESSAGE_FIELD`, and `_URL`/`_BASE_URL`/`_ENDPOINT`
are optional. Recipient/message/sender field names default to `to`, `message`,
`sender`. Provider `providerMessageId`, `messageId`, `message_id`, `id`, `sid`,
`reference`, `referenceId`, `reference_id`, `requestId`, `request_id`,
`transactionId`, or `transaction_id` is stored when returned.
Carrier-specific endpoint, sender registration, credentials, receipt status
mapping, and any provider-required request aliases are deployment configuration;
delivery receipts use the SMS webhook in section 6.3.

### Scheduler + simulator

In-process scheduler `CONGESTION_SCHEDULER=inline` (default); `external` uses
`node backend/src/worker.js`; `off` disables. Worker separation is ready for a
Render Background Worker; current recommendation is Render Starter in-process.
Every `CONGESTION_RECOMPUTE_MS`; baseline rebuild `CONGESTION_BASELINE_REBUILD_MS`.

Simulator marks shifts and emits stop dwells/slowdowns. Replay a recording
(including stop dwells + slowdowns), strictly mock SMS, no live carrier:
```bash
node simulator/replay.js recorded-trip.json --speed 4 --url http://localhost:3000
```
Run replay against a backend started with `SMS_MODE=mock`; `SMS_GATEWAY_URL`
must not be set to a live provider.

### Reversible migration

Up `node backend/src/db/migrate.js`; down `node backend/src/db/migrate-congestion-down.js`.
SQL `congestion-migration.sql`, `congestion-migration-down.sql`.
