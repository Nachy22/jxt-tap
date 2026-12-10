CREATE TABLE IF NOT EXISTS vehicle_occupancy (
  vehicle_id TEXT PRIMARY KEY,
  route_id TEXT,
  estimated_load INTEGER NOT NULL DEFAULT 0 CHECK (estimated_load >= 0),
  state TEXT NOT NULL DEFAULT 'empty' CHECK (state IN ('empty', 'seats', 'standing', 'full')),
  confidence NUMERIC(4, 3) NOT NULL DEFAULT 0.5 CHECK (confidence >= 0 AND confidence <= 1),
  source TEXT NOT NULL DEFAULT 'estimate' CHECK (source IN ('estimate', 'manual')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_stop_id TEXT,
  last_stop_at TIMESTAMPTZ,
  stop_count INTEGER NOT NULL DEFAULT 0,
  override_state TEXT CHECK (override_state IN ('empty', 'seats', 'standing', 'full')),
  override_created_at TIMESTAMPTZ,
  override_created_stop_count INTEGER,
  override_expires_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS occupancy_legs (
  id BIGSERIAL PRIMARY KEY,
  vehicle_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  board_stop_id TEXT,
  alight_stop_id TEXT,
  kind TEXT NOT NULL DEFAULT 'paid' CHECK (kind IN ('paid', 'cash', 'sim', 'other')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_occupancy_legs_vehicle ON occupancy_legs (vehicle_id);
CREATE INDEX IF NOT EXISTS idx_occupancy_legs_alight ON occupancy_legs (vehicle_id, alight_stop_id);

ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS capacity INTEGER NOT NULL DEFAULT 12;
ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS standing_allowance INTEGER NOT NULL DEFAULT 3;
ALTER TABLE vehicles DROP CONSTRAINT IF EXISTS vehicles_capacity_positive;
ALTER TABLE vehicles ADD CONSTRAINT vehicles_capacity_positive CHECK (capacity > 0);
ALTER TABLE vehicles DROP CONSTRAINT IF EXISTS vehicles_standing_allowance_nonnegative;
ALTER TABLE vehicles ADD CONSTRAINT vehicles_standing_allowance_nonnegative CHECK (standing_allowance >= 0);
