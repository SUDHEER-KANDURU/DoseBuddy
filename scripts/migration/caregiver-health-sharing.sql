-- Apply only after a checked backup and a disposable TiDB rehearsal.
-- Existing caregiver relationships and invitations remain opted out.
ALTER TABLE caregiver_invitations ADD COLUMN can_view_symptoms TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE caregiver_invitations ADD COLUMN can_view_water_intake TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE caregiver_relationships ADD COLUMN can_view_symptoms TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE caregiver_relationships ADD COLUMN can_view_water_intake TINYINT(1) NOT NULL DEFAULT 0;
