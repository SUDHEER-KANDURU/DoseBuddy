-- SELECT only. Require one table, three foreign keys and the named dedup/retry indexes.
SELECT table_name FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='missed_notifications';
SELECT index_name,non_unique,seq_in_index,column_name FROM information_schema.statistics
 WHERE table_schema=DATABASE() AND table_name='missed_notifications' ORDER BY index_name,seq_in_index;
SELECT k.constraint_name,k.column_name,k.referenced_table_name,r.delete_rule
 FROM information_schema.key_column_usage k JOIN information_schema.referential_constraints r
 ON r.constraint_schema=k.constraint_schema AND r.constraint_name=k.constraint_name
 WHERE k.table_schema=DATABASE() AND k.table_name='missed_notifications' ORDER BY k.constraint_name;
SELECT constraint_name FROM information_schema.table_constraints
 WHERE constraint_schema=DATABASE() AND table_name='missed_notifications' AND constraint_type='CHECK';
SELECT
 (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='missed_notifications') AS missed_tables,
 (SELECT COUNT(*) FROM information_schema.referential_constraints WHERE constraint_schema=DATABASE() AND table_name='missed_notifications') AS foreign_keys,
 (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='missed_notifications' AND index_name IN ('uq_missed_event','idx_missed_user_time','idx_missed_retry')) AS named_index_columns,
 (SELECT COUNT(*) FROM missed_notifications WHERE push_outcome='PENDING' AND occurrence_id IN (SELECT id FROM dose_occurrences WHERE state<>'MISSED')) AS invalid_pending_rows;
