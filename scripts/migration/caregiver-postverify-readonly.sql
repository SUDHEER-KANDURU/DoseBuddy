-- SELECT-only post-verification for database-migrations-caregiver.sql.
SELECT table_name
FROM information_schema.tables
WHERE table_schema = DATABASE()
  AND table_name IN ('caregiver_invitations','caregiver_relationships','caregiver_alert_attempts')
ORDER BY table_name;

SELECT table_name, index_name, non_unique, seq_in_index, column_name
FROM information_schema.statistics
WHERE table_schema = DATABASE()
  AND table_name IN ('caregiver_invitations','caregiver_relationships','caregiver_alert_attempts')
ORDER BY table_name, index_name, seq_in_index;

SELECT table_name, constraint_name, column_name, referenced_table_name,
       referenced_column_name, delete_rule
FROM information_schema.key_column_usage k
LEFT JOIN information_schema.referential_constraints r
  ON r.constraint_schema = k.constraint_schema AND r.constraint_name = k.constraint_name
WHERE k.table_schema = DATABASE()
  AND k.table_name IN ('caregiver_invitations','caregiver_relationships','caregiver_alert_attempts')
  AND k.referenced_table_name IS NOT NULL
ORDER BY k.table_name, k.constraint_name, k.ordinal_position;
