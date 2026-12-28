import { readFileSync } from 'node:fs';
import { createTidbDb } from '../../cloudflare-worker/tidb-db.ts';

const { email, password } = JSON.parse(readFileSync(0, 'utf8'));
let db;
try {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !password || /[\r\n]/.test(password))
    throw new Error('INVALID_INPUT');
  const url = new URL('mysql://gateway01.ap-northeast-1.prod.aws.tidbcloud.com:4000/dosebuddy');
  url.username = '2bXkmDryt4wPNNP.root';
  url.password = password;
  db = createTidbDb(url.toString());
  const [identity] = await db.query('SELECT DATABASE() AS name');
  if (identity[0]?.name !== 'dosebuddy') throw new Error('WRONG_DATABASE');
  const [accounts] = await db.query('SELECT id FROM users WHERE email=? LIMIT 1', [email]);
  if (accounts.length !== 1) throw new Error('ACCOUNT_NOT_FOUND');
  const id = Number(accounts[0].id);
  const [subs] = await db.query('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id=? AND active=1', [id]);
  const [tests] = await db.query("SELECT outcome,provider_status,attempted_at FROM push_delivery_attempts WHERE user_id=? AND event_type='TEST' ORDER BY attempted_at DESC,id DESC LIMIT 1", [id]);
  const [reminders] = await db.query("SELECT outcome,provider_status,attempted_at,event_id FROM push_delivery_attempts WHERE user_id=? AND event_type='REMINDER' ORDER BY attempted_at DESC,id DESC LIMIT 1", [id]);
  const [missed] = await db.query("SELECT outcome,provider_status,attempted_at FROM push_delivery_attempts WHERE user_id=? AND event_type='MISSED' ORDER BY attempted_at DESC,id DESC LIMIT 1", [id]);
  console.log(`TIDB_PRODUCTION_PUSH_STATUS active_subscriptions=${Number(subs[0]?.n) || 0} test_outcome=${tests[0]?.outcome ?? 'none'} test_provider_status=${Number(tests[0]?.provider_status) || 0} reminder_outcome=${reminders[0]?.outcome ?? 'none'} reminder_provider_status=${Number(reminders[0]?.provider_status) || 0} missed_outcome=${missed[0]?.outcome ?? 'none'}`);
  if (reminders.length) {
    const [duplicates] = await db.query("SELECT COUNT(*) AS n FROM push_delivery_attempts WHERE user_id=? AND event_id=? AND event_type='REMINDER'", [id, reminders[0].event_id]);
    console.log(`TIDB_PRODUCTION_REMINDER_LEDGER rows_for_latest_event=${Number(duplicates[0]?.n) || 0}`);
  }
  // Report only coarse device classes and outcomes. Never print push endpoints,
  // subscription keys, event IDs, medicine names, or notification contents.
  const [devices] = await db.query('SELECT id,active,subscription_data FROM push_subscriptions WHERE user_id=? ORDER BY id', [id]);
  const [recentEvents] = await db.query(`SELECT event_id,TIMESTAMPDIFF(MINUTE,MAX(attempted_at),UTC_TIMESTAMP(3)) AS age_minutes
    FROM push_delivery_attempts WHERE user_id=? AND event_type='REMINDER'
    GROUP BY event_id ORDER BY MAX(attempted_at) DESC LIMIT 3`, [id]);
  const [waterSlots] = await db.query(`SELECT local_date,local_time,TIMESTAMPDIFF(MINUTE,MAX(created_at),UTC_TIMESTAMP(3)) AS age_minutes
    FROM water_reminder_dispatches WHERE user_id=? GROUP BY local_date,local_time
    ORDER BY MAX(created_at) DESC LIMIT 1`, [id]);
  console.log(`TIDB_PRODUCTION_DEVICE_SUMMARY saved=${devices.length} active=${devices.filter(row => Number(row.active) === 1).length} recent_reminder_events=${recentEvents.length} water_slots=${waterSlots.length}`);
  for (let index = 0; index < recentEvents.length; index++) {
    const event = recentEvents[index];
    const [attempts] = await db.query(`SELECT subscription_id,outcome,provider_status,error_category,retry_count,
      dispatch_started_at IS NOT NULL AS dispatch_started,
      TIMESTAMPDIFF(SECOND,UTC_TIMESTAMP(3),next_attempt_at) AS retry_in_seconds
      FROM push_delivery_attempts WHERE user_id=? AND event_id=? AND event_type='REMINDER'`, [id, event.event_id]);
    const byDevice = new Map(attempts.map(row => [Number(row.subscription_id), row]));
    console.log(`TIDB_PRODUCTION_REMINDER_EVENT recent=${index + 1} age_minutes=${Math.max(0, Number(event.age_minutes) || 0)} attempted_devices=${attempts.length}`);
    for (let number = 0; number < devices.length; number++) {
      const device = devices[number];
      const attempt = byDevice.get(Number(device.id));
      if (Number(device.active) !== 1 && !attempt) continue;
      let label = 'Browser';
      try { label = JSON.parse(String(device.subscription_data || '{}')).dosebuddyDeviceLabel || label; } catch { /* Coarse fallback. */ }
      label = String(label).replace(/[^A-Za-z0-9]+/g, '_').slice(0, 32);
      console.log(`TIDB_PRODUCTION_REMINDER_DEVICE recent=${index + 1} device=${number + 1} label=${label} active=${Number(device.active) === 1} outcome=${attempt?.outcome || 'none'} provider_status=${Number(attempt?.provider_status) || 0} reason=${String(attempt?.error_category || 'none').replace(/[^a-zA-Z0-9-]/g, '')} retries=${Number(attempt?.retry_count) || 0} dispatch_started=${Number(attempt?.dispatch_started) === 1} retry_in_seconds=${attempt?.retry_in_seconds == null ? 'none' : Number(attempt.retry_in_seconds)}`);
    }
  }
  if (waterSlots.length) {
    const slot = waterSlots[0];
    const [dispatches] = await db.query(`SELECT subscription_id,outcome,provider_status,attempt_count
      FROM water_reminder_dispatches WHERE user_id=? AND local_date=? AND local_time=?`, [id, slot.local_date, slot.local_time]);
    const byDevice = new Map(dispatches.map(row => [Number(row.subscription_id), row]));
    console.log(`TIDB_PRODUCTION_WATER_EVENT age_minutes=${Math.max(0, Number(slot.age_minutes) || 0)} attempted_devices=${dispatches.length}`);
    for (let number = 0; number < devices.length; number++) {
      const device = devices[number];
      const dispatch = byDevice.get(Number(device.id));
      if (Number(device.active) !== 1 && !dispatch) continue;
      console.log(`TIDB_PRODUCTION_WATER_DEVICE device=${number + 1} active=${Number(device.active) === 1} outcome=${dispatch?.outcome || 'none'} provider_status=${Number(dispatch?.provider_status) || 0} attempts=${Number(dispatch?.attempt_count) || 0}`);
    }
  }
} catch (error) {
  console.log(`TIDB_PRODUCTION_PUSH_CHECK_STOP reason=${/^[A-Z_]+$/.test(error?.message ?? '') ? error.message : 'CHECK_FAILED'}`);
  process.exitCode = 1;
} finally {
  if (db) try { await db.end(); } catch { /* Stateless client. */ }
}
