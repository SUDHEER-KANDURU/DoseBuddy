-- Apply only after a backup and a disposable MySQL rehearsal. No production DDL is run by the application.
CREATE TABLE IF NOT EXISTS water_intake_preferences (
  user_id BIGINT NOT NULL PRIMARY KEY,
  daily_goal_ml SMALLINT UNSIGNED NOT NULL DEFAULT 2000,
  clinician_limit TINYINT(1) NOT NULL DEFAULT 0,
  reminders_enabled TINYINT(1) NOT NULL DEFAULT 0,
  interval_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 180,
  wake_start TIME NOT NULL DEFAULT '07:00:00',
  wake_end TIME NOT NULL DEFAULT '21:00:00',
  quiet_start TIME NOT NULL DEFAULT '00:00:00',
  quiet_end TIME NOT NULL DEFAULT '00:00:00',
  paused_local_date DATE NULL,
  snoozed_until DATETIME(3) NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_water_pref_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT chk_water_pref_goal CHECK (daily_goal_ml BETWEEN 50 AND 6000),
  CONSTRAINT chk_water_pref_interval CHECK (interval_minutes IN (60,120,180,240))
);

CREATE TABLE IF NOT EXISTS water_intake_entries (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  amount_ml SMALLINT UNSIGNED NOT NULL,
  logged_at DATETIME(3) NOT NULL,
  local_date DATE NOT NULL,
  time_zone VARCHAR(64) NOT NULL,
  request_id CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_water_request (user_id,request_id),
  KEY idx_water_user_day (user_id,local_date,logged_at),
  CONSTRAINT fk_water_entry_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT chk_water_amount CHECK (amount_ml BETWEEN 1 AND 2000)
);

CREATE TABLE IF NOT EXISTS water_reminder_dispatches (
  user_id BIGINT NOT NULL,
  subscription_id INT NOT NULL,
  local_date DATE NOT NULL,
  local_time TIME NOT NULL,
  outcome VARCHAR(16) NOT NULL DEFAULT 'CLAIMED',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  attempt_count INT NOT NULL DEFAULT 1,
  next_attempt_at DATETIME(3) NULL,
  lease_expires_at DATETIME(3) NULL,
  dispatch_started_at DATETIME(3) NULL,
  provider_status INT NULL,
  PRIMARY KEY (user_id,subscription_id,local_date,local_time),
  KEY idx_water_dispatch_date (local_date),
  KEY idx_water_dispatch_retry (outcome,next_attempt_at),
  CONSTRAINT fk_water_dispatch_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_water_dispatch_sub FOREIGN KEY (subscription_id) REFERENCES push_subscriptions(id) ON DELETE CASCADE,
  CONSTRAINT chk_water_dispatch_outcome CHECK (outcome IN ('CLAIMED','SENT','FAILED','UNCERTAIN'))
);
