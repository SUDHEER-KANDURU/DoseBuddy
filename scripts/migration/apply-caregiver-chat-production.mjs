import { readFileSync } from 'node:fs';
import { createHash, X509Certificate } from 'node:crypto';
import { createConnection } from 'mysql2/promise';

const host = 'gateway01.ap-northeast-1.prod.aws.tidbcloud.com';
const database = 'dosebuddy';
const user = '2bXkmDryt4wPNNP.root';
const expectedCa = '96BCEC06264976F37460779ACF28C5A7CFE8A3C0AAE11A8FFCEE05C0BDDF08C6';
const expectedSql = '9612D9E8B09644CC57E07E97A1AFEE1C814856F264618A44B5454D6084870C93';
const backup = Date.parse(process.env.DOSEBUDDY_VERIFIED_BACKUP_TIME || '');
const age = Date.now() - backup;
const stop = reason => { throw new Error(`TIDB_CHAT_MIGRATION_STOP reason=${reason}`); };
if (!Number.isFinite(backup) || age < 0 || age > 24 * 60 * 60 * 1000) stop('recent_backup_required');
const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
if (!password || /[\r\n]/.test(password)) stop('masked_password_required');
const ca = readFileSync(new URL('../../.secrets/tidb-setup/isrgrootx1.pem', import.meta.url));
if (new X509Certificate(ca).fingerprint256.replaceAll(':', '').toUpperCase() !== expectedCa) stop('ca_mismatch');
const source = readFileSync(new URL('./caregiver-chat.sql', import.meta.url));
if (createHash('sha256').update(source).digest('hex').toUpperCase() !== expectedSql) stop('sql_checksum_mismatch');
const sql = source.toString('utf8').replace(/^--.*$/gm, '').trim();
if (!/^CREATE TABLE IF NOT EXISTS caregiver_chat_messages\s*\(/i.test(sql) ||
    (sql.match(/;/g) || []).length !== 1 || !sql.endsWith(';')) stop('unexpected_sql');

let db;
let stage = 'preflight';
try {
  db = await createConnection({ host, port: 4000, database, user, password,
    ssl: { ca, rejectUnauthorized: true, verifyIdentity: true, minVersion: 'TLSv1.2' },
    connectTimeout: 10000, multipleStatements: false, timezone: 'Z', disableEval: true });
  const [[identity]] = await db.query('SELECT DATABASE() AS db, VERSION() AS version');
  if (identity.db !== database || !String(identity.version).includes('TiDB') ||
      db.connection.stream?.encrypted !== true || db.connection.stream?.authorized !== true) stop('target_or_tls');
  const [[inventory]] = await db.query(`SELECT COUNT(*) AS n FROM information_schema.tables
    WHERE table_schema=DATABASE() AND table_type='BASE TABLE'`);
  const [parents] = await db.query(`SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema=DATABASE() AND table_name IN ('users','caregiver_relationships') AND table_type='BASE TABLE'`);
  if (![36, 37].includes(Number(inventory.n)) || parents.length !== 2) stop('unexpected_table_inventory');
  const [parentIds] = await db.query(`SELECT table_name AS tableName, column_type AS columnType FROM information_schema.columns
    WHERE table_schema=DATABASE() AND column_name='id' AND table_name IN ('users','caregiver_relationships')`);
  const parentTypes = new Map(parentIds.map(row => [row.tableName, row.columnType]));
  if (parentTypes.get('users') !== 'bigint' || parentTypes.get('caregiver_relationships') !== 'bigint unsigned')
    stop('unexpected_parent_ids');
  const [existing] = await db.query(`SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema=DATABASE() AND table_name='caregiver_chat_messages' AND table_type='BASE TABLE'`);
  if (Number(inventory.n) !== (existing.length ? 37 : 36)) stop('unexpected_chat_inventory');
  console.log(`TIDB_CHAT_PREFLIGHT_PASS target=${database} tables=${inventory.n} chat_present=${existing.length} tls=verified backup_age_hours=${(age / 3600000).toFixed(1)}`);

  stage = 'apply';
  if (!existing.length) await db.query(sql);

  stage = 'verify';
  const [columns] = await db.query(`SELECT column_name AS name, column_type AS type, is_nullable AS nullable
    FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='caregiver_chat_messages'`);
  const definition = new Map(columns.map(row => [row.name, row]));
  const expected = new Map([
    ['id', ['bigint', 'NO']], ['relationship_id', ['bigint unsigned', 'NO']],
    ['sender_user_id', ['bigint', 'NO']], ['client_message_id', ['char(36)', 'NO']],
    ['body', ['varchar(2000)', 'NO']], ['created_at', ['datetime(3)', 'NO']],
    ['read_at', ['datetime(3)', 'YES']]
  ]);
  if (definition.size !== expected.size || [...expected].some(([name, [type, nullable]]) =>
      definition.get(name)?.type !== type || definition.get(name)?.nullable !== nullable)) stop('unexpected_column_definition');
  const [indexes] = await db.query(`SELECT index_name AS name,seq_in_index AS sequence,column_name AS columnName,non_unique AS nonUnique
    FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='caregiver_chat_messages'
    ORDER BY index_name,seq_in_index`);
  const byIndex = new Map();
  for (const row of indexes) {
    if (!byIndex.has(row.name)) byIndex.set(row.name, []);
    byIndex.get(row.name).push([Number(row.sequence), row.columnName, Number(row.nonUnique)]);
  }
  const same = (name, expectedRows) => JSON.stringify(byIndex.get(name)) === JSON.stringify(expectedRows);
  if (!same('PRIMARY', [[1, 'id', 0]]) ||
      !same('uq_caregiver_chat_request', [[1, 'relationship_id', 0], [2, 'sender_user_id', 0], [3, 'client_message_id', 0]]) ||
      !same('idx_caregiver_chat_thread', [[1, 'relationship_id', 1], [2, 'id', 1]]) ||
      !same('idx_caregiver_chat_unread', [[1, 'relationship_id', 1], [2, 'read_at', 1], [3, 'sender_user_id', 1]]))
    stop('unexpected_index_definition');
  const [foreignKeys] = await db.query(`SELECT constraint_name AS name,delete_rule AS deleteRule
    FROM information_schema.referential_constraints WHERE constraint_schema=DATABASE()
      AND table_name='caregiver_chat_messages'`);
  const rules = new Map(foreignKeys.map(row => [row.name, row.deleteRule]));
  if (rules.get('fk_caregiver_chat_relationship') !== 'CASCADE' || rules.get('fk_caregiver_chat_sender') !== 'CASCADE')
    stop('unexpected_foreign_keys');
  await db.query('SELECT id FROM caregiver_chat_messages LIMIT 0');
  const [[after]] = await db.query(`SELECT COUNT(*) AS n FROM information_schema.tables
    WHERE table_schema=DATABASE() AND table_type='BASE TABLE'`);
  if (Number(after.n) !== 37) stop('unexpected_post_table_inventory');
  console.log(`TIDB_CHAT_MIGRATION_PASS mode=${existing.length ? 'already_applied' : 'applied'} tables=${after.n} columns=${definition.size} indexes=verified foreign_keys=verified`);
} catch (error) {
  const message = String(error?.message || 'database_error');
  console.error(message.startsWith('TIDB_CHAT_MIGRATION_STOP') ? message : `TIDB_CHAT_MIGRATION_STOP stage=${stage} reason=database_error`);
  process.exitCode = 1;
} finally {
  if (db) await db.end().catch(() => {});
}
