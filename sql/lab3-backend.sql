-- Select the dedicated Lab 3 database before running this migration.
-- The existing unique index on telemetry (device_id, seq) serves the latest-by-sequence query.
ALTER TABLE devices
    ADD COLUMN IF NOT EXISTS kind ENUM('physical', 'virtual') NOT NULL DEFAULT 'physical',
    ADD COLUMN IF NOT EXISTS config_version BIGINT UNSIGNED NOT NULL DEFAULT 0
        CHECK (config_version <= 9007199254740991),
    ADD COLUMN IF NOT EXISTS interval_ms INT UNSIGNED NOT NULL DEFAULT 5000
        CHECK (interval_ms BETWEEN 1000 AND 60000);
