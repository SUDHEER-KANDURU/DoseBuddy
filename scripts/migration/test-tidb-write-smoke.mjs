import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { createConnection } from 'mysql2/promise';
import worker from '../../cloudflare-worker/index.ts';
import { createTidbDb } from '../../cloudflare-worker/tidb-db.ts';
import { waterReminderSlot } from '../../cloudflare-worker/water-tracker.ts';
import { applyEmergencyLocationAccuracy } from './emergency-location-accuracy.mjs';

const host = 'gateway01.ap-northeast-1.prod.aws.tidbcloud.com';
const user = '2bXkmDryt4wPNNP.root';
const schema = `dosebuddy_tidb_smoke_${randomBytes(4).toString('hex')}`;
const sourcePath = new URL('./tidb-fresh-schema.sql', import.meta.url);
const caPath = new URL('../../.secrets/tidb-setup/isrgrootx1.pem', import.meta.url);
const schemaHash = 'E62877C7A0856E486C9F42AEE75F297D63EE0AD73C960EC6F69C8BD1D6527CEF';
let stage = 'preflight';
let step = 'start';
let native;
let created = false;
let password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');

const dateOffset = days => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
const assertStatus = async (response, expected, label) => {
  assert.equal(response.status, expected, `${label} returned HTTP ${response.status}`);
  return response;
};

try {
  assert.ok(password && !/[\r\n]/.test(password), 'Masked password input required');
  const ca = readFileSync(caPath);
  assert.equal(new X509Certificate(ca).fingerprint256.replaceAll(':', '').toUpperCase(),
    '96BCEC06264976F37460779ACF28C5A7CFE8A3C0AAE11A8FFCEE05C0BDDF08C6');
  const source = readFileSync(sourcePath);
  assert.equal(createHash('sha256').update(source).digest('hex').toUpperCase(), schemaHash,
    'Reviewed schema changed; stop before creating a disposable database');
  const statements = source.toString('utf8').replace(/^--.*$/gm, '').split(/;\s*(?:\r?\n|$)/)
    .map(value => value.trim()).filter(Boolean);
  assert.equal(statements.length, 36);
  assert.ok(statements.every(value => /^CREATE TABLE IF NOT EXISTS\s+/i.test(value)));
  const connectionOptions = { host, port: 4000, database: 'dosebuddy', user, password,
    ssl: { ca, rejectUnauthorized: true, verifyIdentity: true, minVersion: 'TLSv1.2' },
    connectTimeout: 10000, multipleStatements: false, timezone: 'Z', disableEval: true };
  native = await createConnection(connectionOptions);
  const [[identity]] = await native.query('SELECT DATABASE() AS db, VERSION() AS version');
  const [[baseline]] = await native.query("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema='dosebuddy' AND table_type='BASE TABLE'");
  assert.equal(identity.db, 'dosebuddy');
  assert.match(String(identity.version), /TiDB/i);
  assert.equal(native.connection.stream?.encrypted, true);
  assert.equal(native.connection.stream?.authorized, true);
  assert.equal(Number(baseline.n), 36, 'Expected the production table inventory after the emergency assistance migration');
  console.log(`TIDB_WRITE_PREFLIGHT_PASS target=dosebuddy tables=${Number(baseline.n)} tls=verified`);

  stage = 'disposable_schema';
  await native.query(`CREATE DATABASE \`${schema}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  created = true;
  await native.query(`USE \`${schema}\``);
  for (const statement of statements) await native.query(statement);
  const [[tableCount]] = await native.query('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_type=\'BASE TABLE\'');
  assert.equal(Number(tableCount.n), 36);
  console.log('TIDB_DISPOSABLE_WRITE_SCHEMA_READY tables=36');

  // Recreate the already-deployed water dispatch table shape, then rehearse
  // the additive migration before any Worker flow can use its new columns.
  stage = 'water_reliability_migration';
  step = 'legacy_shape';
  await native.query('DROP TABLE water_reminder_dispatches');
  await native.query(`CREATE TABLE water_reminder_dispatches (
    user_id BIGINT NOT NULL,
    subscription_id INT NOT NULL,
    local_date DATE NOT NULL,
    local_time TIME NOT NULL,
    outcome VARCHAR(16) NOT NULL DEFAULT 'CLAIMED',
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (user_id,subscription_id,local_date,local_time),
    KEY idx_water_dispatch_date (local_date),
    CONSTRAINT fk_water_dispatch_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT fk_water_dispatch_sub FOREIGN KEY (subscription_id) REFERENCES push_subscriptions(id) ON DELETE CASCADE,
    CONSTRAINT chk_water_dispatch_outcome CHECK (outcome IN ('CLAIMED','SENT','FAILED','UNCERTAIN'))
  )`);
  const [waterUser] = await native.query(`INSERT INTO users(email,password_hash,name,role,time_zone)
    VALUES (?,?,?,'PATIENT','UTC')`, [`water-migration-${schema}@example.test`, 'smoke-hash', 'Water Migration Smoke']);
  const waterUserId = Number(waterUser.insertId);
  const [waterSubscription] = await native.query(`INSERT INTO push_subscriptions(user_id,endpoint,subscription_data,active)
    VALUES (?,?,?,1)`, [waterUserId, `https://example.invalid/${schema}`, '{}']);
  const waterSubscriptionId = Number(waterSubscription.insertId);
  const legacyWaterIdentity = [waterUserId, waterSubscriptionId, '2026-06-01', '09:00'];
  await native.query(`INSERT INTO water_reminder_dispatches
    (user_id,subscription_id,local_date,local_time,outcome)
    VALUES (?,?,?,?,'SENT')`, legacyWaterIdentity);
  const [[legacyWaterBefore]] = await native.query(`SELECT user_id,subscription_id,
    DATE_FORMAT(local_date,'%Y-%m-%d') AS local_date,TIME_FORMAT(local_time,'%H:%i') AS local_time,outcome
    FROM water_reminder_dispatches WHERE user_id=? AND subscription_id=? AND local_date=? AND local_time=?`, legacyWaterIdentity);
  assert.deepEqual(legacyWaterBefore, { user_id: waterUserId, subscription_id: waterSubscriptionId,
    local_date: '2026-06-01', local_time: '09:00', outcome: 'SENT' });
  step = 'apply';
  const waterMigration = readFileSync(new URL('./water-reminder-reliability.sql', import.meta.url), 'utf8')
    .replace(/^--.*$/gm, '').split(';').map(statement => statement.trim()).filter(Boolean);
  assert.equal(waterMigration.length, 2);
  for (const statement of waterMigration) {
    assert.match(statement, /^ALTER TABLE water_reminder_dispatches/i);
    await native.query(statement);
  }
  step = 'verify';
  const [waterColumnRows] = await native.query(`SELECT column_name,data_type,column_type,is_nullable,column_default,datetime_precision
    FROM information_schema.columns
    WHERE table_schema=DATABASE() AND table_name='water_reminder_dispatches'
      AND column_name IN ('attempt_count','next_attempt_at','lease_expires_at','dispatch_started_at','provider_status')
    ORDER BY column_name`);
  const columnDefinitions = new Map(waterColumnRows.map(row => [row.column_name, row]));
  assert.equal(columnDefinitions.size, 5);
  assert.equal(columnDefinitions.get('attempt_count')?.column_type, 'int');
  assert.equal(columnDefinitions.get('attempt_count')?.is_nullable, 'NO');
  assert.equal(Number(columnDefinitions.get('attempt_count')?.column_default), 1);
  for (const name of ['next_attempt_at','lease_expires_at','dispatch_started_at']) {
    assert.equal(columnDefinitions.get(name)?.data_type, 'datetime', name);
    assert.equal(Number(columnDefinitions.get(name)?.datetime_precision), 3, name);
    assert.equal(columnDefinitions.get(name)?.is_nullable, 'YES', name);
  }
  assert.equal(columnDefinitions.get('provider_status')?.column_type, 'int');
  assert.equal(columnDefinitions.get('provider_status')?.is_nullable, 'YES');
  const [retryIndex] = await native.query(`SELECT seq_in_index,column_name,non_unique
    FROM information_schema.statistics WHERE table_schema=DATABASE()
      AND table_name='water_reminder_dispatches' AND index_name='idx_water_dispatch_retry'
    ORDER BY seq_in_index`);
  assert.deepEqual(retryIndex.map(row => [Number(row.seq_in_index), row.column_name, Number(row.non_unique)]),
    [[1, 'outcome', 1], [2, 'next_attempt_at', 1]]);
  const [[legacyWaterAfter]] = await native.query(`SELECT user_id,subscription_id,
    DATE_FORMAT(local_date,'%Y-%m-%d') AS local_date,TIME_FORMAT(local_time,'%H:%i') AS local_time,outcome
    FROM water_reminder_dispatches WHERE user_id=? AND subscription_id=? AND local_date=? AND local_time=?`, legacyWaterIdentity);
  assert.deepEqual(legacyWaterAfter, legacyWaterBefore, 'pre-existing dispatch data must survive migration');
  let duplicateDispatchError;
  try {
    await native.query(`INSERT INTO water_reminder_dispatches
      (user_id,subscription_id,local_date,local_time,outcome) VALUES (?,?,?,?,'CLAIMED')`, legacyWaterIdentity);
  } catch (error) { duplicateDispatchError = error; }
  assert.equal(Number(duplicateDispatchError?.errno), 1062, 'same dispatch identity must be rejected');
  const [[dispatchIdentityCount]] = await native.query(`SELECT COUNT(*) AS n FROM water_reminder_dispatches
    WHERE user_id=? AND subscription_id=? AND local_date=? AND local_time=?`, legacyWaterIdentity);
  assert.equal(Number(dispatchIdentityCount.n), 1, 'duplicate dispatch must not create another row');
  console.log('TIDB_WATER_RELIABILITY_MIGRATION_PASS columns=5 index=(outcome,next_attempt_at) legacy_rows=preserved duplicate_identity=rejected');

  stage = 'account_language_migration';
  step = 'legacy_shape';
  const [[legacyAccountBefore]] = await native.query('SELECT id,email FROM users WHERE id=?', [waterUserId]);
  await native.query('ALTER TABLE users DROP COLUMN language_code');
  step = 'apply';
  const languageMigration = readFileSync(new URL('./account-language.sql', import.meta.url), 'utf8')
    .replace(/^--.*$/gm, '').split(';').map(statement => statement.trim()).filter(Boolean);
  assert.deepEqual(languageMigration, ["ALTER TABLE users ADD COLUMN language_code VARCHAR(16) NOT NULL DEFAULT 'en'"]);
  await native.query(languageMigration[0]);
  step = 'verify';
  const [[languageColumn]] = await native.query(`SELECT column_type,is_nullable,column_default
    FROM information_schema.columns WHERE table_schema=DATABASE()
      AND table_name='users' AND column_name='language_code'`);
  assert.equal(languageColumn.column_type, 'varchar(16)');
  assert.equal(languageColumn.is_nullable, 'NO');
  assert.equal(languageColumn.column_default, 'en');
  const [[legacyAccountAfter]] = await native.query('SELECT id,email,language_code FROM users WHERE id=?', [waterUserId]);
  assert.equal(legacyAccountAfter.id, legacyAccountBefore.id);
  assert.equal(legacyAccountAfter.email, legacyAccountBefore.email);
  assert.equal(legacyAccountAfter.language_code, 'en');
  console.log('TIDB_ACCOUNT_LANGUAGE_MIGRATION_PASS column=language_code legacy_account=preserved default=en');

  stage = 'in_app_notification_migration';
  step = 'legacy_shape';
  await native.query('DROP TABLE in_app_notifications');
  await native.query('ALTER TABLE missed_notifications DROP COLUMN dismissed_at');
  const legacyMissedKey = `MISSED:${waterUserId}:7:1:2026-06-01:09:00`;
  await native.query(`INSERT INTO missed_notifications
    (event_id,user_id,title,body,local_date,local_time,push_outcome)
    VALUES (?,?,?,?,?,?,'HISTORICAL')`,
    [legacyMissedKey, waterUserId, 'Old missed dose', 'Preserved history', '2026-06-01', '09:00']);
  step = 'apply';
  const notificationMigration = readFileSync(new URL('./in-app-notification-reliability.sql', import.meta.url), 'utf8')
    .replace(/^--.*$/gm, '').split(';').map(statement => statement.trim()).filter(Boolean);
  assert.equal(notificationMigration.length, 2);
  for (const statement of notificationMigration) await native.query(statement);
  step = 'verify';
  const [[dismissedColumn]] = await native.query(`SELECT data_type,datetime_precision,is_nullable
    FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='missed_notifications' AND column_name='dismissed_at'`);
  assert.equal(dismissedColumn?.data_type, 'datetime');
  assert.equal(Number(dismissedColumn?.datetime_precision), 3);
  assert.equal(dismissedColumn?.is_nullable, 'YES');
  const [[oldMissed]] = await native.query(`SELECT event_id,read_at,dismissed_at FROM missed_notifications WHERE event_id=?`, [legacyMissedKey]);
  assert.equal(oldMissed?.event_id, legacyMissedKey);
  assert.equal(oldMissed?.read_at, null);
  assert.equal(oldMissed?.dismissed_at, null);
  const [eventIndex] = await native.query(`SELECT seq_in_index,column_name,non_unique
    FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='in_app_notifications'
      AND index_name='uq_in_app_user_event' ORDER BY seq_in_index`);
  assert.deepEqual(eventIndex.map(row => [Number(row.seq_in_index), row.column_name, Number(row.non_unique)]),
    [[1, 'user_id', 0], [2, 'event_key', 0]]);
  const [eventForeignKey] = await native.query(`SELECT referenced_table_name
    FROM information_schema.key_column_usage WHERE table_schema=DATABASE()
      AND table_name='in_app_notifications' AND column_name='user_id' AND referenced_table_name='users'`);
  assert.equal(eventForeignKey.length, 1);
  const eventValues = [waterUserId, 'REMINDER:1:7:3:2026-06-01:09:00', 'reminder', 'Medicine', 'Scheduled dose'];
  await native.query(`INSERT INTO in_app_notifications (user_id,event_key,type,title,body) VALUES (?,?,?,?,?)`, eventValues);
  let duplicateNotificationError;
  try { await native.query(`INSERT INTO in_app_notifications (user_id,event_key,type,title,body) VALUES (?,?,?,?,?)`, eventValues); }
  catch (error) { duplicateNotificationError = error; }
  assert.equal(Number(duplicateNotificationError?.errno), 1062);
  await native.query(`UPDATE in_app_notifications SET read_at=UTC_TIMESTAMP(3),dismissed_at=UTC_TIMESTAMP(3)
    WHERE user_id=? AND event_key=?`, eventValues.slice(0, 2));
  const [[savedNotification]] = await native.query(`SELECT COUNT(*) AS n,MIN(read_at) AS read_at,MIN(dismissed_at) AS dismissed_at
    FROM in_app_notifications WHERE user_id=? AND event_key=?`, eventValues.slice(0, 2));
  assert.equal(Number(savedNotification.n), 1);
  assert.ok(savedNotification.read_at && savedNotification.dismissed_at);
  console.log('TIDB_IN_APP_NOTIFICATION_MIGRATION_PASS legacy_rows=preserved unique_event=pass read_dismiss=pass');

  stage = 'caregiver_health_sharing_migration';
  step = 'legacy_shape';
  for (const table of ['caregiver_invitations', 'caregiver_relationships']) {
    await native.query(`ALTER TABLE ${table} DROP COLUMN can_view_symptoms`);
    await native.query(`ALTER TABLE ${table} DROP COLUMN can_view_water_intake`);
  }
  step = 'apply';
  const caregiverMigration = readFileSync(new URL('./caregiver-health-sharing.sql', import.meta.url), 'utf8')
    .replace(/^--.*$/gm, '').split(';').map(statement => statement.trim()).filter(Boolean);
  assert.equal(caregiverMigration.length, 4);
  for (const statement of caregiverMigration) await native.query(statement);
  step = 'verify';
  const [caregiverColumns] = await native.query(`SELECT table_name,column_name,column_type,is_nullable,column_default
    FROM information_schema.columns WHERE table_schema=DATABASE()
      AND table_name IN ('caregiver_invitations','caregiver_relationships')
      AND column_name IN ('can_view_symptoms','can_view_water_intake')`);
  assert.equal(caregiverColumns.length, 4);
  for (const column of caregiverColumns) {
    assert.equal(column.column_type, 'tinyint(1)');
    assert.equal(column.is_nullable, 'NO');
    assert.equal(Number(column.column_default), 0);
  }
  console.log('TIDB_CAREGIVER_HEALTH_MIGRATION_PASS columns=4 default=off');

  stage = 'water_simple_reminders_migration';
  step = 'legacy_shape';
  await native.query('ALTER TABLE water_intake_preferences DROP COLUMN snoozed_until');
  await native.query(`INSERT INTO water_intake_preferences(user_id,daily_goal_ml,reminders_enabled)
    VALUES (?,1750,0)`, [waterUserId]);
  step = 'apply';
  const waterSimpleMigration = readFileSync(new URL('./water-simple-reminders.sql', import.meta.url), 'utf8')
    .replace(/^--.*$/gm, '').split(';').map(statement => statement.trim()).filter(Boolean);
  assert.equal(waterSimpleMigration.length, 1);
  await native.query(waterSimpleMigration[0]);
  step = 'verify';
  const [[snoozeColumn]] = await native.query(`SELECT data_type,datetime_precision,is_nullable
    FROM information_schema.columns WHERE table_schema=DATABASE()
      AND table_name='water_intake_preferences' AND column_name='snoozed_until'`);
  const [[legacyWaterPreference]] = await native.query(`SELECT daily_goal_ml,reminders_enabled,snoozed_until
    FROM water_intake_preferences WHERE user_id=?`, [waterUserId]);
  assert.equal(snoozeColumn.data_type, 'datetime');
  assert.equal(Number(snoozeColumn.datetime_precision), 3);
  assert.equal(snoozeColumn.is_nullable, 'YES');
  assert.equal(Number(legacyWaterPreference.daily_goal_ml), 1750);
  assert.equal(Number(legacyWaterPreference.reminders_enabled), 0);
  assert.equal(legacyWaterPreference.snoozed_until, null);
  console.log('TIDB_WATER_SIMPLE_MIGRATION_PASS column=snoozed_until legacy_preference=preserved');

  stage = 'emergency_assistance_migration';
  step = 'legacy_shape';
  for (const table of ['emergency_medical_profiles', 'emergency_caregiver_responses', 'emergency_email_attempts',
    'emergency_delivery_attempts', 'emergency_events', 'emergency_sharing_settings']) await native.query(`DROP TABLE ${table}`);
  const oldEmergency = readFileSync(new URL('../../database-migrations-emergency.sql', import.meta.url), 'utf8')
    .replace(/^--.*$/gm, '').split(';').map(statement => statement.trim()).filter(Boolean);
  assert.equal(oldEmergency.length, 3);
  for (const statement of oldEmergency) await native.query(statement);
  const [legacyCaregiver] = await native.query(`INSERT INTO users(email,password_hash,name,role,time_zone)
    VALUES (?,?,?,'CAREGIVER','UTC')`, [`emergency-migration-${schema}@example.test`, 'smoke-hash', 'Emergency Migration Smoke']);
  const [legacyRelation] = await native.query(`INSERT INTO caregiver_relationships(patient_id,caregiver_user_id,patient_consent_at)
    VALUES (?,?,UTC_TIMESTAMP(3))`, [waterUserId, legacyCaregiver.insertId]);
  const legacyEmergencyId = '00000000-0000-4000-8000-000000000099';
  await native.query(`INSERT INTO emergency_events(id,user_id,conversation_id,relationship_id) VALUES (?,?,?,?)`,
    [legacyEmergencyId, waterUserId, `legacy-${schema}`, legacyRelation.insertId]);
  step = 'apply';
  const assistanceMigration = readFileSync(new URL('../../database-migrations-emergency-assistance.sql', import.meta.url), 'utf8')
    .replace(/^--.*$/gm, '').split(';').map(statement => statement.trim()).filter(Boolean);
  assert.ok(assistanceMigration.length > 10);
  for (const statement of assistanceMigration) await native.query(statement);
  assert.deepEqual(await applyEmergencyLocationAccuracy(native), { applied: true });
  assert.deepEqual(await applyEmergencyLocationAccuracy(native), { applied: false });
  step = 'verify';
  const [emergencyColumns] = await native.query(`SELECT column_name FROM information_schema.columns
    WHERE table_schema=DATABASE() AND table_name='emergency_events' AND column_name IN
    ('trigger_source','status','share_location','latitude','longitude','accuracy_m','location_note','location_updated_at','sharing_expires_at','resolved_at')`);
  assert.equal(emergencyColumns.length, 10);
  const [emergencyTables] = await native.query(`SELECT table_name FROM information_schema.tables WHERE table_schema=DATABASE()
    AND table_name IN ('emergency_email_attempts','emergency_caregiver_responses','emergency_medical_profiles')`);
  assert.equal(emergencyTables.length, 3);
  const [[emergencyForeignKey]] = await native.query(`SELECT delete_rule FROM information_schema.referential_constraints
    WHERE constraint_schema=DATABASE() AND table_name='emergency_events' AND constraint_name='fk_emergency_event_relationship'`);
  assert.equal(emergencyForeignKey?.delete_rule, 'SET NULL');
  const [[legacyEmergency]] = await native.query(`SELECT id,relationship_id,trigger_source,status,share_location
    FROM emergency_events WHERE id=?`, [legacyEmergencyId]);
  assert.equal(legacyEmergency.id, legacyEmergencyId);
  assert.equal(Number(legacyEmergency.relationship_id), Number(legacyRelation.insertId));
  assert.deepEqual([legacyEmergency.trigger_source, legacyEmergency.status, Number(legacyEmergency.share_location)], ['AI', 'EXPIRED', 0]);
  await native.query('DELETE FROM caregiver_relationships WHERE id=?', [legacyRelation.insertId]);
  const [[retainedEmergency]] = await native.query('SELECT relationship_id FROM emergency_events WHERE id=?', [legacyEmergencyId]);
  assert.equal(retainedEmergency?.relationship_id, null, 'revoking a caregiver must not delete the patient-owned event');
  console.log('TIDB_EMERGENCY_ASSISTANCE_MIGRATION_PASS columns=10 tables=3 legacy_event=preserved revocation=isolated accuracy_repeat=pass');

  const url = new URL(`mysql://${host}:4000/${schema}`);
  url.username = user;
  // The password remains only in process memory, never in logs or a file.
  url.password = password;
  const testUrl = url.toString();
  let lastDbOperation = 'none';
  const adapter = () => {
    const connection = createTidbDb(testUrl, undefined, schema);
    const originalQuery = connection.query.bind(connection);
    connection.query = async (statement, values) => {
      const verb = /^\s*(SELECT|INSERT|UPDATE|DELETE)\b/i.exec(statement)?.[1]?.toUpperCase() ?? 'OTHER';
      const table = /\b(?:FROM|INTO|UPDATE)\s+`?([a-z_]+)`?/i.exec(statement)?.[1] ?? 'other';
      lastDbOperation = `${verb}_${table}`;
      try { return await originalQuery(statement, values); }
      catch (error) {
        const message = String(error?.details?.message ?? error?.message ?? '');
        const sqlCode = Number(/\b(?:ERROR\s+)?(\d{4})\s*\([0-9A-Z]{5}\)/i.exec(message)?.[1]) || 0;
        const reason = /\bambiguous\b/i.test(message) ? 'ambiguous' :
          /\bsyntax\b/i.test(message) ? 'syntax' :
          /\bforeign key\b/i.test(message) ? 'foreign_key' :
          /\bunknown column\b/i.test(message) ? 'missing_column' :
          /\bdoesn't exist\b/i.test(message) ? 'missing_table' :
          /\bduplicate entry\b/i.test(message) ? 'duplicate' :
          /\b(truncat|out of range|data too long)\w*/i.test(message) ? 'data_value' : 'other';
        console.log(`TIDB_DB_QUERY_STOP operation=${lastDbOperation} cloud_code=${Number(error?.details?.code) || 0} mysql_code=${Number(error?.errno) || 0} sql_code=${sqlCode} reason=${reason}`);
        throw error;
      }
    };
    return connection;
  };
  const db = adapter();
  stage = 'driver_transactions';
  step = 'database_identity';
  const [identityRows] = await db.query('SELECT DATABASE() AS db');
  assert.equal(identityRows[0].db, schema);
  step = 'begin_commit';
  await db.beginTransaction();
  step = 'insert';
  const [firstInsert] = await db.query("INSERT INTO auth_otp_rate_limits(scope,identifier_hash,window_start,request_count) VALUES ('SMOKE',?,UTC_TIMESTAMP(),1)", ['a'.repeat(64)]);
  assert.equal(firstInsert.affectedRows, 1);
  step = 'for_update';
  const [locked] = await db.query("SELECT request_count FROM auth_otp_rate_limits WHERE scope='SMOKE' AND identifier_hash=? FOR UPDATE", ['a'.repeat(64)]);
  assert.equal(Number(locked[0].request_count), 1);
  step = 'commit';
  await db.commit();
  step = 'commit_visibility';
  const [committed] = await db.query("SELECT COUNT(*) AS n FROM auth_otp_rate_limits WHERE scope='SMOKE'");
  assert.equal(Number(committed[0].n), 1);
  step = 'begin_rollback';
  await db.beginTransaction();
  step = 'rollback_insert';
  await db.query("INSERT INTO auth_otp_rate_limits(scope,identifier_hash,window_start,request_count) VALUES ('SMOKE',?,UTC_TIMESTAMP(),1)", ['b'.repeat(64)]);
  step = 'rollback';
  await db.rollback();
  step = 'rollback_visibility';
  const [afterRollback] = await db.query("SELECT COUNT(*) AS n FROM auth_otp_rate_limits WHERE scope='SMOKE'");
  assert.equal(Number(afterRollback[0].n), 1);
  step = 'duplicate';
  let duplicateError;
  try {
    await db.query("INSERT INTO auth_otp_rate_limits(scope,identifier_hash,window_start,request_count) SELECT scope,identifier_hash,window_start,2 FROM auth_otp_rate_limits WHERE scope='SMOKE' AND identifier_hash=?", ['a'.repeat(64)]);
  } catch (error) { duplicateError = error; }
  if (duplicateError) {
    const message = String(duplicateError.details?.message ?? duplicateError.message ?? '');
    console.log(`TIDB_DUPLICATE_DIAGNOSTIC code=${Number(duplicateError.errno) || Number(duplicateError.details?.code) || 0} mapped=${duplicateError.code === 'ER_DUP_ENTRY'} mysql1062=${/\b1062\b/.test(message)} duplicatePhrase=${/\bduplicate entry\b/i.test(message)}`);
  }
  assert.equal(duplicateError?.code, 'ER_DUP_ENTRY', 'duplicate key must be rejected and translated');
  assert.equal(duplicateError?.errno, 1062);
  await db.end();
  console.log('TIDB_DRIVER_WRITE_PASS insert=pass duplicate=1062 for_update=pass commit=pass rollback=pass');

  // Exercise a bounded real lock conflict using native TiDB sessions. It never
  // touches application records and sends no notification.
  stage = 'lock_conflict';
  const lockA = await createConnection({ ...connectionOptions, database: schema });
  const lockB = await createConnection({ ...connectionOptions, database: schema });
  try {
    await lockA.query('SET SESSION innodb_lock_wait_timeout=3');
    await lockB.query('SET SESSION innodb_lock_wait_timeout=3');
    await lockA.beginTransaction();
    await lockA.query("SELECT request_count FROM auth_otp_rate_limits WHERE scope='SMOKE' AND identifier_hash=? FOR UPDATE", ['a'.repeat(64)]);
    await lockB.beginTransaction();
    let conflictCode;
    try {
      await lockB.query("SELECT request_count FROM auth_otp_rate_limits WHERE scope='SMOKE' AND identifier_hash=? FOR UPDATE", ['a'.repeat(64)]);
    } catch (error) { conflictCode = Number(error.errno); }
    assert.ok([1205, 1213].includes(conflictCode), 'TiDB did not return a recognized lock conflict');
    console.log(`TIDB_LOCK_CONFLICT_PASS mysql_code=${conflictCode}`);
  } finally {
    await lockB.rollback().catch(() => {});
    await lockA.rollback().catch(() => {});
    await lockB.end().catch(() => {});
    await lockA.end().catch(() => {});
  }

  stage = 'worker_flows';
  const sent = [];
  const runId = randomBytes(4).toString('hex');
  const email = `smoke-${runId}@example.test`;
  const googleEmail = `google-${runId}@example.test`;
  const caregiverEmail = `caregiver-${runId}@example.test`;
  const delivered = [];
  const emergencyMailed = [];
  let failNextWaterPush = false;
  const env = {
    JWT_SECRET: `smoke-jwt-${randomBytes(32).toString('hex')}`,
    OTP_HMAC_SECRET: `smoke-otp-${randomBytes(32).toString('hex')}`,
    TEST_DB_FACTORY: async () => adapter(),
    TEST_EMAIL_SENDER: async (address, code, purpose) => { sent.push({ address, code, purpose }); },
    TEST_EMERGENCY_EMAIL_SENDER: async message => { emergencyMailed.push(message); },
    VAPID_PUBLIC_KEY: 'test-only', VAPID_PRIVATE_KEY: 'test-only', VAPID_EMAIL: 'test@example.test',
    TEST_PUSH_SENDER: async (_subscription, payload) => {
      delivered.push(payload);
      if (payload?.data?.type === 'water-reminder' && failNextWaterPush) {
        failNextWaterPush = false;
        return { ok: false, status: 503, expired: false, retryable: true };
      }
      return { ok: true, status: 201, expired: false, retryable: false };
    },
    TEST_GOOGLE_VERIFIER: async token => {
      if (!token.startsWith('smoke:')) throw new Error('Invalid local smoke identity');
      const address = token.slice(6);
      return { sub: `smoke-subject:${address}`, email: address, name: 'Smoke Test' };
    }
  };
  const request = (route, method = 'GET', body, bearer) => worker.fetch(new Request(`https://dosebuddy.test/api/${route}`, {
    method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }), env);
  const post = (route, body, bearer) => request(route, 'POST', body, bearer);

  await assertStatus(await post('auth/registration/start', { email, name: 'Smoke Test' }), 200, 'registration OTP');
  const registrationCode = sent.find(item => item.purpose === 'REGISTER' && item.address === email)?.code;
  assert.match(registrationCode ?? '', /^\d{6}$/);
  const verified = await assertStatus(await post('auth/verify-email', { email, otp: registrationCode }), 200, 'OTP verification');
  const { registrationTicket } = await verified.json();
  const signup = await assertStatus(await post('auth/signup', { name: 'Smoke Test', email, password: 'smoke-password-1', registrationTicket, acceptedTerms: true }), 200, 'signup');
  const registered = await signup.json();
  assert.ok(Number.isSafeInteger(Number(registered.id)) && Number(registered.id) > 0, 'user INSERT ID');
  await assertStatus(await post('auth/login', { email, password: 'smoke-password-1' }), 200, 'password login');
  await assertStatus(await post('auth/google/link', { credential: `smoke:${email}`, currentPassword: 'smoke-password-1' }, registered.accessToken), 200, 'Google link');
  await assertStatus(await post('auth/google', { credential: `smoke:${email}` }), 200, 'linked Google sign-in');
  const googleSetup = await assertStatus(await post('auth/google', { credential: `smoke:${googleEmail}` }), 428, 'new Google setup required');
  assert.equal((await googleSetup.json()).registrationRequired, true);
  const googleCaregiver = await assertStatus(await post('auth/google', {
    credential: `smoke:${googleEmail}`, completeRegistration: true, role: 'CAREGIVER', name: 'Smoke Caregiver',
    acceptedTerms: true, timeZone: 'UTC'
  }), 200, 'new Google caregiver signup');
  assert.equal((await googleCaregiver.json()).role, 'CAREGIVER');
  await assertStatus(await post('auth/forgot-password', { email }), 200, 'reset OTP');
  const resetCode = sent.findLast(item => item.purpose === 'RESET' && item.address === email)?.code;
  assert.match(resetCode ?? '', /^\d{6}$/);
  await assertStatus(await post('auth/reset-password', { email, otp: resetCode, newPassword: 'smoke-password-2' }), 200, 'password reset');
  await assertStatus(await post('auth/login', { email, password: 'smoke-password-1' }), 401, 'old password rejected');
  const relogin = await assertStatus(await post('auth/login', { email, password: 'smoke-password-2' }), 200, 'new password login');
  const { accessToken } = await relogin.json();
  assert.equal(sent.length, 2, 'Only two OTPs may reach the in-memory test sender');
  console.log('TIDB_WORKER_AUTH_PASS registration=pass otp=pass reset=pass google_signin=pass google_link=pass emails_sent=0');

  const slot = new Date(Date.now() - 15 * 60000);
  const slotDate = slot.toISOString().slice(0, 10);
  const slotTime = slot.toISOString().slice(11, 16);
  const medicineName = `Smoke medicine ${runId}`;
  step = 'medicine_creation';
  await assertStatus(await post('medications/add', { name: medicineName, dosage: '1 unit', instructions: '',
    startDate: dateOffset(-2), endDate: dateOffset(2), times: [slotTime] }, accessToken), 200, 'medicine creation');
  const [meds] = await adapter().query('SELECT id FROM medications WHERE user_id=? AND name=?', [registered.id, medicineName]);
  assert.equal(meds.length, 1);
  const medicineId = Number(meds[0].id);
  assert.ok(Number.isSafeInteger(medicineId) && medicineId > 0, 'medicine INSERT ID');
  step = 'dose_mark';
  const marked = await post('logs/mark', { medicationId: medicineId, date: slotDate, time: slotTime, status: 'TAKEN' }, accessToken);
  if (marked.status !== 200) console.log(`TIDB_DOSE_DIAGNOSTIC status=${marked.status} last_operation=${lastDbOperation}`);
  await assertStatus(marked, 200, 'dose mark');
  const [doses] = await adapter().query('SELECT id,state FROM dose_occurrences WHERE medication_id=? AND local_date=?', [medicineId, slotDate]);
  assert.equal(doses.length, 1);
  assert.equal(doses[0].state, 'TAKEN');
  step = 'streak_first_day';
  const streakResponse = await assertStatus(await request(`streaks/${registered.id}`, 'GET', undefined, accessToken), 200, 'streak after taken dose');
  const streak = await streakResponse.json();
  assert.equal(streak.currentStreak, 1);
  assert.equal(streak.todayProgress?.taken, slotDate === dateOffset(0) ? 1 : 0);
  assert.equal(streak.todayProgress?.total, 1);
  assert.equal(streak.allBadges.find(badge => badge.key === 'first_day')?.unlocked, true);
  const [savedStreak] = await adapter().query('SELECT current_streak,unlocked_badges FROM user_streaks WHERE user_id=?', [registered.id]);
  assert.equal(Number(savedStreak[0]?.current_streak), 1);
  assert.match(String(savedStreak[0]?.unlocked_badges), /first_day/);
  console.log('TIDB_STREAK_PASS first_day=pass today_progress=pass persisted=pass');
  step = 'reminder_ledger';
  const ledger = adapter();
  await ledger.beginTransaction();
  const [subscription] = await ledger.query('INSERT INTO push_subscriptions(user_id,endpoint,subscription_data,active) VALUES (?,?,?,0)',
    [registered.id, `https://example.invalid/${runId}`, '{}']);
  const [attempt] = await ledger.query("INSERT INTO push_delivery_attempts(event_id,occurrence_id,medication_id,user_id,subscription_id,attempted_at,outcome) VALUES (?,?,?,?,?,UTC_TIMESTAMP(3),'CLAIMED')",
    [`SMOKE:${runId}`, doses[0].id, medicineId, registered.id, subscription.insertId]);
  assert.ok(Number(attempt.insertId) > 0);
  const [updated] = await ledger.query("UPDATE push_delivery_attempts SET outcome='RETRY',retry_count=retry_count+1,next_attempt_at=UTC_TIMESTAMP(3) WHERE id=? AND outcome='CLAIMED'", [attempt.insertId]);
  assert.equal(updated.affectedRows, 1);
  await ledger.commit();
  const [reminder] = await ledger.query('SELECT outcome,retry_count FROM push_delivery_attempts WHERE id=?', [attempt.insertId]);
  assert.equal(reminder[0].outcome, 'RETRY');
  assert.equal(Number(reminder[0].retry_count), 1);
  await ledger.end();
  console.log('TIDB_WORKER_MEDICINE_PASS creation=pass dose_mark=pass reminder_state=pass pushes_sent=0');

  stage = 'caregiver';
  step = 'signup';
  await assertStatus(await post('auth/registration/start', { email: caregiverEmail, name: 'Test Caregiver' }), 200, 'caregiver OTP');
  const caregiverCode = sent.find(item => item.purpose === 'REGISTER' && item.address === caregiverEmail)?.code;
  const caregiverVerified = await assertStatus(await post('auth/verify-email', { email: caregiverEmail, otp: caregiverCode }), 200, 'caregiver verification');
  const caregiverTicket = (await caregiverVerified.json()).registrationTicket;
  const caregiverSignup = await assertStatus(await post('auth/signup', { name: 'Test Caregiver', email: caregiverEmail,
    password: 'smoke-password-3', role: 'CAREGIVER', registrationTicket: caregiverTicket, acceptedTerms: true }), 200, 'caregiver signup');
  const caregiver = await caregiverSignup.json();
  step = 'access_before_link';
  await assertStatus(await request(`medications/today/${registered.id}`, 'GET', undefined, caregiver.accessToken), 403, 'unlinked medicine access');
  await assertStatus(await request(`logs/today/${registered.id}`, 'GET', undefined, caregiver.accessToken), 403, 'unlinked adherence access');
  step = 'invitation';
  const inviteResponse = await assertStatus(await post('caregiver/invitations', { email: caregiverEmail,
    permissions: { viewMedicationSchedule: true, viewAdherenceHistory: false, missedDoseAlerts: true }, consentGiven: true }, accessToken), 201, 'caregiver invitation');
  const invite = await inviteResponse.json();
  await assertStatus(await post(`caregiver/invitations/${invite.invitationId}/accept`, undefined, accessToken), 403, 'patient cannot accept');
  await assertStatus(await post(`caregiver/invitations/${invite.invitationId}/accept`, undefined, caregiver.accessToken), 200, 'caregiver accept');
  const [links] = await adapter().query('SELECT id,status,can_view_medication_schedule,can_view_adherence_history,can_view_symptoms,can_view_water_intake,receive_missed_dose_alerts FROM caregiver_relationships WHERE patient_id=? AND caregiver_user_id=?', [registered.id, caregiver.id]);
  assert.equal(links.length, 1);
  assert.equal(links[0].status, 'ACTIVE');
  assert.equal(Number(links[0].can_view_medication_schedule), 1);
  assert.equal(Number(links[0].can_view_symptoms), 0);
  assert.equal(Number(links[0].can_view_water_intake), 0);
  await assertStatus(await request(`caregiver/patients/${registered.id}/symptoms`, 'GET', undefined, caregiver.accessToken), 403, 'symptoms require patient consent');
  await assertStatus(await request(`caregiver/patients/${registered.id}/water`, 'GET', undefined, caregiver.accessToken), 403, 'water requires patient consent');
  await assertStatus(await request(`medications/today/${registered.id}`, 'GET', undefined, caregiver.accessToken), 200, 'allowed medicine access');
  await assertStatus(await request(`logs/today/${registered.id}`, 'GET', undefined, caregiver.accessToken), 403, 'denied adherence access');
  step = 'permission_update';
  await assertStatus(await request(`caregiver/relationships/${links[0].id}`, 'PATCH', {
    permissions: { viewMedicationSchedule: true, viewAdherenceHistory: true, viewSymptoms: true, viewWaterIntake: true, missedDoseAlerts: true }, consentGiven: true
  }, accessToken), 200, 'permission update');
  await assertStatus(await request(`logs/today/${registered.id}`, 'GET', undefined, caregiver.accessToken), 200, 'allowed adherence access');
  await assertStatus(await request(`caregiver/patients/${registered.id}/symptoms`, 'GET', undefined, caregiver.accessToken), 200, 'patient-shared symptoms');
  await assertStatus(await request(`caregiver/patients/${registered.id}/water`, 'GET', undefined, caregiver.accessToken), 200, 'patient-shared water');
  console.log('TIDB_CAREGIVER_PASS invitation=pass linking=pass access_before=denied permission_update=pass');

  stage = 'water';
  step = 'preferences';
  await assertStatus(await request('water/today', 'GET', undefined, caregiver.accessToken), 403, 'caregiver water restriction');
  const preferences = { dailyGoalMl: 1800, clinicianLimit: false, remindersEnabled: true, intervalMinutes: 60,
    wakeStart: '00:00', wakeEnd: '23:59', quietStart: '23:00', quietEnd: '23:30', pauseToday: false };
  await assertStatus(await request('water/preferences', 'PUT', preferences, accessToken), 200, 'water preferences');
  step = 'entry';
  const waterRequestId = crypto.randomUUID();
  const waterEntry = await assertStatus(await post('water/entries', { amountMl: 250, requestId: waterRequestId }, accessToken), 201, 'water entry');
  const waterRecord = await waterEntry.json();
  assert.equal(waterRecord.state.totalMl, 250);
  const waterDuplicate = await assertStatus(await post('water/entries', { amountMl: 250, requestId: waterRequestId }, accessToken), 200, 'water duplicate');
  assert.equal((await waterDuplicate.json()).duplicate, true);
  await assertStatus(await post('water/entries', { amountMl: 300, requestId: waterRequestId }, accessToken), 409, 'water conflicting request');
  const waterToday = await assertStatus(await request('water/today', 'GET', undefined, accessToken), 200, 'water today');
  assert.equal((await waterToday.json()).totalMl, 250);
  await assertStatus(await request('water/history?days=7', 'GET', undefined, accessToken), 200, 'water history');
  await assertStatus(await request(`water/entries/${waterRecord.entryId}`, 'DELETE', undefined, accessToken), 200, 'water undo');
  const waterAfterUndo = await assertStatus(await request('water/today', 'GET', undefined, accessToken), 200, 'water after undo');
  assert.equal((await waterAfterUndo.json()).totalMl, 0);
  console.log('TIDB_WATER_PASS preferences=pass create=pass duplicate=pass retrieval=pass undo=pass role_restriction=pass');

  stage = 'scheduled_jobs';
  step = 'subscription';
  const [activeSubscription] = await adapter().query('INSERT INTO push_subscriptions(user_id,endpoint,subscription_data,active) VALUES (?,?,?,1)',
    [registered.id, `https://example.invalid/patient-${runId}`, '{}']);
  const [caregiverSubscription] = await adapter().query('INSERT INTO push_subscriptions(user_id,endpoint,subscription_data,active) VALUES (?,?,?,1)',
    [caregiver.id, `https://example.invalid/caregiver-${runId}`, '{}']);
  assert.ok(activeSubscription.insertId && caregiverSubscription.insertId);
  step = 'due_selection';
  const futureSlot = new Date(Date.now() + 3 * 60_000);
  futureSlot.setUTCSeconds(0, 0);
  const futureDate = futureSlot.toISOString().slice(0, 10);
  const futureTime = futureSlot.toISOString().slice(11, 16);
  const schedulerNow = new Date(futureSlot.getTime() + 30_000);
  await assertStatus(await post('medications/add', { name: `Due ${runId}`, dosage: '1 unit', instructions: '',
    startDate: futureDate, endDate: futureDate, times: [futureTime] }, accessToken), 200, 'scheduled medicine');
  const [scheduledMedicine] = await adapter().query('SELECT id FROM medications WHERE user_id=? AND name=?', [registered.id, `Due ${runId}`]);
  await worker.processDueReminders(env, schedulerNow);
  const [dueOccurrence] = await adapter().query('SELECT id,state FROM dose_occurrences WHERE medication_id=? AND local_date=?', [scheduledMedicine[0].id, futureDate]);
  assert.equal(dueOccurrence.length, 1);
  assert.equal(dueOccurrence[0].state, 'PENDING');
  const [firstClaims] = await adapter().query("SELECT id,outcome FROM push_delivery_attempts WHERE occurrence_id=? AND event_type='REMINDER'", [dueOccurrence[0].id]);
  assert.equal(firstClaims.length, 1);
  assert.equal(firstClaims[0].outcome, 'SENT');
  await worker.processDueReminders(env, schedulerNow);
  const [[secondClaims]] = await adapter().query("SELECT COUNT(*) AS n FROM push_delivery_attempts WHERE occurrence_id=? AND event_type='REMINDER'", [dueOccurrence[0].id]);
  assert.equal(Number(secondClaims.n), 1, 'due reminder must not create a second delivery');
  step = 'missed_processing';
  // A second, older schedule exercises the real database-clock MISSED gate.
  // Its activation is backdated inside the disposable database so a newly
  // created test medication legitimately existed before that dose.
  const pastSlot = new Date(Date.now() - 70 * 60_000);
  pastSlot.setUTCSeconds(0, 0);
  const pastDate = pastSlot.toISOString().slice(0, 10);
  const pastTime = pastSlot.toISOString().slice(11, 16);
  await assertStatus(await post('medications/add', { name: `Overdue ${runId}`, dosage: '1 unit', instructions: '',
    startDate: pastDate, endDate: pastDate, times: [pastTime] }, accessToken), 200, 'overdue test medicine');
  const [overdueMedicine] = await adapter().query('SELECT id FROM medications WHERE user_id=? AND name=?', [registered.id, `Overdue ${runId}`]);
  await adapter().query("UPDATE activities SET created_at=DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 90 MINUTE) WHERE user_id=? AND related_entity_type='MEDICATION' AND related_entity_id=? AND type='MEDICINE_ADDED'", [registered.id, overdueMedicine[0].id]);
  await worker.processDueReminders(env, new Date(pastSlot.getTime() + 30_000));
  const [overdueOccurrence] = await adapter().query('SELECT id,state FROM dose_occurrences WHERE medication_id=? AND local_date=?', [overdueMedicine[0].id, pastDate]);
  assert.equal(overdueOccurrence.length, 1);
  assert.equal(overdueOccurrence[0].state, 'PENDING');
  const missedNow = new Date();
  try { await worker.processMissedDoses(env, missedNow); }
  catch (error) {
    console.log(`TIDB_MISSED_DIAGNOSTIC phase=processor operation=${lastDbOperation} code=${typeof error?.code === 'string' && /^ER_[A-Z0-9_]+$/.test(error.code) ? error.code : 'CHECK_FAILED'}`);
    throw error;
  }
  const [missedOccurrence] = await adapter().query('SELECT state FROM dose_occurrences WHERE id=?', [overdueOccurrence[0].id]);
  console.log(`TIDB_MISSED_DIAGNOSTIC phase=state actual=${missedOccurrence[0]?.state ?? 'missing'}`);
  assert.equal(missedOccurrence[0].state, 'MISSED');
  const [[missedClaims]] = await adapter().query("SELECT COUNT(*) AS n FROM push_delivery_attempts WHERE occurrence_id=? AND event_type='MISSED'", [overdueOccurrence[0].id]);
  assert.equal(Number(missedClaims.n), 1);
  await worker.processMissedDoses(env, missedNow);
  const [[missedAgain]] = await adapter().query("SELECT COUNT(*) AS n FROM push_delivery_attempts WHERE occurrence_id=? AND event_type='MISSED'", [overdueOccurrence[0].id]);
  assert.equal(Number(missedAgain.n), 1, 'missed reminder must be idempotent');
  step = 'water_reminder';
  const waterNow = new Date(Date.now());
  waterNow.setUTCDate(waterNow.getUTCDate() + 1);
  waterNow.setUTCHours(1, 0, 0, 0);
  assert.ok(waterReminderSlot(waterNow, 'UTC', { remindersEnabled: true, clinicianLimit: false, pausedLocalDate: null,
    intervalMinutes: 60, wakeStart: '00:00', wakeEnd: '23:59', quietStart: '23:00', quietEnd: '23:30' }));
  const waterPrefs = { remindersEnabled: true, clinicianLimit: false, pausedLocalDate: null,
    intervalMinutes: 60, wakeStart: '00:00', wakeEnd: '23:59', quietStart: '23:00', quietEnd: '23:30' };
  const initialWaterSlot = waterReminderSlot(waterNow, 'UTC', waterPrefs);
  const delayedWaterNow = new Date(waterNow.getTime() + 25 * 60_000);
  assert.equal(waterReminderSlot(delayedWaterNow, 'UTC', waterPrefs), null,
    'a delayed scheduled run must not create a catch-up reminder');
  assert.deepEqual(waterReminderSlot(delayedWaterNow, 'UTC', waterPrefs, 30 * 60_000), initialWaterSlot,
    'an existing retry must retain the original dispatch identity');
  failNextWaterPush = true;
  await worker.processWaterReminders(env, waterNow);
  const [failedWaterDispatch] = await adapter().query(`SELECT outcome,attempt_count,provider_status,next_attempt_at
    FROM water_reminder_dispatches WHERE user_id=? AND local_date=? AND local_time=?`,
    [registered.id, initialWaterSlot.localDate, initialWaterSlot.slot]);
  assert.equal(failedWaterDispatch.length, 1);
  assert.equal(failedWaterDispatch[0].outcome, 'FAILED');
  assert.equal(Number(failedWaterDispatch[0].attempt_count), 1);
  assert.equal(Number(failedWaterDispatch[0].provider_status), 503);
  assert.ok(failedWaterDispatch[0].next_attempt_at);
  await adapter().query(`UPDATE water_reminder_dispatches SET next_attempt_at=DATE_SUB(UTC_TIMESTAMP(3),INTERVAL 1 SECOND)
    WHERE user_id=? AND local_date=? AND local_time=? AND outcome='FAILED'`,
    [registered.id, initialWaterSlot.localDate, initialWaterSlot.slot]);
  await worker.processWaterReminders(env, delayedWaterNow);
  await worker.processWaterReminders(env, new Date(delayedWaterNow.getTime() + 60_000));
  const [[waterDispatches]] = await adapter().query(`SELECT COUNT(*) AS n,MAX(attempt_count) AS attempts,
    MAX(outcome) AS outcome FROM water_reminder_dispatches WHERE user_id=? AND local_date=? AND local_time=?`,
    [registered.id, initialWaterSlot.localDate, initialWaterSlot.slot]);
  assert.equal(Number(waterDispatches.n), 1, 'water reminder must not duplicate');
  assert.equal(Number(waterDispatches.attempts), 2, 'definite failure must retry once');
  assert.equal(waterDispatches.outcome, 'SENT', 'retry must record provider acceptance');
  step = 'emergency_retry';
  const emergencyEventId = crypto.randomUUID();
  await adapter().query(`INSERT INTO emergency_sharing_settings
    (user_id,caregiver_relationship_id,auto_alerts_enabled,share_location,consent_created_at,consent_updated_at)
    VALUES (?,?,1,0,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`, [registered.id, links[0].id]);
  await adapter().query(`INSERT INTO emergency_events(id,user_id,conversation_id,relationship_id,sharing_expires_at)
    VALUES (?,?,?,?,DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 4 HOUR))`,
    [emergencyEventId, registered.id, `smoke-${runId}`, links[0].id]);
  await adapter().query(`INSERT INTO emergency_delivery_attempts
    (event_id,subscription_id,outcome,attempt_count,next_attempt_at)
    VALUES (?,?,'RETRY',1,DATE_SUB(UTC_TIMESTAMP(3),INTERVAL 1 MINUTE))`, [emergencyEventId, caregiverSubscription.insertId]);
  await worker.processEmergencyRetries(env);
  const [emergencyAttempt] = await adapter().query('SELECT outcome,attempt_count FROM emergency_delivery_attempts WHERE event_id=?', [emergencyEventId]);
  assert.equal(emergencyAttempt[0].outcome, 'ACCEPTED');
  assert.equal(Number(emergencyAttempt[0].attempt_count), 2);
  assert.equal(emergencyMailed.length, 1, 'emergency email must use the in-memory sender');
  step = 'scheduled_entry';
  await worker.scheduled({ scheduledTime: Date.now(), cron: '* * * * *' }, env, { waitUntil() {}, passThroughOnException() {} });
  assert.equal(sent.length, 3, 'all OTP delivery must remain in memory');
  console.log(`TIDB_SCHEDULED_PASS due=pass reminder_dedupe=pass missed=pass missed_dedupe=pass water_retry=pass water_delayed_dedupe=pass emergency_retry=pass worker_entry=pass mocked_pushes=${delivered.length}`);

  stage = 'caregiver_revocation';
  step = 'revoke';
  await assertStatus(await request(`caregiver/relationships/${links[0].id}`, 'DELETE', undefined, accessToken), 200, 'caregiver revoke');
  await assertStatus(await request(`medications/today/${registered.id}`, 'GET', undefined, caregiver.accessToken), 403, 'revoked medicine access');
  await assertStatus(await request(`logs/today/${registered.id}`, 'GET', undefined, caregiver.accessToken), 403, 'revoked adherence access');
  console.log('TIDB_CAREGIVER_REVOKE_PASS access_after=denied');
  console.log('TIDB_WRITE_SMOKE_PASS disposable_schema=true');
} catch (error) {
  // Driver and SQL errors can contain transport details. Emit no raw message.
  const code = typeof error?.code === 'string' && /^ER_[A-Z0-9_]+$/.test(error.code) ? error.code : 'CHECK_FAILED';
  if (stage === 'water_reliability_migration') {
    const sqlCode = Number(error?.errno) || Number(error?.code) || 0;
    console.error(`TIDB_WATER_MIGRATION_DIAGNOSTIC sql_code=${Number.isInteger(sqlCode) ? sqlCode : 0}`);
  }
  console.error(`TIDB_WRITE_SMOKE_STOP stage=${stage} step=${step} code=${code}`);
  process.exitCode = 1;
} finally {
  password = '';
  if (native && created) {
    try {
      await native.query('USE `dosebuddy`');
      await native.query(`DROP DATABASE \`${schema}\``);
      console.log('TIDB_DISPOSABLE_WRITE_SCHEMA_REMOVED');
    } catch {
      console.error('TIDB_DISPOSABLE_WRITE_CLEANUP_STOP');
      process.exitCode = 1;
    }
  }
  if (native) await native.end().catch(() => {});
}
