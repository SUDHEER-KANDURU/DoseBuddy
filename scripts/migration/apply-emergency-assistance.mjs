import { readFileSync } from 'node:fs';
import { createHash, X509Certificate } from 'node:crypto';
import { createConnection } from 'mysql2/promise';

const database = 'dosebuddy';
const host = 'gateway01.ap-northeast-1.prod.aws.tidbcloud.com';
const user = '2bXkmDryt4wPNNP.root';
const expectedCa = '96BCEC06264976F37460779ACF28C5A7CFE8A3C0AAE11A8FFCEE05C0BDDF08C6';
const expectedSql = '69FABB01AA654CEF165643366BAE15F559B56A401FDB00D082387075968DCBCA';
const stop = reason => { throw new Error(`TIDB_EMERGENCY_MIGRATION_STOP reason=${reason}`); };
let db;
let stage = 'preflight';
try {
  const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  if (!password || /[\r\n]/.test(password)) stop('masked_password_required');
  const ca = readFileSync(new URL('../../.secrets/tidb-setup/isrgrootx1.pem', import.meta.url));
  if (new X509Certificate(ca).fingerprint256.replaceAll(':', '').toUpperCase() !== expectedCa) stop('ca_mismatch');
  const source = readFileSync(new URL('../../database-migrations-emergency-assistance.sql', import.meta.url));
  if (createHash('sha256').update(source).digest('hex').toUpperCase() !== expectedSql) stop('sql_checksum_mismatch');
  const statements = source.toString('utf8').replace(/^--.*$/gm, '').split(';').map(value => value.trim()).filter(Boolean);
  if (statements.length !== 17 || statements.slice(0, 13).some(value => !/^ALTER TABLE emergency_events\b/i.test(value)) ||
      !/^UPDATE emergency_events SET status='EXPIRED',sharing_expires_at=created_at WHERE sharing_expires_at IS NULL$/i.test(statements[13]) ||
      statements.slice(14).some(value => !/^CREATE TABLE IF NOT EXISTS emergency_/i.test(value))) stop('unexpected_sql');
  db = await createConnection({ host, port: 4000, database, user, password,
    ssl: { ca, rejectUnauthorized: true, verifyIdentity: true, minVersion: 'TLSv1.2' },
    connectTimeout: 10000, multipleStatements: false, timezone: 'Z', disableEval: true });
  const [[identity]] = await db.query('SELECT DATABASE() AS db, VERSION() AS version');
  if (identity.db !== database || !String(identity.version).includes('TiDB') ||
      db.connection.stream?.encrypted !== true || db.connection.stream?.authorized !== true) stop('target_or_tls');
  const [[tableCount]] = await db.query(`SELECT COUNT(*) AS n FROM information_schema.tables
    WHERE table_schema=DATABASE() AND table_type='BASE TABLE'`);
  const beforeTables = Number(tableCount.n);
  if (![33, 36].includes(beforeTables)) stop('unexpected_table_count');
  const inspect = async () => {
    const [columns] = await db.query(`SELECT column_name,is_nullable FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name='emergency_events' AND column_name IN
      ('trigger_source','status','share_location','latitude','longitude','location_note','location_updated_at','sharing_expires_at','resolved_at')`);
    const [tables] = await db.query(`SELECT table_name FROM information_schema.tables WHERE table_schema=DATABASE()
      AND table_name IN ('emergency_email_attempts','emergency_caregiver_responses','emergency_medical_profiles') AND table_type='BASE TABLE'`);
    const [[fk]] = await db.query(`SELECT delete_rule FROM information_schema.referential_constraints
      WHERE constraint_schema=DATABASE() AND table_name='emergency_events' AND constraint_name='fk_emergency_event_relationship'`);
    const [[relationshipColumn]] = await db.query(`SELECT is_nullable FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name='emergency_events' AND column_name='relationship_id'`);
    return { columns, tables, fk: fk?.delete_rule, relationshipNullable: relationshipColumn?.is_nullable };
  };
  const counts = async () => {
    const [[events]] = await db.query('SELECT COUNT(*) AS n FROM emergency_events');
    const [[attempts]] = await db.query('SELECT COUNT(*) AS n FROM emergency_delivery_attempts');
    const [[settings]] = await db.query('SELECT COUNT(*) AS n FROM emergency_sharing_settings');
    return [Number(events.n), Number(attempts.n), Number(settings.n)];
  };
  const before = await inspect();
  if (beforeTables === 33 && (before.columns.length || before.tables.length || before.fk !== 'CASCADE' || before.relationshipNullable !== 'NO')) stop('unexpected_legacy_shape');
  if (beforeTables === 36 && (before.columns.length !== 9 || before.tables.length !== 3 || before.fk !== 'SET NULL' || before.relationshipNullable !== 'YES')) stop('unexpected_applied_shape');
  const previousCounts = await counts();
  console.log(`TIDB_EMERGENCY_TARGET_PASS database=dosebuddy tables=${beforeTables} events=${previousCounts[0]} tls=verified`);
  if (beforeTables === 33) {
    stage = 'apply';
    for (const statement of statements) await db.query(statement);
  }
  stage = 'verify';
  const after = await inspect();
  const [[finalTables]] = await db.query(`SELECT COUNT(*) AS n FROM information_schema.tables
    WHERE table_schema=DATABASE() AND table_type='BASE TABLE'`);
  const currentCounts = await counts();
  if (Number(finalTables.n) !== 36 || after.columns.length !== 9 || after.tables.length !== 3 ||
      after.fk !== 'SET NULL' || after.relationshipNullable !== 'YES' ||
      currentCounts.some((count, index) => count < previousCounts[index])) stop('postverify');
  console.log(`TIDB_EMERGENCY_MIGRATION_PASS tables=36 columns=9 events_preserved=${previousCounts[0]} mode=${beforeTables === 36 ? 'already_applied' : 'applied'}`);
} catch (error) {
  console.error(String(error?.message || '').startsWith('TIDB_EMERGENCY_MIGRATION_STOP')
    ? error.message : `TIDB_EMERGENCY_MIGRATION_STOP reason=${stage === 'apply' ? 'apply_failed' : 'database_error'}`);
  process.exitCode = 1;
} finally {
  if (db) await db.end().catch(() => {});
}
