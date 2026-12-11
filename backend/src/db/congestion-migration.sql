CREATE TABLE IF NOT EXISTS segment_baselines (
  segment_id TEXT NOT NULL,
  hour_of_day INTEGER NOT NULL CHECK (hour_of_day BETWEEN 0 AND 23),
  day_of_week INTEGER NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
  avg_speed_kmh NUMERIC(8, 2) NOT NULL,
  sample_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (segment_id, hour_of_day, day_of_week)
);

CREATE TABLE IF NOT EXISTS segment_state_history (
  id BIGSERIAL PRIMARY KEY,
  segment_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  event_type TEXT NOT NULL, -- raised, escalated, cleared, updated, unknown
  from_state TEXT,
  to_state TEXT,
  severity TEXT CHECK (severity IN ('moderate', 'severe')),
  avg_speed_kmh NUMERIC(8, 2),
  baseline_speed_kmh NUMERIC(8, 2),
  vehicle_count INTEGER NOT NULL DEFAULT 0,
  duration_ms BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_segment_history_segment_time ON segment_state_history (segment_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_segment_history_created ON segment_state_history (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_segment_baselines_key ON segment_baselines (segment_id, hour_of_day, day_of_week);
