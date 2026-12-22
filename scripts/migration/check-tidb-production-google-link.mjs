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
  const [links] = await db.query("SELECT COUNT(*) AS n FROM auth_external_identities WHERE user_id=? AND provider='GOOGLE' AND LOWER(provider_email)=?", [accounts[0].id, email]);
  console.log(`TIDB_PRODUCTION_GOOGLE_LINK linked=${Number(links[0]?.n) === 1}`);
} catch (error) {
  console.log(`TIDB_PRODUCTION_GOOGLE_LINK_STOP reason=${/^[A-Z_]+$/.test(error?.message ?? '') ? error.message : 'CHECK_FAILED'}`);
  process.exitCode = 1;
} finally {
  if (db) try { await db.end(); } catch { /* Stateless client. */ }
}
