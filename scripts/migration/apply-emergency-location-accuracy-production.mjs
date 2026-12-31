import { readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { createConnection } from 'mysql2/promise';
import { applyEmergencyLocationAccuracy } from './emergency-location-accuracy.mjs';

const host = 'gateway01.ap-northeast-1.prod.aws.tidbcloud.com';
const database = 'dosebuddy';
const user = '2bXkmDryt4wPNNP.root';
const expectedCa = '96BCEC06264976F37460779ACF28C5A7CFE8A3C0AAE11A8FFCEE05C0BDDF08C6';
const backup = Date.parse(process.env.DOSEBUDDY_VERIFIED_BACKUP_TIME || '');
const age = Date.now() - backup;
if (!Number.isFinite(backup) || age < 0 || age > 24 * 60 * 60 * 1000) {
  throw new Error('Production migration stopped: a completed backup within 24 hours must be verified');
}
const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
if (!password || /[\r\n]/.test(password)) throw new Error('Production migration stopped: masked password required');
const ca = readFileSync(new URL('../../.secrets/tidb-setup/isrgrootx1.pem', import.meta.url));
if (new X509Certificate(ca).fingerprint256.replaceAll(':', '').toUpperCase() !== expectedCa) {
  throw new Error('Production migration stopped: TLS certificate authority changed');
}

let db;
let stage = 'preflight';
try {
  db = await createConnection({ host, port: 4000, database, user, password,
    ssl: { ca, rejectUnauthorized: true, verifyIdentity: true, minVersion: 'TLSv1.2' },
    connectTimeout: 10000, multipleStatements: false, timezone: 'Z', disableEval: true });
  const [[identity]] = await db.query('SELECT DATABASE() AS db,VERSION() AS version');
  if (identity.db !== database || !String(identity.version).includes('TiDB') ||
      db.connection.stream?.encrypted !== true || db.connection.stream?.authorized !== true) {
    throw new Error('Unexpected target or unverified TLS');
  }
  const [[inventory]] = await db.query(`SELECT COUNT(*) AS n FROM information_schema.tables
    WHERE table_schema=DATABASE() AND table_type='BASE TABLE'`);
  if (Number(inventory.n) !== 36) throw new Error('Unexpected production table inventory');
  const [columns] = await db.query(`SELECT COLUMN_NAME AS name FROM information_schema.columns
    WHERE table_schema=DATABASE() AND table_name='emergency_events'
    AND column_name IN ('id','user_id','status','share_location','latitude','longitude',
      'location_note','location_updated_at','sharing_expires_at','resolved_at')`);
  if (columns.length !== 10) throw new Error('Emergency assistance schema is incomplete');
  const [[before]] = await db.query('SELECT COUNT(*) AS n FROM emergency_events');
  console.log(`TIDB_ACCURACY_PREFLIGHT_PASS target=${database} tables=${inventory.n} events=${before.n} tls=verified backup_age_hours=${(age / 3600000).toFixed(1)}`);
  stage = 'apply';
  const result = await applyEmergencyLocationAccuracy(db);
  stage = 'verify';
  const [[after]] = await db.query('SELECT COUNT(*) AS n FROM emergency_events');
  if (Number(after.n) < Number(before.n)) throw new Error('Emergency event count decreased during migration');
  console.log(`TIDB_ACCURACY_MIGRATION_PASS mode=${result.applied ? 'applied' : 'already_applied'} events_before=${before.n} events_after=${after.n}`);
} catch (error) {
  console.error(`TIDB_ACCURACY_MIGRATION_STOP stage=${stage} reason=${String(error?.message || 'unknown').replace(/[^a-zA-Z0-9 _-]/g, '').slice(0, 100)}`);
  process.exitCode = 1;
} finally {
  if (db) await db.end().catch(() => {});
}
