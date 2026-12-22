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
} catch (error) {
  console.log(`TIDB_PRODUCTION_PUSH_CHECK_STOP reason=${/^[A-Z_]+$/.test(error?.message ?? '') ? error.message : 'CHECK_FAILED'}`);
  process.exitCode = 1;
} finally {
  if (db) try { await db.end(); } catch { /* Stateless client. */ }
}
