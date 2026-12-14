-- Medicine stock and refill dock. Apply through the registered migration gate.
-- Existing medicines are deliberately not backfilled with invented stock or course details.
CREATE TABLE IF NOT EXISTS medicine_tracking (
  medication_id BIGINT NOT NULL PRIMARY KEY,
  user_id BIGINT NOT NULL,
  stock_enabled TINYINT(1) NOT NULL DEFAULT 0,
  quantity DECIMAL(12,3) NULL,
  unit VARCHAR(16) NULL,
  quantity_per_dose DECIMAL(12,3) NULL,
  quantity_by_time JSON NULL,
  low_threshold DECIMAL(12,3) NULL,
  course_start_date DATE NULL,
  course_end_date DATE NULL,
  duration_days SMALLINT NULL,
  refill_instructions VARCHAR(500) NULL,
  cycle INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY idx_medicine_tracking_user (user_id),
  CONSTRAINT fk_medicine_tracking_med FOREIGN KEY (medication_id) REFERENCES medications(id) ON DELETE CASCADE,
  CONSTRAINT fk_medicine_tracking_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT chk_medicine_tracking_qty CHECK (quantity IS NULL OR quantity >= 0),
  CONSTRAINT chk_medicine_tracking_dose CHECK (quantity_per_dose IS NULL OR quantity_per_dose > 0),
  CONSTRAINT chk_medicine_tracking_duration CHECK (duration_days IS NULL OR duration_days BETWEEN 1 AND 365),
  CONSTRAINT chk_medicine_tracking_unit CHECK (unit IS NULL OR unit IN ('TABLET','CAPSULE','ML','BOTTLE','SACHET','DROP'))
);

CREATE TABLE IF NOT EXISTS medicine_stock_transactions (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  medication_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  kind VARCHAR(12) NOT NULL,
  occurrence_id BIGINT NULL,
  idempotency_key VARCHAR(100) NOT NULL,
  delta DECIMAL(12,3) NOT NULL,
  resulting_quantity DECIMAL(12,3) NOT NULL,
  local_date DATE NULL,
  reason VARCHAR(500) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_medicine_stock_event (medication_id,idempotency_key),
  KEY idx_medicine_stock_user (user_id,medication_id,created_at),
  KEY idx_medicine_stock_occurrence (occurrence_id),
  CONSTRAINT fk_medicine_stock_med FOREIGN KEY (medication_id) REFERENCES medications(id) ON DELETE CASCADE,
  CONSTRAINT fk_medicine_stock_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_medicine_stock_occurrence FOREIGN KEY (occurrence_id) REFERENCES dose_occurrences(id) ON DELETE SET NULL,
  CONSTRAINT chk_medicine_stock_kind CHECK (kind IN ('INITIAL','DOSE','REFILL','ADJUST')),
  CONSTRAINT chk_medicine_stock_result CHECK (resulting_quantity >= 0)
);

CREATE TABLE IF NOT EXISTS medicine_refill_reminders (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  medication_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  cycle INT NOT NULL,
  target_date DATE NOT NULL,
  due_date DATE NOT NULL,
  reason VARCHAR(8) NOT NULL,
  dismissed_at DATETIME(3) NULL,
  superseded_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_medicine_refill_cycle (medication_id,cycle),
  KEY idx_medicine_refill_user_due (user_id,due_date),
  CONSTRAINT fk_medicine_refill_med FOREIGN KEY (medication_id) REFERENCES medications(id) ON DELETE CASCADE,
  CONSTRAINT fk_medicine_refill_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT chk_medicine_refill_reason CHECK (reason IN ('COURSE','STOCK'))
);
