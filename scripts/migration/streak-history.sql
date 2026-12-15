-- Additive, idempotent history store. Run only after the documented target,
-- backup, and schema preflight. Never infer TAKEN from a missing occurrence.
CREATE TABLE IF NOT EXISTS streak_dose_history (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  source_occurrence_id BIGINT NOT NULL,
  medication_id BIGINT NOT NULL,
  medication_name VARCHAR(255) NOT NULL,
  dosage VARCHAR(255) NULL,
  schedule_version BIGINT NOT NULL,
  local_date DATE NOT NULL,
  local_time TIME NOT NULL,
  time_zone VARCHAR(64) NOT NULL,
  final_state VARCHAR(16) NOT NULL,
  taken_at DATETIME(3) NULL,
  archived_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_streak_history_occurrence (source_occurrence_id),
  INDEX idx_streak_history_user_date (user_id,local_date),
  CONSTRAINT fk_streak_history_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT chk_streak_history_state CHECK (final_state IN ('TAKEN','MISSED','SKIPPED','PENDING'))
);

-- Legacy intake rows lacking a linked occurrence prove only the recorded
-- action, not that every dose for that day was scheduled and completed.
CREATE TABLE IF NOT EXISTS streak_legacy_evidence (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  source_log_id BIGINT NOT NULL,
  medication_id BIGINT NOT NULL,
  medication_name VARCHAR(255) NOT NULL,
  local_date DATE NOT NULL,
  local_time TIME NOT NULL,
  recorded_state VARCHAR(16) NOT NULL,
  time_zone VARCHAR(64) NOT NULL,
  archived_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_streak_legacy_log (source_log_id),
  INDEX idx_streak_legacy_user_date (user_id,local_date),
  CONSTRAINT fk_streak_legacy_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT chk_streak_legacy_state CHECK (recorded_state IN ('TAKEN','MISSED','SKIPPED','PENDING'))
);

SET @streak_index_sql = IF(
  (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema=DATABASE()
   AND table_name='dose_occurrences' AND index_name='idx_streak_occurrence_user_date')=0,
  'CREATE INDEX idx_streak_occurrence_user_date ON dose_occurrences(user_id,local_date)',
  'DO 0');
PREPARE streak_index_stmt FROM @streak_index_sql;
EXECUTE streak_index_stmt;
DEALLOCATE PREPARE streak_index_stmt;
