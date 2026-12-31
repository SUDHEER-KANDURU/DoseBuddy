-- Additive migration for emergency location accuracy. Review the target schema
-- before applying. This file is prepared only; do not run on production without
-- explicit authorization and a verified backup.
ALTER TABLE emergency_events ADD COLUMN accuracy_m DECIMAL(8,2) NULL;
