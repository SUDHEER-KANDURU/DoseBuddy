-- SELECT only. Run on the separately verified intended target.
SELECT DATABASE() AS database_name,@@hostname AS server_host,@@port AS server_port,VERSION() AS mysql_version;
SELECT table_name FROM information_schema.tables
 WHERE table_schema=DATABASE() AND table_name IN ('users','medications','dose_occurrences','intake_logs','user_streaks','streak_dose_history','streak_legacy_evidence')
 ORDER BY table_name;
SELECT table_name,column_name,column_type FROM information_schema.columns
 WHERE table_schema=DATABASE() AND ((table_name='dose_occurrences' AND column_name IN
 ('id','user_id','medication_id','schedule_version','local_date','local_time','state','taken_at','updated_at'))
 OR (table_name='user_streaks' AND column_name IN ('user_id','longest_streak','unlocked_badges'))
 OR (table_name='intake_logs' AND column_name IN ('id','marker_user_id','medication_id','date','time','status','occurrence_id')))
 ORDER BY table_name,column_name;
SELECT COUNT(*) AS other_open_transactions FROM information_schema.innodb_trx
 WHERE trx_mysql_thread_id<>CONNECTION_ID();
SELECT COUNT(*) AS pending_metadata_locks FROM performance_schema.metadata_locks
 WHERE OBJECT_SCHEMA=DATABASE() AND LOCK_STATUS='PENDING';
