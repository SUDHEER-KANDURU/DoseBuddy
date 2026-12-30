-- Additive migration for the Emergency Assistance workflow. Run only after
-- the existing emergency-sharing migration, against a verified target.
ALTER TABLE emergency_events MODIFY COLUMN relationship_id BIGINT UNSIGNED NULL;
ALTER TABLE emergency_events DROP FOREIGN KEY fk_emergency_event_relationship;
ALTER TABLE emergency_events ADD CONSTRAINT fk_emergency_event_relationship FOREIGN KEY (relationship_id) REFERENCES caregiver_relationships(id) ON DELETE SET NULL;
ALTER TABLE emergency_events ADD COLUMN trigger_source VARCHAR(16) NOT NULL DEFAULT 'AI';
ALTER TABLE emergency_events ADD COLUMN status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE';
ALTER TABLE emergency_events ADD COLUMN share_location TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE emergency_events ADD COLUMN latitude DECIMAL(9,6) NULL;
ALTER TABLE emergency_events ADD COLUMN longitude DECIMAL(9,6) NULL;
ALTER TABLE emergency_events ADD COLUMN location_note VARCHAR(160) NULL;
ALTER TABLE emergency_events ADD COLUMN location_updated_at DATETIME(3) NULL;
ALTER TABLE emergency_events ADD COLUMN sharing_expires_at DATETIME(3) NULL;
ALTER TABLE emergency_events ADD COLUMN resolved_at DATETIME(3) NULL;
ALTER TABLE emergency_events ADD KEY idx_emergency_status_expiry (status,sharing_expires_at);
-- Existing single-caregiver records are historical. They must not reopen as live alerts.
UPDATE emergency_events SET status='EXPIRED',sharing_expires_at=created_at WHERE sharing_expires_at IS NULL;

CREATE TABLE IF NOT EXISTS emergency_email_attempts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event_id CHAR(36) NOT NULL,
  caregiver_user_id BIGINT NOT NULL,
  outcome VARCHAR(16) NOT NULL DEFAULT 'CLAIMED',
  attempt_count SMALLINT UNSIGNED NOT NULL DEFAULT 1,
  provider_status SMALLINT UNSIGNED NULL,
  dispatch_started_at DATETIME(3) NULL,
  next_attempt_at DATETIME(3) NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_emergency_email (event_id,caregiver_user_id),
  KEY idx_emergency_email_retry (outcome,next_attempt_at),
  CONSTRAINT fk_emergency_email_event FOREIGN KEY (event_id) REFERENCES emergency_events(id) ON DELETE CASCADE,
  CONSTRAINT fk_emergency_email_caregiver FOREIGN KEY (caregiver_user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS emergency_caregiver_responses (
  event_id CHAR(36) NOT NULL,
  caregiver_user_id BIGINT NOT NULL,
  status VARCHAR(16) NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (event_id,caregiver_user_id),
  CONSTRAINT fk_emergency_response_event FOREIGN KEY (event_id) REFERENCES emergency_events(id) ON DELETE CASCADE,
  CONSTRAINT fk_emergency_response_caregiver FOREIGN KEY (caregiver_user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS emergency_medical_profiles (
  user_id BIGINT NOT NULL PRIMARY KEY,
  allergies VARCHAR(500) NULL,
  medications VARCHAR(500) NULL,
  conditions VARCHAR(500) NULL,
  blood_group VARCHAR(8) NULL,
  notes VARCHAR(500) NULL,
  share_with_caregivers TINYINT(1) NOT NULL DEFAULT 0,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_emergency_profile_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
