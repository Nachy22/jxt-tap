CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE IF NOT EXISTS hazards (
  hazard_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id TEXT UNIQUE NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('accident', 'flooding', 'roadblock', 'broken_road', 'police_stop')),
  location GEOGRAPHY(Point, 4326) NOT NULL,
  route_id TEXT NOT NULL,
  route_segment_id TEXT,
  severity TEXT NOT NULL DEFAULT 'moderate' CHECK (severity IN ('moderate', 'severe')),
  reporter_vehicle_id TEXT,
  recorded_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  cleared_at TIMESTAMPTZ,
  confirmation_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS hazard_confirmations (
  hazard_id UUID NOT NULL REFERENCES hazards(hazard_id) ON DELETE CASCADE,
  confirm_event_id TEXT NOT NULL,
  vehicle_id TEXT,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (hazard_id, confirm_event_id)
);

CREATE TABLE IF NOT EXISTS roughness_spikes (
  event_id TEXT PRIMARY KEY,
  vehicle_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  route_segment_id TEXT,
  location GEOGRAPHY(Point, 4326) NOT NULL,
  speed_kmh DOUBLE PRECISION,
  vertical_acceleration_mps2 DOUBLE PRECISION NOT NULL,
  intensity DOUBLE PRECISION NOT NULL DEFAULT 0,
  recorded_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  source TEXT NOT NULL DEFAULT 'device' CHECK (source IN ('device', 'sim'))
);

CREATE INDEX IF NOT EXISTS idx_hazards_active ON hazards (route_id, route_segment_id, expires_at) WHERE cleared_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_hazards_recorded ON hazards (recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_hazard_confirmations_vehicle ON hazard_confirmations (hazard_id, vehicle_id);
CREATE INDEX IF NOT EXISTS idx_roughness_segment_time ON roughness_spikes (route_segment_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_roughness_vehicle_time ON roughness_spikes (vehicle_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_roughness_location ON roughness_spikes USING GIST (location);
CREATE INDEX IF NOT EXISTS idx_roughness_time ON roughness_spikes (recorded_at);
