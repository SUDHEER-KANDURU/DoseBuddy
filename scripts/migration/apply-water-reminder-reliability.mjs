import { readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { createConnection } from 'mysql2/promise';

const host = 'gateway01.ap-northeast-1.prod.aws.tidbcloud.com';
const database = 'dosebuddy';
const user = '2bXkmDryt4wPNNP.root';
const ca = readFileSync(new URL('../../.secrets/tidb-setup/isrgrootx1.pem', import.meta.url));
const expectedCaFingerprint = '96BCEC06264976F37460779ACF28C5A7CFE8A3C0AAE11A8FFCEE05C0BDDF08C6';
const migration = readFileSync(new URL('./water-reminder-reliability.sql', import.meta.url), 'utf8')
  .replace(/^--.*$/gm, '').split(';').map(statement => statement.trim()).filter(Boolean);
const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
if (!password || /[\r\n]/.test(password)) throw new Error('A masked password is required.');
if (new X509Certificate(ca).fingerprint256.replaceAll(':', '').toUpperCase() !== expectedCaFingerprint)
  throw new Error('The TiDB CA fingerprint did not match.');
if (migration.length !== 2 || migration.some(statement => !/^ALTER TABLE water_reminder_dispatches/i.test(statement)))
  throw new Error('The reviewed migration must contain exactly two ALTER TABLE statements.');

const expectedColumns = new Set(['attempt_count', 'next_attempt_at', 'lease_expires_at', 'dispatch_started_at', 'provider_status']);
let db;
try {
  db = await createConnection({ host, port: 4000, database, user, password,
    ssl: { ca, rejectUnauthorized: true, verifyIdentity: true, minVersion: 'TLSv1.2' },
    connectTimeout: 10000, multipleStatements: false, timezone: 'Z', disableEval: true });
  const [[identity]] = await db.query('SELECT DATABASE() AS db, VERSION() AS version, CURRENT_USER() AS account');
  if (identity.db !== database || !String(identity.version).includes('TiDB')) throw new Error('Unexpected database identity.');
  if (db.connection.stream?.encrypted !== true || db.connection.stream?.authorized !== true) throw new Error('TLS verification failed.');
  const [[table]] = await db.query("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='water_reminder_dispatches' AND table_type='BASE TABLE'");
  if (Number(table.n) !== 1) throw new Error('water_reminder_dispatches is missing.');
  const [beforeColumns] = await db.query("SELECT column_name FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='water_reminder_dispatches' AND column_name IN ('attempt_count','next_attempt_at','lease_expires_at','dispatch_started_at','provider_status')");
  const [beforeIndex] = await db.query("SELECT seq_in_index,column_name,non_unique FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='water_reminder_dispatches' AND index_name='idx_water_dispatch_retry' ORDER BY seq_in_index");
  const [[beforeRows]] = await db.query('SELECT COUNT(*) AS n FROM water_reminder_dispatches');
  const columns = new Set(beforeColumns.map(row => row.column_name));
  const indexPresent = beforeIndex.length === 2 && beforeIndex[0].column_name === 'outcome' && beforeIndex[1].column_name === 'next_attempt_at';
  if (columns.size !== 0 && columns.size !== expectedColumns.size) throw new Error('A partial water reliability migration is present; stopping safely.');
  if (columns.size === expectedColumns.size && !indexPresent) throw new Error('Water reliability columns exist but the retry index is incomplete; stopping safely.');
  console.log(`TIDB_PRODUCTION_TARGET_PASS database=${identity.db} host=${host} port=4000 tls=verified water_rows=${beforeRows.n}`);
  if (columns.size === expectedColumns.size && indexPresent) {
    console.log('TIDB_PRODUCTION_MIGRATION_ALREADY_APPLIED columns=5 index=(outcome,next_attempt_at)');
  } else {
    for (const statement of migration) await db.query(statement);
    const [afterColumns] = await db.query("SELECT column_name FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='water_reminder_dispatches' AND column_name IN ('attempt_count','next_attempt_at','lease_expires_at','dispatch_started_at','provider_status')");
    const [afterIndex] = await db.query("SELECT seq_in_index,column_name,non_unique FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='water_reminder_dispatches' AND index_name='idx_water_dispatch_retry' ORDER BY seq_in_index");
    const [[afterRows]] = await db.query('SELECT COUNT(*) AS n FROM water_reminder_dispatches');
    if (new Set(afterColumns.map(row => row.column_name)).size !== 5 ||
        afterIndex.length !== 2 || afterIndex[0].column_name !== 'outcome' || afterIndex[1].column_name !== 'next_attempt_at' ||
        Number(afterRows.n) !== Number(beforeRows.n)) throw new Error('Post-migration verification failed.');
    console.log(`TIDB_PRODUCTION_MIGRATION_PASS columns=5 index=(outcome,next_attempt_at) rows_preserved=${afterRows.n}`);
  }
} finally {
  if (db) await db.end();
}
