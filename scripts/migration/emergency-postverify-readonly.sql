-- SELECT-only. Expect three tables, five foreign keys, and no enabled user by default.
SELECT table_name FROM information_schema.tables WHERE table_schema=DATABASE()
 AND table_name IN ('emergency_sharing_settings','emergency_events','emergency_delivery_attempts') ORDER BY table_name;
SELECT table_name,index_name,column_name,seq_in_index FROM information_schema.statistics
 WHERE table_schema=DATABASE() AND table_name IN ('emergency_sharing_settings','emergency_events','emergency_delivery_attempts') ORDER BY table_name,index_name,seq_in_index;
SELECT k.table_name,k.constraint_name,k.column_name,k.referenced_table_name,r.delete_rule
 FROM information_schema.key_column_usage k JOIN information_schema.referential_constraints r
 ON r.constraint_schema=k.constraint_schema AND r.constraint_name=k.constraint_name
 WHERE k.table_schema=DATABASE() AND k.table_name IN ('emergency_sharing_settings','emergency_events','emergency_delivery_attempts')
 ORDER BY k.table_name,k.constraint_name;
SELECT COUNT(*) AS enabled_users FROM emergency_sharing_settings WHERE auto_alerts_enabled=1;
SELECT
 (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name IN ('emergency_sharing_settings','emergency_events','emergency_delivery_attempts')) AS emergency_tables,
 (SELECT COUNT(*) FROM information_schema.referential_constraints WHERE constraint_schema=DATABASE() AND table_name IN ('emergency_sharing_settings','emergency_events','emergency_delivery_attempts')) AS foreign_keys,
 (SELECT COUNT(*) FROM information_schema.referential_constraints WHERE constraint_schema=DATABASE() AND table_name IN ('emergency_sharing_settings','emergency_events','emergency_delivery_attempts') AND delete_rule='SET NULL') AS set_null_rules,
 (SELECT COUNT(*) FROM information_schema.referential_constraints WHERE constraint_schema=DATABASE() AND table_name IN ('emergency_sharing_settings','emergency_events','emergency_delivery_attempts') AND delete_rule='CASCADE') AS cascade_rules;
