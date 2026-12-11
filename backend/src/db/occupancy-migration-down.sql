DROP TABLE IF EXISTS occupancy_legs;
DROP TABLE IF EXISTS vehicle_occupancy;

ALTER TABLE vehicles DROP CONSTRAINT IF EXISTS vehicles_capacity_positive;
ALTER TABLE vehicles DROP CONSTRAINT IF EXISTS vehicles_standing_allowance_nonnegative;
ALTER TABLE vehicles DROP COLUMN IF EXISTS capacity;
ALTER TABLE vehicles DROP COLUMN IF EXISTS standing_allowance;
