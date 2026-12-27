import { readFileSync } from 'node:fs';
import { createHash, X509Certificate } from 'node:crypto';
import { createConnection } from 'mysql2/promise';

const host = 'gateway01.ap-northeast-1.prod.aws.tidbcloud.com';
const database = 'dosebuddy';
const user = '2bXkmDryt4wPNNP.root';
const expectedCa = '96BCEC06264976F37460779ACF28C5A7CFE8A3C0AAE11A8FFCEE05C0BDDF08C6';
const expectedSql = 'E8D7EFC886E115E473A9E74F794F5C5FFC82A427C309D9AEDDC0E9E9BA5F8A9A';
const ca = readFileSync(new URL('../../.secrets/tidb-setup/isrgrootx1.pem', import.meta.url));
const source = readFileSync(new URL('./in-app-notification-reliability.sql', import.meta.url));
const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
const stop = reason => { throw new Error(`TIDB_NOTIFICATION_MIGRATION_STOP reason=${reason}`); };

if (!password || /[\r\n]/.test(password)) stop('masked_password_required');
if (new X509Certificate(ca).fingerprint256.replaceAll(':', '').toUpperCase() !== expectedCa) stop('ca_mismatch');
if (createHash('sha256').update(source).digest('hex').toUpperCase() !== expectedSql) stop('sql_checksum_mismatch');
const migration = source.toString('utf8').replace(/^--.*$/gm, '').split(';').map(value => value.trim()).filter(Boolean);
if (migration.length !== 2 || !/^ALTER TABLE missed_notifications ADD COLUMN dismissed_at/i.test(migration[0]) ||
    !/^CREATE TABLE in_app_notifications/i.test(migration[1])) stop('unexpected_sql');

let db;
try {
  db = await createConnection({ host, port: 4000, database, user, password,
    ssl: { ca, rejectUnauthorized: true, verifyIdentity: true, minVersion: 'TLSv1.2' },
    connectTimeout: 10000, multipleStatements: false, timezone: 'Z', disableEval: true });
  const [[identity]] = await db.query('SELECT DATABASE() AS db, VERSION() AS version');
  if (identity.db !== database || !String(identity.version).includes('TiDB') ||
      db.connection.stream?.encrypted !== true || db.connection.stream?.authorized !== true) stop('target_or_tls');
  const [[before]] = await db.query(`SELECT
    (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE() AND table_type='BASE TABLE') AS tables,
    (SELECT COUNT(*) FROM missed_notifications) AS missed_rows,
    (SELECT COALESCE(MAX(id),0) FROM missed_notifications) AS last_missed_id,
    (SELECT COUNT(*) FROM missed_notifications WHERE read_at IS NOT NULL) AS read_rows`);
  const [column] = await db.query(`SELECT data_type,datetime_precision,is_nullable FROM information_schema.columns
    WHERE table_schema=DATABASE() AND table_name='missed_notifications' AND column_name='dismissed_at'`);
  const [[newTable]] = await db.query(`SELECT COUNT(*) AS n FROM information_schema.tables
    WHERE table_schema=DATABASE() AND table_name='in_app_notifications' AND table_type='BASE TABLE'`);
  if (column.length !== Number(newTable.n)) stop('partial_schema');
  if (column.length === 0 && Number(before.tables) !== 32) stop('unexpected_table_count');
  if (column.length === 1 && Number(before.tables) !== 33) stop('unexpected_table_count');
  const [[existingEvents]] = column.length === 1
    ? await db.query('SELECT COUNT(*) AS n FROM in_app_notifications') : [[{ n: 0 }]];
  console.log(`TIDB_NOTIFICATION_TARGET_PASS database=dosebuddy tables=${before.tables} missed_rows=${before.missed_rows} read_rows=${before.read_rows} tls=verified`);
  if (column.length === 0) {
    for (const statement of migration) await db.query(statement);
  }
  const [[after]] = await db.query(`SELECT
    (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE() AND table_type='BASE TABLE') AS tables,
    (SELECT COUNT(*) FROM missed_notifications WHERE id<=?) AS existing_missed_rows,
    (SELECT COUNT(*) FROM missed_notifications WHERE read_at IS NOT NULL) AS read_rows,
    (SELECT COUNT(*) FROM in_app_notifications) AS in_app_rows`, [before.last_missed_id]);
  const [afterColumn] = await db.query(`SELECT data_type,datetime_precision,is_nullable FROM information_schema.columns
    WHERE table_schema=DATABASE() AND table_name='missed_notifications' AND column_name='dismissed_at'`);
  const [unique] = await db.query(`SELECT seq_in_index,column_name,non_unique FROM information_schema.statistics
    WHERE table_schema=DATABASE() AND table_name='in_app_notifications' AND index_name='uq_in_app_user_event' ORDER BY seq_in_index`);
  const [foreignKey] = await db.query(`SELECT referenced_table_name FROM information_schema.key_column_usage
    WHERE table_schema=DATABASE() AND table_name='in_app_notifications' AND column_name='user_id' AND referenced_table_name='users'`);
  if (Number(after.tables) !== 33 || Number(after.existing_missed_rows) !== Number(before.missed_rows) ||
      Number(after.read_rows) < Number(before.read_rows) || Number(after.in_app_rows) < Number(existingEvents.n) ||
      afterColumn.length !== 1 || afterColumn[0].data_type !== 'datetime' ||
      Number(afterColumn[0].datetime_precision) !== 3 || afterColumn[0].is_nullable !== 'YES' ||
      unique.length !== 2 || unique[0].column_name !== 'user_id' || unique[1].column_name !== 'event_key' ||
      unique.some(row => Number(row.non_unique) !== 0) || foreignKey.length !== 1) stop('postverify');
  console.log(`TIDB_NOTIFICATION_MIGRATION_PASS tables=33 missed_rows_preserved=${after.existing_missed_rows} read_rows_preserved=${before.read_rows} unique_event=pass foreign_key=pass mode=${column.length ? 'already_applied' : 'applied'}`);
} catch (error) {
  if (String(error?.message || '').startsWith('TIDB_NOTIFICATION_MIGRATION_STOP')) console.error(error.message);
  else console.error('TIDB_NOTIFICATION_MIGRATION_STOP reason=database_error');
  process.exitCode = 1;
} finally {
  if (db) await db.end();
}
