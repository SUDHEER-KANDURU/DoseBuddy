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

SELECT k.table_name, k.constraint_name, k.column_name, k.referenced_table_name,
       k.referenced_column_name, r.delete_rule
FROM information_schema.key_column_usage k
LEFT JOIN information_schema.referential_constraints r
  ON r.constraint_schema = k.constraint_schema AND r.constraint_name = k.constraint_name
WHERE k.table_schema = DATABASE()
  AND k.table_name IN ('caregiver_invitations','caregiver_relationships','caregiver_alert_attempts')
  AND k.referenced_table_name IS NOT NULL
ORDER BY k.table_name, k.constraint_name, k.ordinal_position;

SELECT
  (SELECT COUNT(*) FROM information_schema.tables
   WHERE table_schema = DATABASE()
     AND table_name IN ('caregiver_invitations','caregiver_relationships','caregiver_alert_attempts')) AS caregiver_tables,
  (SELECT COUNT(*) FROM information_schema.referential_constraints
   WHERE constraint_schema = DATABASE()
     AND table_name IN ('caregiver_invitations','caregiver_relationships','caregiver_alert_attempts')) AS foreign_keys,
  (SELECT COUNT(*) FROM information_schema.referential_constraints
   WHERE constraint_schema = DATABASE()
     AND table_name IN ('caregiver_invitations','caregiver_relationships','caregiver_alert_attempts')
     AND delete_rule = 'CASCADE') AS cascade_rules,
  (SELECT COUNT(*) FROM information_schema.referential_constraints
   WHERE constraint_schema = DATABASE()
     AND table_name IN ('caregiver_invitations','caregiver_relationships','caregiver_alert_attempts')
     AND delete_rule = 'SET NULL') AS set_null_rules;
