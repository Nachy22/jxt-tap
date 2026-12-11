-- Jxt Tap database schema
-- Run this once to create all tables

CREATE TABLE IF NOT EXISTS routes (
  id SERIAL PRIMARY KEY,
  name VARCHAR(100) NOT NULL,           -- e.g. "Route 23"
  description VARCHAR(255),             -- e.g. "Town - Addis Ababa"
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS stops (
  id SERIAL PRIMARY KEY,
  route_id INTEGER NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
  name VARCHAR(100) NOT NULL,           -- e.g. "Megenagna"
  sequence_order INTEGER NOT NULL,      -- order along the route, e.g. 1, 2, 3
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tariffs (
  id SERIAL PRIMARY KEY,
  route_id INTEGER NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
  from_stop_id INTEGER NOT NULL REFERENCES stops(id),
  to_stop_id INTEGER NOT NULL REFERENCES stops(id),
  fare NUMERIC(10, 2) NOT NULL,         -- e.g. 8.00
  effective_from DATE DEFAULT CURRENT_DATE,
  effective_to DATE,                    -- NULL = still active
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS accounts (
  id SERIAL PRIMARY KEY,
  phone_number VARCHAR(20) UNIQUE NOT NULL,
  balance NUMERIC(10, 2) DEFAULT 0,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS cards (
  id SERIAL PRIMARY KEY,
  uid VARCHAR(64) UNIQUE NOT NULL,      -- NFC/QR unique ID, e.g. "967AFCBE"
  account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  status VARCHAR(20) DEFAULT 'active',  -- active, blocked, lost
  issued_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS owners (
  id SERIAL PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  phone_number VARCHAR(20) UNIQUE NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS drivers (
  id SERIAL PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  phone_number VARCHAR(20) UNIQUE NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  device_id VARCHAR(100),
  -- The driver's currently active leg — updated as the bus progresses along its route
  current_route_id INTEGER REFERENCES routes(id),
  current_from_stop_id INTEGER REFERENCES stops(id),
  current_to_stop_id INTEGER REFERENCES stops(id),
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS vehicles (
  id SERIAL PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  driver_id INTEGER REFERENCES drivers(id) ON DELETE SET NULL,
  route_id INTEGER REFERENCES routes(id),
  plate_number VARCHAR(20) UNIQUE NOT NULL,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS transactions (
  id SERIAL PRIMARY KEY,
  card_id INTEGER NOT NULL REFERENCES cards(id),
  vehicle_id INTEGER REFERENCES vehicles(id),
  driver_id INTEGER REFERENCES drivers(id),
  from_stop_id INTEGER REFERENCES stops(id),
  to_stop_id INTEGER REFERENCES stops(id),
  fare_amount NUMERIC(10, 2) NOT NULL,
  status VARCHAR(20) NOT NULL,          -- success, failed_insufficient_balance
  synced_offline BOOLEAN DEFAULT FALSE, -- true if this was queued offline then synced
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS topups (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  amount NUMERIC(10, 2) NOT NULL,
  method VARCHAR(30) NOT NULL,          -- MTN Mobile Money, Airtel Money, USSD
  created_at TIMESTAMP DEFAULT NOW()
);
-- ===== JxtTap 2.0: mobility data layer =====
CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE IF NOT EXISTS location_pings (
  id          BIGSERIAL PRIMARY KEY,
  vehicle_id  TEXT NOT NULL,
  route_id    TEXT NOT NULL,
  geom        GEOGRAPHY(Point, 4326) NOT NULL,
  speed_kmh   REAL,
  recorded_at TIMESTAMPTZ NOT NULL,
  source      TEXT NOT NULL CHECK (source IN ('device', 'sim')),
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pings_route_time ON location_pings (route_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_pings_geom ON location_pings USING GIST (geom);

CREATE TABLE IF NOT EXISTS trip_events (
  id          BIGSERIAL PRIMARY KEY,
  vehicle_id  TEXT NOT NULL,
  route_id    TEXT NOT NULL,
  type        TEXT NOT NULL CHECK (type IN ('tap','cash_fare','full','seats_available','incident')),
  subtype     TEXT CHECK (subtype IN ('accident','jam','roadblock','police_check')),
  stop_id     TEXT,
  geom        GEOGRAPHY(Point, 4326),
  recorded_at TIMESTAMPTZ NOT NULL,
  source      TEXT NOT NULL CHECK (source IN ('device', 'sim')),
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_events_route_type_time ON trip_events (route_id, type, recorded_at);

-- ===== JxtTap 2.0: alerts (driver reports, detected congestion, full buses) =====
CREATE TABLE IF NOT EXISTS alerts (
  id          BIGSERIAL PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('incident', 'congestion', 'full')),
  subtype     TEXT,
  route_id    TEXT NOT NULL,
  segment_id  TEXT,
  geom        GEOGRAPHY(Point, 4326),
  message     TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_alerts_created ON alerts (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pings_time ON location_pings (recorded_at);

-- ===== JxtTap 2.0: device auth + alert acknowledgements =====
CREATE TABLE IF NOT EXISTS devices (
  id          BIGSERIAL PRIMARY KEY,
  device_id   TEXT UNIQUE NOT NULL,
  driver_id   INTEGER NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  vehicle_id  TEXT NOT NULL,            -- vehicles.plate_number, as used in telemetry
  token_hash  TEXT UNIQUE NOT NULL,     -- sha256 of the bearer token
  conductor_phone TEXT,                 -- conductor SMS number, only with consent
  sms_consent BOOLEAN NOT NULL DEFAULT false,
  consent_recorded_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_devices_driver ON devices (driver_id);

CREATE TABLE IF NOT EXISTS alert_acks (
  id          BIGSERIAL PRIMARY KEY,
  alert_id    BIGINT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
  device_id   BIGINT REFERENCES devices(id) ON DELETE SET NULL,
  acked_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (alert_id, device_id)
);
CREATE INDEX IF NOT EXISTS idx_alert_acks_alert ON alert_acks (alert_id);

-- Client-generated ids make offline ping re-sends idempotent.
ALTER TABLE location_pings ADD COLUMN IF NOT EXISTS ping_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_pings_ping_id ON location_pings (ping_id);
-- Sensor fields reported by phones (not used for congestion yet).
ALTER TABLE location_pings ADD COLUMN IF NOT EXISTS heading REAL;
ALTER TABLE location_pings ADD COLUMN IF NOT EXISTS accuracy REAL;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS conductor_phone TEXT;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS sms_consent BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS consent_recorded_at TIMESTAMPTZ;

-- ===== SMS dispatch log (conductor downlink) =====
CREATE TABLE IF NOT EXISTS sms_messages (
  id          BIGSERIAL PRIMARY KEY,
  alert_id    BIGINT REFERENCES alerts(id) ON DELETE SET NULL,
  device_id   BIGINT REFERENCES devices(id) ON DELETE SET NULL,
  to_number   TEXT NOT NULL,            -- conductor phone, never exposed publicly
  message     TEXT NOT NULL,            -- max 160 chars
  status      TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'delivered', 'failed')),
  provider_message_id TEXT,
  provider_receipt JSONB,
  error       TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at     TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  failed_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_sms_created ON sms_messages (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sms_device_day ON sms_messages (device_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sms_provider ON sms_messages (provider_message_id);
