-- READ ONLY. Confirm the target from connection details before any migration approval.
SELECT DATABASE() AS database_name,@@hostname AS server_host,@@port AS server_port,@@version AS mysql_version;
SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('users','auth_external_identities','auth_otp_challenges','auth_otp_rate_limits') ORDER BY TABLE_NAME;
-- Confirm the columns used by password login, Google account creation, and email signup.
-- email_verified_at and auth_version are expected to be absent before this migration.
SELECT COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME IN ('id','name','email','password_hash','role','patient_email','phone','dob','gender','emergency_contact','accepted_terms','time_zone','accepted_terms_timestamp','created_at','updated_at','email_verified_at','auth_version') ORDER BY COLUMN_NAME;
SELECT INDEX_NAME,COLUMN_NAME,NON_UNIQUE FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME IN ('id','email') ORDER BY INDEX_NAME,SEQ_IN_INDEX;
SELECT COUNT(*) AS user_count FROM users;
SELECT COUNT(*) AS other_open_transactions FROM information_schema.INNODB_TRX WHERE TRX_MYSQL_THREAD_ID<>CONNECTION_ID();
SELECT COUNT(*) AS pending_metadata_locks FROM performance_schema.metadata_locks WHERE OBJECT_SCHEMA=DATABASE() AND LOCK_STATUS='PENDING';
