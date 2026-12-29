-- Additive migration for one-hour snooze. Apply before deploying the simplified scheduler.
ALTER TABLE water_intake_preferences ADD COLUMN snoozed_until DATETIME(3) NULL;
