-- SELECT-only preflight for database-migrations-caregiver.sql.
-- All result sets must be reviewed; this file intentionally performs no writes.
SELECT DATABASE() AS database_name, @@hostname AS server_hostname, @@port AS server_port, VERSION() AS mysql_version;

SELECT required.table_name,
       COUNT(t.table_name) AS present
FROM (
  SELECT 'users' AS table_name UNION ALL
  SELECT 'dose_occurrences' UNION ALL
  SELECT 'push_subscriptions'
) AS required
LEFT JOIN information_schema.tables t
  ON t.table_schema = DATABASE() AND t.table_name = required.table_name
GROUP BY required.table_name
ORDER BY required.table_name;

SELECT table_name, column_name, column_type, is_nullable
FROM information_schema.columns
WHERE table_schema = DATABASE()
  AND ((table_name = 'users' AND column_name = 'id')
    OR (table_name = 'dose_occurrences' AND column_name IN ('id','user_id'))
    OR (table_name = 'push_subscriptions' AND column_name IN ('id','user_id')))
ORDER BY table_name, ordinal_position;

SELECT table_name, COUNT(*) AS present
FROM information_schema.tables
WHERE table_schema = DATABASE()
  AND table_name IN ('caregiver_invitations','caregiver_relationships','caregiver_alert_attempts')
GROUP BY table_name
ORDER BY table_name;

SELECT COUNT(*) AS open_transactions
FROM information_schema.innodb_trx;

SELECT COUNT(*) AS metadata_locks
FROM performance_schema.metadata_locks
WHERE OBJECT_SCHEMA = DATABASE() AND LOCK_STATUS = 'PENDING';

-- Aggregate gate diagnostics make a failed preflight condition unambiguous.
SELECT
  (SELECT COUNT(*) FROM information_schema.tables
   WHERE table_schema = DATABASE()
     AND table_name IN ('users','dose_occurrences','push_subscriptions')) AS prerequisite_tables,
  (SELECT COUNT(*) FROM information_schema.columns
   WHERE table_schema = DATABASE()
     AND ((table_name = 'users' AND column_name = 'id')
       OR (table_name = 'dose_occurrences' AND column_name IN ('id','user_id'))
       OR (table_name = 'push_subscriptions' AND column_name IN ('id','user_id')))) AS required_columns,
  (SELECT COUNT(*) FROM information_schema.tables
   WHERE table_schema = DATABASE()
     AND table_name IN ('caregiver_invitations','caregiver_relationships','caregiver_alert_attempts')) AS existing_caregiver_tables,
  (SELECT COUNT(*) FROM information_schema.innodb_trx WHERE trx_mysql_thread_id <> CONNECTION_ID()) AS open_transactions,
  (SELECT COUNT(*) FROM performance_schema.metadata_locks
   WHERE object_schema = DATABASE() AND lock_status = 'PENDING') AS pending_metadata_locks;
