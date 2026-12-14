-- Read-only prerequisite check. Require 4 prerequisites, 0 or 3 stock tables,
-- no other open transactions, and no pending metadata locks before DDL.
SELECT DATABASE() AS database_name, @@hostname AS server_hostname, @@port AS server_port,
  (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name IN ('users','medications','medication_times','dose_occurrences')) AS prerequisite_tables,
  (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name IN ('medicine_tracking','medicine_stock_transactions','medicine_refill_reminders')) AS existing_stock_tables,
  (SELECT COUNT(*) FROM information_schema.innodb_trx WHERE trx_mysql_thread_id<>CONNECTION_ID()) AS other_open_transactions,
  (SELECT COUNT(*) FROM performance_schema.metadata_locks WHERE object_schema=DATABASE() AND lock_status='PENDING') AS pending_metadata_locks;
SELECT table_name,column_name,column_type FROM information_schema.columns WHERE table_schema=DATABASE()
  AND ((table_name='users' AND column_name='id') OR
       (table_name='medications' AND column_name IN ('id','user_id','start_date','end_date','active')) OR
       (table_name='dose_occurrences' AND column_name='id') OR
       (table_name='medication_times' AND column_name IN ('medication_id','time_of_day')))
  ORDER BY table_name,ordinal_position;
