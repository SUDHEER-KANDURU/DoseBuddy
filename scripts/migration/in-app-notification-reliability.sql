-- Additive only. Rehearse on a disposable TiDB database before applying to
-- production. Existing missed notifications and read timestamps are retained.
ALTER TABLE missed_notifications ADD COLUMN dismissed_at DATETIME(3) NULL;

CREATE TABLE in_app_notifications (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  event_key VARCHAR(191) NOT NULL,
  type VARCHAR(24) NOT NULL,
  title VARCHAR(120) NOT NULL,
  body VARCHAR(500) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  read_at DATETIME(3) NULL,
  dismissed_at DATETIME(3) NULL,
  UNIQUE KEY uq_in_app_user_event (user_id,event_key),
  KEY idx_in_app_user_time (user_id,created_at),
  CONSTRAINT fk_in_app_notification_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
