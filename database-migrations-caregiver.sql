-- DoseBuddy caregiver support (additive migration; do not apply to a shared DB
-- without the normal migration review and backup gates).
-- MySQL 8.0+. Requires users, dose_occurrences and push_subscriptions.

CREATE TABLE IF NOT EXISTS caregiver_invitations (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  patient_id BIGINT NOT NULL,
  caregiver_email VARCHAR(254) NOT NULL,
  status ENUM('PENDING','ACCEPTED','EXPIRED','CANCELLED') NOT NULL DEFAULT 'PENDING',
  can_view_medication_schedule BOOLEAN NOT NULL DEFAULT FALSE,
  can_view_adherence_history BOOLEAN NOT NULL DEFAULT FALSE,
  receive_missed_dose_alerts BOOLEAN NOT NULL DEFAULT FALSE,
  receive_chatbot_alerts BOOLEAN NOT NULL DEFAULT FALSE,
  patient_consent_at DATETIME(3) NOT NULL,
  chatbot_consent_at DATETIME(3) NULL,
  expires_at DATETIME(3) NOT NULL,
  accepted_at DATETIME(3) NULL,
  canceled_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  pending_slot TINYINT GENERATED ALWAYS AS (CASE WHEN status='PENDING' THEN 1 ELSE NULL END) STORED,
  INDEX idx_caregiver_invite_email_status (caregiver_email,status,expires_at),
  INDEX idx_caregiver_invite_patient (patient_id,status,created_at),
  UNIQUE KEY uq_caregiver_pending_invite (patient_id,caregiver_email,pending_slot),
  CONSTRAINT fk_caregiver_invite_patient FOREIGN KEY (patient_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS caregiver_relationships (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  patient_id BIGINT NOT NULL,
  caregiver_user_id BIGINT NOT NULL,
  status ENUM('ACTIVE','REVOKED') NOT NULL DEFAULT 'ACTIVE',
  can_view_medication_schedule BOOLEAN NOT NULL DEFAULT FALSE,
  can_view_adherence_history BOOLEAN NOT NULL DEFAULT FALSE,
  receive_missed_dose_alerts BOOLEAN NOT NULL DEFAULT FALSE,
  receive_chatbot_alerts BOOLEAN NOT NULL DEFAULT FALSE,
  patient_consent_at DATETIME(3) NOT NULL,
  chatbot_consent_at DATETIME(3) NULL,
  revoked_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_caregiver_relationship (patient_id,caregiver_user_id),
  INDEX idx_caregiver_relationship_active (caregiver_user_id,status,patient_id),
  INDEX idx_patient_relationship_active (patient_id,status,caregiver_user_id),
  CONSTRAINT fk_caregiver_relationship_patient FOREIGN KEY (patient_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_caregiver_relationship_user FOREIGN KEY (caregiver_user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS caregiver_alert_attempts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event_key VARCHAR(191) NOT NULL,
  event_type ENUM('MISSED_DOSE','PATIENT_APPROVED_CHAT') NOT NULL,
  relationship_id BIGINT UNSIGNED NOT NULL,
  subscription_id INT NOT NULL,
  occurrence_id BIGINT NULL,
  outcome ENUM('CLAIMED','SENT','RETRY','FAILED','EXPIRED','UNCERTAIN') NOT NULL,
  attempt_count TINYINT UNSIGNED NOT NULL DEFAULT 1,
  provider_status SMALLINT NULL,
  error_category VARCHAR(64) NULL,
  next_attempt_at DATETIME(3) NULL,
  dispatch_started_at DATETIME(3) NULL,
  lease_expires_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_caregiver_alert_dedupe (event_key,relationship_id,subscription_id),
  INDEX idx_caregiver_alert_retry (outcome,next_attempt_at),
  CONSTRAINT fk_caregiver_alert_relationship FOREIGN KEY (relationship_id) REFERENCES caregiver_relationships(id) ON DELETE CASCADE,
  CONSTRAINT fk_caregiver_alert_subscription FOREIGN KEY (subscription_id) REFERENCES push_subscriptions(id) ON DELETE CASCADE,
  CONSTRAINT fk_caregiver_alert_occurrence FOREIGN KEY (occurrence_id) REFERENCES dose_occurrences(id) ON DELETE SET NULL
) ENGINE=InnoDB;
