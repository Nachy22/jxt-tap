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


## 13. Hazards + road roughness

### Hazard reports

`POST /api/v1/hazards` requires device auth outside `DEMO_MODE`. Body:

```json
{
  "event_id": "unique-client-uuid",
  "type": "accident",
  "route_id": "R1",
  "route_segment_id": "R1-S01-S02",
  "reporter_vehicle_id": "BUS-01",
  "lat": 9.012,
  "lng": 38.761,
  "recorded_at": "2026-12-11T08:00:00Z",
  "severity": "severe"
}
```

`type` is `accident`, `flooding`, `roadblock`, `broken_road`, or `police_stop`.
`route_segment_id` is verified against the loaded route network; it is inferred
from GPS when absent or unmatched. `severity` is `moderate` or `severe`; defaults
are `severe` for accident/flooding and `moderate` otherwise. `event_id` is
unique; re-sending it returns the existing hazard without re-emitting or
re-sending SMS. `route_id`, `lat`, `lng`, and `recorded_at` are required in app
reports; `recorded_at` uses device time. `expires_at` is `recorded_at +
HAZARD_TTL_MS` (default 30 minutes), not `received_at`. `received_at` is server
receipt time. Unconfirmed active hazards are marked `cleared_at` at `expires_at`.
Re-sending late offline reports computes expiry from `recorded_at`.

Response `201 Created`, or `200 OK` for duplicate `event_id`, contains
`hazard_id` (UUID), `event_id`, `type`, `location`, `lat`, `lng`, `route_id`,
`route_segment_id`, `severity`, `reporter_vehicle_id`, `recorded_at`,
`received_at`, `expires_at`, `cleared_at`, `confirmation_count`. CamelCase
aliases are also returned. `cleared_at` is `null` while active.

### Confirmations

`POST /api/v1/hazards/:id/confirm` body:

```json
{ "confirm_event_id": "unique-confirmation-uuid", "vehicle_id": "BUS-02", "recorded_at": "..." }
```

`event_id` is accepted as an alias for `confirm_event_id`. `confirm_event_id` +
`hazard_id` is idempotent in `hazard_confirmations`. A newly inserted
confirmation increments `confirmation_count`. Confirmations by a vehicle that has
not already confirmed extend `expires_at` by `HAZARD_CONFIRM_EXTEND_MS`
(default `HAZARD_TTL_MS`). `recorded_at` defaults to server time for backend
calls; app confirmations stamp device time. Off-shift restrictions apply to SMS
targeting, not hazard history.

`GET /api/v1/hazards?includeCleared=true&routeId=R1` returns `{ "hazards": [...] }`;
`includeCleared=false` returns active hazards only. Active + cleared hazards are
rendered on the operations map with type, severity, confirmation count, update
age, route segment, and cleared state.

### Targeted hazard SMS

A newly created hazard emits `hazard:created`; confirmations emit
`hazard:confirmed`; expiry or clearing emits `hazard:expired_or_cleared`. SMS
recipients are registered conductors with `sms_consent`, on the hazard route,
active shifts (`Start Trip`), currently on-route, and **ahead** of
`route_segment_id` using segment position + heading. Already passed,
opposite-direction, off-route, off-shift, unknown-position, and `Stop Trip`
vehicles receive nothing. `HAZARD_REQUIRE_ACTIVE_SHIFT=false` disables only shift
filtering.

One SMS per hazard per vehicle, dispatched through the shared SMS provider
(including `SMS_PROVIDER=ethio-telecom-direct`) with retry + durable
`sms_messages`, shared per-bus daily total, per-minute, congestion-independent
daily total, spend caps, and `SMS_MAX_RETRIES`. Shared per-bus daily total is
`SMS_DAILY_MAX_PER_DEVICE`; other shared caps are `SMS_DAILY_MAX_TOTAL`,
`SMS_DEVICE_RATE_PER_MINUTE`, `SMS_DAILY_SPEND_CAP`, `SMS_ESTIMATED_COST`.
No separate hazard SMS budget is created.

Template, max **160 GSM-7 ASCII**, English/transliterated, truncated:

```text
JxtTap: Accident ahead (Bole-Megenagna), severe. Slow down.
```

Type labels: `Accident`, `Flooding`, `Roadblock`, `Broken road`, `Police stop`.
Affected stretch, type, severity, and `Slow down.` are included. No Unicode /
Amharic UCS-2. No in-app FCM push; no rider-facing hazard view; no municipal
reporting.

### Passive roughness

`POST /api/v1/telemetry/roughness` accepts `{ "events": [...] }` (`roughness`
or `spikes` alias), at most 500 per batch. Each event requires `event_id`,
`vehicle_id`, `route_id`, `lat`, `lng`, `recorded_at`, and
`vertical_acceleration_mps2`; backend `acceleration_mps2`, `acceleration`, or
`intensity` aliases are accepted. `speed_kmh`, `route_segment_id`, `source`
(`device`/`sim`) are optional. `route_segment_id` is verified; otherwise GPS is
matched. `event_id` is unique; duplicates are ignored. Response `202 Accepted`
`{ "accepted": n, "duplicates": n }`.

Android app (offline-first, shift-bound): accelerometer is subscribed only while
`Start Trip` is active **and** speed is above `MOVING_SPEED_KMH`. Vertical
acceleration spikes on the phone accelerometer z axis above
`ROUGHNESS_SPIKE_THRESHOLD_MPS2` (2.5 m/s²; z-axis acceleration magnitude changes relative to resting gravity) are throttled
to at least `ROUGHNESS_MIN_SPIKE_GAP_MS` (500 ms); sampling uses
`ROUGHNESS_SAMPLE_INTERVAL_MS` (200 ms); batches use
`ROUGHNESS_BATCH_MAX` (50) and `ROUGHNESS_FLUSH_INTERVAL_MS` (30 s). Spike
payloads include `event_id`, `recorded_at`, current speed, GPS `lat`/`lng`,
route + optional route segment. Failed sends remain in `pending_roughness`;
`pending_hazards` and `pending_roughness` in `op-sqlite` preserve unique event
ids. Local app hazard buttons are `Accident`, `Flooding`, `Roadblock`,
`Broken Road`, `Police Stop`, active shift only; confirmations use unique
`confirm_event_id`. Conductor phone/contact fields are not added to hazard or
roughness logs. Access to sensors remains shift-bound; location permissions are
shift-bound.

### Segment `road_quality`

`GET /api/v1/segments/status` adds per-segment `road_quality`
(`good`, `fair`, `rough`, `unknown`), `road_quality_score` (numeric 0-100;
0 when unknown), `road_quality_sample_count`, `sample_count`,
`vehicle_count`, `road_quality_last_updated_at`, and `last_update_age_seconds`.
CamelCase aliases `roadQuality`, `roadQualityScore`, `roadQualitySampleCount`,
`roadQualityLastUpdatedAt` are returned.

Quality uses recent roughness spikes in `ROAD_QUALITY_WINDOW_DAYS` (90).
`rough` requires at least `ROUGHNESS_MIN_SPIKES` (2) spikes and
`ROUGHNESS_MIN_VEHICLES` (2) distinct vehicles on the same verified route
segment; unmatched segments can additionally be clustered in PostGIS
(`ST_ClusterDBSCAN`) with spatial clustering query support. Other samples are
`good`/`fair` by numeric score; no recent samples are `unknown`. Score rewards
fewer/milder spikes. The operations map renders road quality + score + sample
count + last-update age along route segments; road quality colors are used when
congestion state is unknown. Last-update age is rendered. Dashboard congestion
and hazard views refresh over polling; Socket.IO congestion events remain live.

Raw roughness spikes are pruned after `ROUGHNESS_RETENTION_DAYS` (90); app
offline queue retains at most 2000 pending roughness events; raw + segment
history prune elsewhere remains separate. No 90-day rollup is created in this
migration; retention satisfies storage bounds without a new billing service.

### Reversible migration

Up `node backend/src/db/migrate.js` or `node backend/src/db/migrate-hazards.js`.
Down `node backend/src/db/migrate-hazards-down.js`. SQL
`hazard-migration.sql`, `hazard-migration-down.sql`.

---

## 14. Commuter visibility + conductor neighbor buses

### Public approaching vehicles

`GET /api/v1/public/routes/:id/vehicles` — no login / account required.

Query params:
- `stop_seq` optional stop `order`, stop id, or 1-based stop sequence; default first stop
- `direction` optional `forward` (default) or `reverse`

Response `{ route_id, stop_seq, stop_id, direction, vehicles }`. Vehicles are
on-route and (when `stop_seq` is supplied) approaching that stop in `direction`.
Sorted by `eta_minutes`. Vehicle fields are strictly whitelisted:
`vehicle_id`, `route_id`, `direction`, `position` (`lat`,`lng`), `eta_minutes`,
`occupancy` `{ state, estimated_load, source, is_stale }`, `updated_at`, `age_sec`.
`occupancy.state` is `empty`, `seats`, `standing`, `full`, or `unknown`;
`source` is `estimate` or `manual`. `age_sec` / `updated_at` report reading
freshness; `is_stale` is true when age exceeds `PUBLIC_STALENESS_SEC`
(default 180). `eta_minutes` is `null` when it cannot be estimated; ETA uses
route distance + current speed, normal route speed fallback. `vehicle_id` is a
vehicle plate/trip id, not a driver id. No driver names/ids/phones, conductor
phone, passenger card ids, fares, revenue, earnings, raw events, or owner fields.

Response cache TTL `PUBLIC_CACHE_TTL_MS` (default 10000); `X-Cache: HIT` /
`MISS`; `Cache-Control: public, max-age=...`; key = route + `stop_seq` +
`direction`. Rate limit `PUBLIC_RATE_LIMIT_MAX` (default 120) per
`PUBLIC_RATE_LIMIT_WINDOW_MS` (default 60000) per client/IP; excess requests
`429` + `Retry-After`. Cache is in-memory per backend instance; shared Redis /
Render Key Value can replace it when scaled. No vendor cost added.

Commuter page `dashboard/commuter.html` (or `/commuter.html` when the dashboard
root is mounted; `/dashboard/commuter.html` when `dashboard/` is served from the
repository root) or direct static file: no login; mobile-first; pick
route + stop; compact approaching list + map. Occupancy labels `Empty`,
`Seats Available`, `Standing Room Only`, `Full`, `Unknown`. Reading `age_sec` /
last update shown; readings older than `PUBLIC_STALENESS_SEC`, `is_stale`, or
unknown age are visually greyed/dimmed. Loading + error states; last synced
readings retained on connection errors; automatic retry; Socket.IO `connect`,
`reconnect`, `vehicle:position`, `occupancy`, `segment:status` trigger sync;
`reconnect:true`; periodic refresh + `online`. Socket.IO sync re-fetches
sanitized REST output; no commuter push, ticketing, reservations, native app,
owner earnings, or rider fare screens. `?api=` can select backend base URL.

### Conductor neighbors + headway

`GET /api/v1/vehicles/:id/neighbors` returns sanitized `vehicle_id`, `route_id`,
`direction`, `ahead`, `behind`, `gap_sec_ahead`, `gap_sec_behind`,
`bunching_ahead`, `gap_behind`, `sms_preview`, `updated_at`, `age_sec`.
`ahead` / `behind` are `null` or neighbor vehicle output + `gap_sec`; matching
is restricted to same route + direction; already ordered by route progress;
`gap_sec` is time gap estimated from spacing + speed. Neighbor `occupancy`
(`state`, `estimated_load`, `source`, `is_stale`), `updated_at`, `age_sec`, and
sanitized `position` are included. Unknown/off-route positions cannot confirm
neighbors. Forbidden fields are removed.

Events:
- `bunching_ahead` when `ahead.gap_sec <= HEADWAY_BUNCHING_THRESHOLD_SEC`
  (default 180)
- `gap_behind` when no `behind` or `behind.gap_sec >=
  HEADWAY_GAP_THRESHOLD_SEC` (default 900)
- `cleared` emitted per event when spacing recovers; aliases `gap_behind` /
  `bunching_ahead` clear independently.

Per-vehicle + per-event cooldown `HEADWAY_EVENT_COOLDOWN_MS` (default 600000)
prevents SMS/alert spam; clears are not cooldown-blocked. Scheduler evaluates
active tracked vehicles every `HEADWAY_EVALUATE_MS` (default 15000).
Conditions evaluated separately per vehicle. No bunching SMS digests outside
this per-vehicle alert; no commuter push.

Conductor alert + data-free SMS `kind=incident`, `subtype=headway_bunching_ahead`,
`headway_gap_behind`, `headway_cleared`, message + SMS
`<= 160`-character GSM-7 ASCII, transliterated. SMS recipients are restricted to
`recipient.vehicle_id === vehicleId`, registered `sms_consent`, active shift
(`Start Trip`), and shared `sendSmsAlertToRoute` `uniquePerEvent`, retry,
dispatch log + shared per-bus caps + `SMS_PROVIDER=ethio-telecom-direct`
(Ethio Telecom Direct Bulk SMS `ETB 0.046/SMS` incl. 15% VAT in bulk tier per
issue budget; no other vendor cost; shared profitable model costs unchanged).
Example SMS `JxtTap: Bus ahead is 3 min away and full. Slow down.` Gap SMS
`JxtTap: Large headway gap. Speed up only if safe.` Clear SMS `JxtTap:
Spacing recovered.`. Rate-limited notices clear when spacing recovers.

Conductor app panel `Nearby Buses`: bus ahead + bus behind on same route /
direction, `gap_sec`, occupancy state, `age_sec` / `updated_at`; bunching +
gap warnings; `sms_preview`; last synced readings retained on connection
failure; automatic polling; no driver identity, phones, card/fare, earnings.
Simulator fleet of 5 buses per route can verify nearest `ahead` / `behind` +
gap + occupancy + age; injected `bunching_ahead` / `gap_behind` events verify
trigger + `cleared`.

### Privacy + infrastructure

No new vendor; response caching 10s + rate limiting; public payloads are
whitelists not redacted dumps. Linked account/contact data remains separate
from trip/hazard logs. No camera, commuter tracking, seat reservation,
municipal reporting, rider-facing alerts, or owner-facing earnings. Compact
payloads target slow/intermittent connections; SMS uses registered conductors
with explicit `sms_consent`. No live carrier or Render Postgres changes are
implied by code; production needs shared cache + rate limits across multiple
Render instances, real carrier verification, and battery/network measurement.
