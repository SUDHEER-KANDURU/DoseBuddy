import { readFileSync } from 'node:fs';
import { createHash, X509Certificate } from 'node:crypto';
import { createConnection } from 'mysql2/promise';

const database = 'dosebuddy';
const host = 'gateway01.ap-northeast-1.prod.aws.tidbcloud.com';
const user = '2bXkmDryt4wPNNP.root';
const expectedCa = '96BCEC06264976F37460779ACF28C5A7CFE8A3C0AAE11A8FFCEE05C0BDDF08C6';
const expectedSql = 'FDEFB3EC4C7BAEBC336091A2EC685E34E3886D227222FE2811E296FB7BC00C8F';
const sql = 'ALTER TABLE water_intake_preferences ADD COLUMN snoozed_until DATETIME(3) NULL';
const stop = reason => { throw new Error(`TIDB_WATER_SIMPLE_MIGRATION_STOP reason=${reason}`); };
let db;
try {
  const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  if (!password || /[\r\n]/.test(password)) stop('masked_password_required');
  const ca = readFileSync(new URL('../../.secrets/tidb-setup/isrgrootx1.pem', import.meta.url));
  if (new X509Certificate(ca).fingerprint256.replaceAll(':', '').toUpperCase() !== expectedCa) stop('ca_mismatch');
  const source = readFileSync(new URL('./water-simple-reminders.sql', import.meta.url));
  if (createHash('sha256').update(source).digest('hex').toUpperCase() !== expectedSql ||
      source.toString('utf8').replace(/^--.*$/gm, '').trim() !== `${sql};`) stop('unexpected_sql');
  db = await createConnection({ host, port: 4000, database, user, password,
    ssl: { ca, rejectUnauthorized: true, verifyIdentity: true, minVersion: 'TLSv1.2' },
    connectTimeout: 10000, multipleStatements: false, timezone: 'Z', disableEval: true });
  const [[identity]] = await db.query('SELECT DATABASE() AS db, VERSION() AS version');
  if (identity.db !== database || !String(identity.version).includes('TiDB') ||
      db.connection.stream?.encrypted !== true || db.connection.stream?.authorized !== true) stop('target_or_tls');
  const [[tableCount]] = await db.query(`SELECT COUNT(*) AS n FROM information_schema.tables
    WHERE table_schema=DATABASE() AND table_type='BASE TABLE'`);
  if (Number(tableCount.n) !== 33) stop('unexpected_table_count');
  const [[table]] = await db.query(`SELECT COUNT(*) AS n FROM information_schema.tables
    WHERE table_schema=DATABASE() AND table_name='water_intake_preferences' AND table_type='BASE TABLE'`);
  if (Number(table.n) !== 1) stop('water_preferences_missing');
  const inspect = async () => {
    const [columns] = await db.query(`SELECT data_type,datetime_precision,is_nullable
      FROM information_schema.columns WHERE table_schema=DATABASE()
        AND table_name='water_intake_preferences' AND column_name='snoozed_until'`);
    if (columns.length > 1 || columns.some(column => column.data_type !== 'datetime' ||
        Number(column.datetime_precision) !== 3 || column.is_nullable !== 'YES')) stop('column_definition_mismatch');
    const [[rows]] = await db.query(`SELECT COUNT(*) AS n,COALESCE(MAX(user_id),0) AS max_id
      FROM water_intake_preferences`);
    return { columns, rows };
  };
  const before = await inspect();
  console.log(`TIDB_WATER_SIMPLE_TARGET_PASS database=dosebuddy tables=33 preference_rows=${before.rows.n} tls=verified`);
  if (before.columns.length === 0) await db.query(sql);
  const after = await inspect();
  if (after.columns.length !== 1 || Number(after.rows.n) !== Number(before.rows.n) ||
      Number(after.rows.max_id) !== Number(before.rows.max_id)) stop('postverify');
  console.log(`TIDB_WATER_SIMPLE_MIGRATION_PASS column=snoozed_until preference_rows_preserved=${after.rows.n} mode=${before.columns.length ? 'already_applied' : 'applied'}`);
} catch (error) {
  console.error(String(error?.message || '').startsWith('TIDB_WATER_SIMPLE_MIGRATION_STOP')
    ? error.message : 'TIDB_WATER_SIMPLE_MIGRATION_STOP reason=database_error');
  process.exitCode = 1;
} finally {
  if (db) await db.end();
}
