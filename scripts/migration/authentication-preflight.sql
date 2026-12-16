-- READ ONLY. Confirm the target from connection details before any migration approval.
SELECT DATABASE() AS database_name,@@hostname AS server_host,@@port AS server_port,@@version AS mysql_version;
SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('users','auth_external_identities','auth_otp_challenges','auth_otp_rate_limits') ORDER BY TABLE_NAME;
SELECT COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME IN ('id','email','password_hash','role','time_zone','email_verified_at','auth_version') ORDER BY COLUMN_NAME;
SELECT COUNT(*) AS user_count FROM users;
SELECT COUNT(*) AS other_open_transactions FROM information_schema.INNODB_TRX WHERE TRX_MYSQL_THREAD_ID<>CONNECTION_ID();
SELECT COUNT(*) AS pending_metadata_locks FROM performance_schema.metadata_locks WHERE OBJECT_SCHEMA=DATABASE() AND LOCK_STATUS='PENDING';
