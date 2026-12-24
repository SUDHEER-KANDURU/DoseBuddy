-- One-time additive migration for existing water_reminder_dispatches tables.
-- Review against a disposable restore before applying to any live database.
-- Existing CLAIMED rows retain NULL lease and are never replayed automatically.
ALTER TABLE water_reminder_dispatches
  ADD COLUMN attempt_count INT NOT NULL DEFAULT 1,
  ADD COLUMN next_attempt_at DATETIME(3) NULL,
  ADD COLUMN lease_expires_at DATETIME(3) NULL,
  ADD COLUMN dispatch_started_at DATETIME(3) NULL,
  ADD COLUMN provider_status INT NULL;

-- TiDB creates the index after the new column exists.
ALTER TABLE water_reminder_dispatches
  ADD KEY idx_water_dispatch_retry (outcome,next_attempt_at);
