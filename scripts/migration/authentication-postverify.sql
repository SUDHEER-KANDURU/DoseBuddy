-- READ ONLY structural verification. Never select OTP hashes or patient data.
SELECT DATABASE() AS database_name,@@hostname AS server_host,@@port AS server_port;
SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('auth_external_identities','auth_otp_challenges','auth_otp_rate_limits') ORDER BY TABLE_NAME;
SELECT TABLE_NAME,COLUMN_NAME,COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND ((TABLE_NAME='users' AND COLUMN_NAME IN ('email_verified_at','auth_version')) OR (TABLE_NAME='auth_otp_challenges' AND COLUMN_NAME IN ('otp_hash','expires_at','attempt_count','verified_at','ticket_hash','ticket_expires_at'))) ORDER BY TABLE_NAME,COLUMN_NAME;
SELECT TABLE_NAME,CONSTRAINT_NAME,CONSTRAINT_TYPE FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('auth_external_identities','auth_otp_challenges','auth_otp_rate_limits') ORDER BY TABLE_NAME,CONSTRAINT_NAME;
