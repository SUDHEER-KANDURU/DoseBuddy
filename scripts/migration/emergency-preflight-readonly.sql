-- SELECT-only. Verify target, backup/restore evidence and prerequisites before approval.
SELECT DATABASE() AS database_name, @@hostname AS server_hostname, @@port AS server_port, VERSION() AS mysql_version;
SELECT table_name, column_name, column_type FROM information_schema.columns
 WHERE table_schema=DATABASE() AND ((table_name='users' AND column_name='id')
 OR (table_name='caregiver_relationships' AND column_name IN ('id','patient_id','caregiver_user_id','status'))
 OR (table_name='push_subscriptions' AND column_name IN ('id','user_id','active','subscription_data')))
 ORDER BY table_name,ordinal_position;
SELECT table_name FROM information_schema.tables WHERE table_schema=DATABASE()
 AND table_name IN ('emergency_sharing_settings','emergency_events','emergency_delivery_attempts') ORDER BY table_name;
SELECT COUNT(*) AS other_open_transactions FROM information_schema.innodb_trx WHERE trx_mysql_thread_id<>CONNECTION_ID();
SELECT COUNT(*) AS pending_metadata_locks FROM performance_schema.metadata_locks WHERE object_schema=DATABASE() AND lock_status='PENDING';
SELECT
 (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name IN ('users','caregiver_relationships','push_subscriptions')) AS prerequisite_tables,
 (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND ((table_name='users' AND column_name='id')
 OR (table_name='caregiver_relationships' AND column_name IN ('id','patient_id','caregiver_user_id','status'))
 OR (table_name='push_subscriptions' AND column_name IN ('id','user_id','active','subscription_data')))) AS required_columns,
 (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name IN ('emergency_sharing_settings','emergency_events','emergency_delivery_attempts')) AS existing_emergency_tables,
 (SELECT COUNT(*) FROM information_schema.innodb_trx WHERE trx_mysql_thread_id<>CONNECTION_ID()) AS other_open_transactions,
 (SELECT COUNT(*) FROM performance_schema.metadata_locks WHERE object_schema=DATABASE() AND lock_status='PENDING') AS pending_metadata_locks;
