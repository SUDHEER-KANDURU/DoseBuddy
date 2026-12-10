-- Separate, additive emergency-sharing migration. Apply only through the
-- registered migration gate after verifying the target environment.
CREATE TABLE IF NOT EXISTS emergency_sharing_settings (
  user_id BIGINT NOT NULL PRIMARY KEY,
  caregiver_relationship_id BIGINT UNSIGNED NULL,
  auto_alerts_enabled TINYINT(1) NOT NULL DEFAULT 0,
  share_location TINYINT(1) NOT NULL DEFAULT 0,
  consent_created_at DATETIME(3) NULL,
  consent_updated_at DATETIME(3) NULL,
  consent_version SMALLINT UNSIGNED NOT NULL DEFAULT 1,
  CONSTRAINT fk_emergency_settings_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_emergency_settings_relationship FOREIGN KEY (caregiver_relationship_id) REFERENCES caregiver_relationships(id) ON DELETE SET NULL,
  CONSTRAINT chk_emergency_settings_flags CHECK (auto_alerts_enabled IN (0,1) AND share_location IN (0,1))
);

CREATE TABLE IF NOT EXISTS emergency_events (
  id CHAR(36) NOT NULL PRIMARY KEY,
  user_id BIGINT NOT NULL,
  conversation_id VARCHAR(128) NOT NULL,
  relationship_id BIGINT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_emergency_conversation (user_id, conversation_id),
  KEY idx_emergency_user_created (user_id, created_at),
  CONSTRAINT fk_emergency_event_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_emergency_event_relationship FOREIGN KEY (relationship_id) REFERENCES caregiver_relationships(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS emergency_delivery_attempts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event_id CHAR(36) NOT NULL,
  subscription_id INT NOT NULL,
  outcome ENUM('CLAIMED','ACCEPTED','RETRY','FAILED','EXPIRED','UNCERTAIN') NOT NULL,
  attempt_count INT UNSIGNED NOT NULL DEFAULT 1,
  provider_status SMALLINT UNSIGNED NULL,
  dispatch_started_at DATETIME(3) NULL,
  lease_expires_at DATETIME(3) NULL,
  next_attempt_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_emergency_delivery (event_id, subscription_id),
  KEY idx_emergency_retry (outcome, next_attempt_at),
  CONSTRAINT fk_emergency_attempt_event FOREIGN KEY (event_id) REFERENCES emergency_events(id) ON DELETE CASCADE,
  CONSTRAINT fk_emergency_attempt_subscription FOREIGN KEY (subscription_id) REFERENCES push_subscriptions(id) ON DELETE CASCADE
);
