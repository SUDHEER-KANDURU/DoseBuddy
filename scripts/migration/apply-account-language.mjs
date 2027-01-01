import { readFileSync } from 'node:fs';
import { createHash, X509Certificate } from 'node:crypto';
import { createConnection } from 'mysql2/promise';

const database = 'dosebuddy';
const host = 'gateway01.ap-northeast-1.prod.aws.tidbcloud.com';
const user = '2bXkmDryt4wPNNP.root';
const expectedCa = '96BCEC06264976F37460779ACF28C5A7CFE8A3C0AAE11A8FFCEE05C0BDDF08C6';
const expectedSql = '25A79155D109C8A153946BDF04C3689B073CB70B57F500F3DECDE9B3D0C454CF';
const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
const ca = readFileSync(new URL('../../.secrets/tidb-setup/isrgrootx1.pem', import.meta.url));
const source = readFileSync(new URL('./account-language.sql', import.meta.url));
const stop = reason => { throw new Error(`TIDB_ACCOUNT_LANGUAGE_MIGRATION_STOP reason=${reason}`); };

if (!password || /[\r\n]/.test(password)) stop('masked_password_required');
if (new X509Certificate(ca).fingerprint256.replaceAll(':', '').toUpperCase() !== expectedCa) stop('ca_mismatch');
if (createHash('sha256').update(source).digest('hex').toUpperCase() !== expectedSql) stop('sql_checksum_mismatch');
const statements = source.toString('utf8').replace(/^--.*$/gm, '').split(';').map(value => value.trim()).filter(Boolean);
if (statements.length !== 1 || statements[0] !== "ALTER TABLE users ADD COLUMN language_code VARCHAR(16) NOT NULL DEFAULT 'en'")
  stop('unexpected_sql');

let db;
try {
  db = await createConnection({ host, port: 4000, database, user, password,
    ssl: { ca, rejectUnauthorized: true, verifyIdentity: true, minVersion: 'TLSv1.2' },
    connectTimeout: 10000, multipleStatements: false, timezone: 'Z', disableEval: true });
  const [[identity]] = await db.query('SELECT DATABASE() AS db, VERSION() AS version');
  if (identity.db !== database || !String(identity.version).includes('TiDB') ||
      db.connection.stream?.encrypted !== true || db.connection.stream?.authorized !== true) stop('target_or_tls');
  const [[tableCount]] = await db.query(`SELECT COUNT(*) AS n FROM information_schema.tables
    WHERE table_schema=DATABASE() AND table_type='BASE TABLE'`);
  if (Number(tableCount.n) < 36) stop('unexpected_table_count');
  const column = async () => {
    const [rows] = await db.query(`SELECT column_type,is_nullable,column_default FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name='users' AND column_name='language_code'`);
    if (rows.length > 1) stop('duplicate_column_metadata');
    if (rows.length && (rows[0].column_type !== 'varchar(16)' || rows[0].is_nullable !== 'NO' || rows[0].column_default !== 'en'))
      stop('unexpected_column_definition');
    return rows.length === 1;
  };
  const [[before]] = await db.query('SELECT COUNT(*) AS n,COALESCE(MAX(id),0) AS max_id FROM users');
  const exists = await column();
  console.log(`TIDB_ACCOUNT_LANGUAGE_TARGET_PASS database=dosebuddy tables=${tableCount.n} accounts=${before.n} tls=verified`);
  if (!exists) await db.query(statements[0]);
  if (!await column()) stop('column_missing_after_migration');
  const [[after]] = await db.query('SELECT COUNT(*) AS n,COALESCE(MAX(id),0) AS max_id FROM users');
  if (Number(after.n) !== Number(before.n) || Number(after.max_id) !== Number(before.max_id)) stop('accounts_changed');
  if (!exists) {
    const [[legacy]] = await db.query('SELECT COUNT(*) AS n FROM users WHERE id<=? AND language_code<>?', [Number(before.max_id), 'en']);
    if (Number(legacy.n) !== 0) stop('legacy_preference_not_default');
  }
  console.log(`TIDB_ACCOUNT_LANGUAGE_MIGRATION_PASS column=language_code accounts_preserved=${after.n} mode=${exists ? 'already_applied' : 'applied'}`);
} catch (error) {
  console.error(String(error?.message || '').startsWith('TIDB_ACCOUNT_LANGUAGE_MIGRATION_STOP')
    ? error.message : 'TIDB_ACCOUNT_LANGUAGE_MIGRATION_STOP reason=database_error');
  process.exitCode = 1;
} finally {
  if (db) await db.end();
}
