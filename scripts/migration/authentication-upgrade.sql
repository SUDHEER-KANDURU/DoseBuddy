-- Apply only after a verified target, backup, and separate production approval.
-- Existing users retain email_verified_at=NULL, which means legacy/unverified,
-- not verified. Existing password login remains available.
SET @auth_email_column = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME='email_verified_at');
SET @auth_sql = IF(@auth_email_column=0,'ALTER TABLE users ADD COLUMN email_verified_at DATETIME(3) NULL','SELECT 1');
PREPARE auth_stmt FROM @auth_sql;
EXECUTE auth_stmt;
DEALLOCATE PREPARE auth_stmt;
SET @auth_version_column = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME='auth_version');
SET @auth_sql = IF(@auth_version_column=0,'ALTER TABLE users ADD COLUMN auth_version INT NOT NULL DEFAULT 0','SELECT 1');
PREPARE auth_stmt FROM @auth_sql;
EXECUTE auth_stmt;
DEALLOCATE PREPARE auth_stmt;

CREATE TABLE IF NOT EXISTS auth_external_identities (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  provider VARCHAR(32) NOT NULL,
  provider_subject VARCHAR(255) NOT NULL,
  provider_email VARCHAR(254) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_auth_identity_subject(provider,provider_subject),
  UNIQUE KEY uq_auth_identity_user_provider(user_id,provider),
  CONSTRAINT fk_auth_identity_user FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS auth_otp_challenges (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  email VARCHAR(254) NOT NULL,
  purpose VARCHAR(16) NOT NULL,
  otp_hash CHAR(64) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at DATETIME(3) NOT NULL,
  last_sent_at DATETIME(3) NOT NULL,
  attempt_count TINYINT UNSIGNED NOT NULL DEFAULT 0,
  verified_at DATETIME(3) NULL,
  ticket_hash CHAR(64) NULL,
  ticket_expires_at DATETIME(3) NULL,
  UNIQUE KEY uq_auth_otp_email_purpose(email,purpose),
  CONSTRAINT chk_auth_otp_purpose CHECK(purpose IN ('REGISTER','RESET','VERIFY'))
);

CREATE TABLE IF NOT EXISTS auth_otp_rate_limits (
  scope VARCHAR(16) NOT NULL,
  identifier_hash CHAR(64) NOT NULL,
  window_start DATETIME NOT NULL,
  request_count INT NOT NULL DEFAULT 0,
  PRIMARY KEY(scope,identifier_hash,window_start)
);
