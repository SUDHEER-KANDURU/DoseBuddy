-- Apply separately after database-migrations.sql, using the documented guarded
-- migration process. Never run against production as part of a code rollout.
-- Historical MISSED occurrences are retained for history but are not re-pushed.
CREATE TABLE IF NOT EXISTS missed_notifications (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  event_id VARCHAR(191) NOT NULL,
  user_id BIGINT NOT NULL,
  occurrence_id BIGINT NULL,
  title VARCHAR(120) NOT NULL,
  body VARCHAR(500) NOT NULL,
  local_date DATE NOT NULL,
  local_time TIME NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  read_at DATETIME(3) NULL,
  push_outcome VARCHAR(24) NOT NULL DEFAULT 'PENDING',
  push_subscription_id INT NULL,
  push_claim_token VARCHAR(64) NULL,
  push_attempt_count INT NOT NULL DEFAULT 0,
  push_next_attempt_at DATETIME(3) NULL,
  push_lease_expires_at DATETIME(3) NULL,
  push_dispatch_started_at DATETIME(3) NULL,
  UNIQUE KEY uq_missed_event (event_id),
  INDEX idx_missed_user_time (user_id, created_at),
  INDEX idx_missed_retry (push_outcome, push_next_attempt_at),
  CONSTRAINT fk_missed_notification_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_missed_notification_occurrence FOREIGN KEY (occurrence_id) REFERENCES dose_occurrences(id) ON DELETE SET NULL,
  CONSTRAINT fk_missed_notification_subscription FOREIGN KEY (push_subscription_id) REFERENCES push_subscriptions(id) ON DELETE SET NULL,
  CONSTRAINT chk_missed_push_outcome CHECK (push_outcome IN ('PENDING','CLAIMED','RETRY','SENT','FAILED','UNCERTAIN','NO_SUBSCRIPTION','HISTORICAL'))
);

-- A deployed account can have old MISSED events. These remain available as
-- history without turning a newly registered device into a replay target.
INSERT IGNORE INTO missed_notifications
  (event_id,user_id,occurrence_id,title,body,local_date,local_time,created_at,push_outcome)
SELECT CONCAT('MISSED:',o.user_id,':',o.medication_id,':',o.schedule_version,':',
              DATE_FORMAT(o.local_date,'%Y-%m-%d'),':',TIME_FORMAT(o.local_time,'%H:%i')),
       o.user_id,o.id,'Medicine Missed',
       CONCAT('You missed ',LEFT(m.name,150),' — ',LEFT(m.dosage,100),
              ', scheduled for ',TIME_FORMAT(o.local_time,'%H:%i'),
              ' on ',DATE_FORMAT(o.local_date,'%Y-%m-%d'),'.'),
       o.local_date,o.local_time,COALESCE(o.missed_at,o.updated_at),'HISTORICAL'
FROM dose_occurrences o JOIN medications m ON m.id=o.medication_id
WHERE o.state='MISSED';
