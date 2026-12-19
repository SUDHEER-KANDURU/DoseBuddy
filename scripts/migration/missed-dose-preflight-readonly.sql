-- SELECT only. Require the canonical notification schema and no partial rollout.
SELECT DATABASE() AS database_name, @@hostname AS server_hostname, @@port AS server_port, VERSION() AS mysql_version;
SELECT table_name,column_name,column_type,is_nullable FROM information_schema.columns
 WHERE table_schema=DATABASE() AND (
   (table_name='users' AND column_name='id') OR
   (table_name='medications' AND column_name IN ('id','name','dosage')) OR
   (table_name='dose_occurrences' AND column_name IN ('id','user_id','medication_id','schedule_version','local_date','local_time','state','missed_at','updated_at')) OR
   (table_name='push_subscriptions' AND column_name IN ('id','user_id','active','subscription_data')) OR
   (table_name='push_delivery_attempts' AND column_name IN ('event_id','subscription_id','outcome','dispatch_started_at')))
 ORDER BY table_name,ordinal_position;
SELECT table_name FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='missed_notifications';
SELECT COUNT(*) AS user_count FROM users;
SELECT COUNT(*) AS other_open_transactions FROM information_schema.innodb_trx WHERE trx_mysql_thread_id<>CONNECTION_ID();
SELECT COUNT(*) AS pending_metadata_locks FROM performance_schema.metadata_locks WHERE object_schema=DATABASE() AND lock_status='PENDING';
SELECT
 (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name IN ('users','medications','dose_occurrences','push_subscriptions','push_delivery_attempts')) AS prerequisite_tables,
 (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND (
   (table_name='users' AND column_name='id') OR
   (table_name='medications' AND column_name IN ('id','name','dosage')) OR
   (table_name='dose_occurrences' AND column_name IN ('id','user_id','medication_id','schedule_version','local_date','local_time','state','missed_at','updated_at')) OR
   (table_name='push_subscriptions' AND column_name IN ('id','user_id','active','subscription_data')) OR
   (table_name='push_delivery_attempts' AND column_name IN ('event_id','subscription_id','outcome','dispatch_started_at')))) AS required_columns,
 (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='missed_notifications') AS existing_missed_table,
 (SELECT COUNT(*) FROM information_schema.innodb_trx WHERE trx_mysql_thread_id<>CONNECTION_ID()) AS other_open_transactions,
 (SELECT COUNT(*) FROM performance_schema.metadata_locks WHERE object_schema=DATABASE() AND lock_status='PENDING') AS pending_metadata_locks;
