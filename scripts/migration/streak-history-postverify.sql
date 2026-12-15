-- SELECT only. Review alongside the approved migration checksum and backup.
SELECT DATABASE() AS database_name,@@hostname AS server_host,@@port AS server_port;
SELECT table_name,index_name,column_name,seq_in_index FROM information_schema.statistics
 WHERE table_schema=DATABASE() AND ((table_name='streak_dose_history' AND index_name IN
 ('PRIMARY','uq_streak_history_occurrence','idx_streak_history_user_date'))
 OR (table_name='streak_legacy_evidence' AND index_name IN
 ('PRIMARY','uq_streak_legacy_log','idx_streak_legacy_user_date'))
 OR (table_name='dose_occurrences' AND index_name='idx_streak_occurrence_user_date'))
 ORDER BY table_name,index_name,seq_in_index;
SELECT tc.table_name,tc.constraint_name,tc.constraint_type,k.referenced_table_name,r.delete_rule
 FROM information_schema.table_constraints tc
 LEFT JOIN information_schema.key_column_usage k ON k.constraint_schema=tc.constraint_schema
  AND k.table_name=tc.table_name AND k.constraint_name=tc.constraint_name
 LEFT JOIN information_schema.referential_constraints r ON r.constraint_schema=tc.constraint_schema
  AND r.table_name=tc.table_name AND r.constraint_name=tc.constraint_name
 WHERE tc.constraint_schema=DATABASE() AND tc.table_name IN ('streak_dose_history','streak_legacy_evidence')
 ORDER BY tc.constraint_name;
