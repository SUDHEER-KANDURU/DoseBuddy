-- Read-only diagnostics for the controlled missed-notification migration gate.
-- Do not display transaction SQL, connection hosts, credentials, or patient data.
SELECT DATABASE() AS database_name, @@port AS server_port, NOW(3) AS checked_at;
SELECT t.trx_state,
       TIMESTAMPDIFF(SECOND, t.trx_started, NOW()) AS age_seconds,
       t.trx_tables_locked,
       t.trx_rows_locked,
       t.trx_rows_modified,
       COALESCE(p.PROCESSLIST_COMMAND, 'UNKNOWN') AS connection_command
FROM information_schema.innodb_trx t
LEFT JOIN performance_schema.threads p ON p.PROCESSLIST_ID=t.trx_mysql_thread_id
WHERE t.trx_mysql_thread_id<>CONNECTION_ID()
ORDER BY t.trx_started;
SELECT object_name, lock_type, lock_duration, lock_status, COUNT(*) AS lock_count
FROM performance_schema.metadata_locks
WHERE object_schema=DATABASE()
  AND object_name IN ('users','medications','dose_occurrences',
                      'push_subscriptions','push_delivery_attempts','missed_notifications')
GROUP BY object_name, lock_type, lock_duration, lock_status
ORDER BY object_name, lock_status, lock_type;
SELECT COUNT(*) AS other_open_transactions
FROM information_schema.innodb_trx
WHERE trx_mysql_thread_id<>CONNECTION_ID();
