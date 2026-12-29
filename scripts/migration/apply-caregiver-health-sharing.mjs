import { readFileSync } from 'node:fs';
import { createHash, X509Certificate } from 'node:crypto';
import { createConnection } from 'mysql2/promise';

const database = 'dosebuddy';
const host = 'gateway01.ap-northeast-1.prod.aws.tidbcloud.com';
const user = '2bXkmDryt4wPNNP.root';
const expectedCa = '96BCEC06264976F37460779ACF28C5A7CFE8A3C0AAE11A8FFCEE05C0BDDF08C6';
const expectedSql = '2BAE58E4E699E48164EF1FBBED55EFA42242291AE9B7D29C386AFA96432EADCB';
const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
const ca = readFileSync(new URL('../../.secrets/tidb-setup/isrgrootx1.pem', import.meta.url));
const source = readFileSync(new URL('./caregiver-health-sharing.sql', import.meta.url));
const stop = reason => { throw new Error(`TIDB_CAREGIVER_MIGRATION_STOP reason=${reason}`); };
const definitions = [
  ['caregiver_invitations', 'can_view_symptoms'],
  ['caregiver_invitations', 'can_view_water_intake'],
  ['caregiver_relationships', 'can_view_symptoms'],
  ['caregiver_relationships', 'can_view_water_intake']
];
if (!password || /[\r\n]/.test(password)) stop('masked_password_required');
if (new X509Certificate(ca).fingerprint256.replaceAll(':', '').toUpperCase() !== expectedCa) stop('ca_mismatch');
if (createHash('sha256').update(source).digest('hex').toUpperCase() !== expectedSql) stop('sql_checksum_mismatch');
const statements = source.toString('utf8').replace(/^--.*$/gm, '').split(';').map(value => value.trim()).filter(Boolean);
if (statements.length !== 4 || statements.some((sql, index) => sql !==
    `ALTER TABLE ${definitions[index][0]} ADD COLUMN ${definitions[index][1]} TINYINT(1) NOT NULL DEFAULT 0`)) stop('unexpected_sql');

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
  if (Number(tableCount.n) !== 33) stop('unexpected_table_count');
  const [tables] = await db.query(`SELECT table_name FROM information_schema.tables
    WHERE table_schema=DATABASE() AND table_name IN ('caregiver_invitations','caregiver_relationships') AND table_type='BASE TABLE'`);
  if (tables.length !== 2) stop('caregiver_tables_missing');
  const counts = async () => {
    const [[invites]] = await db.query('SELECT COUNT(*) AS n,COALESCE(MAX(id),0) AS max_id FROM caregiver_invitations');
    const [[relationships]] = await db.query('SELECT COUNT(*) AS n,COALESCE(MAX(id),0) AS max_id FROM caregiver_relationships');
    return { invites, relationships };
  };
  const columns = async () => {
    const [rows] = await db.query(`SELECT table_name,column_name,column_type,is_nullable,column_default
      FROM information_schema.columns WHERE table_schema=DATABASE()
        AND table_name IN ('caregiver_invitations','caregiver_relationships')
        AND column_name IN ('can_view_symptoms','can_view_water_intake')`);
    if (rows.some(row => row.column_type !== 'tinyint(1)' || row.is_nullable !== 'NO' || Number(row.column_default) !== 0))
      stop('unexpected_column_definition');
    return new Set(rows.map(row => `${row.table_name}.${row.column_name}`));
  };
  const before = await counts();
  const existing = await columns();
  console.log(`TIDB_CAREGIVER_TARGET_PASS database=dosebuddy tables=33 invitations=${before.invites.n} relationships=${before.relationships.n} tls=verified`);
  for (let index = 0; index < statements.length; index++) {
    const key = definitions[index].join('.');
    if (!existing.has(key)) await db.query(statements[index]);
  }
  const afterColumns = await columns();
  const after = await counts();
  if (afterColumns.size !== 4 || Number(after.invites.n) < Number(before.invites.n) ||
      Number(after.relationships.n) < Number(before.relationships.n) ||
      Number(after.invites.max_id) < Number(before.invites.max_id) ||
      Number(after.relationships.max_id) < Number(before.relationships.max_id)) stop('postverify');
  for (const [table, column] of definitions) {
    if (!existing.has(`${table}.${column}`)) {
      const [[legacyGranted]] = await db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE id<=? AND ${column}<>0`,
        [Number(before[table === 'caregiver_invitations' ? 'invites' : 'relationships'].max_id)]);
      if (Number(legacyGranted.n) !== 0) stop('legacy_permission_not_off');
    }
  }
  console.log(`TIDB_CAREGIVER_MIGRATION_PASS columns=4 invitations_preserved=${before.invites.n} relationships_preserved=${before.relationships.n} mode=${existing.size === 4 ? 'already_applied' : 'applied'}`);
} catch (error) {
  console.error(String(error?.message || '').startsWith('TIDB_CAREGIVER_MIGRATION_STOP')
    ? error.message : 'TIDB_CAREGIVER_MIGRATION_STOP reason=database_error');
  process.exitCode = 1;
} finally {
  if (db) await db.end();
}
