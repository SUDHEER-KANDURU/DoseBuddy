import { createTidbDb } from '../../cloudflare-worker/tidb-db.ts';

const password = (await new Promise((resolve, reject) => {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { raw += chunk; });
  process.stdin.on('end', () => resolve(raw.replace(/\r?\n$/, '')));
  process.stdin.on('error', reject);
}));

if (!password) {
  console.log('TIDB_SERVERLESS_STOP stage=input');
  process.exit(1);
}

const url = new URL('mysql://gateway01.ap-northeast-1.prod.aws.tidbcloud.com:4000/dosebuddy');
url.username = '2bXkmDryt4wPNNP.root';
url.password = password;
let db;
try {
  db = createTidbDb(url.toString());
  const [identity] = await db.query('SELECT DATABASE() AS database_name');
  const [tables] = await db.query("SELECT COUNT(*) AS table_count FROM information_schema.tables WHERE table_schema='dosebuddy' AND table_type='BASE TABLE'");
  const [users] = await db.query('SELECT COUNT(*) AS user_count FROM users');
  if (identity[0]?.database_name !== 'dosebuddy' || ![32, 33].includes(Number(tables[0]?.table_count))) {
    console.log('TIDB_SERVERLESS_STOP stage=schema');
    process.exitCode = 1;
  } else {
    console.log(`TIDB_SERVERLESS_CONNECTION_PASS database=dosebuddy tables=${Number(tables[0].table_count)} users=${Number(users[0].user_count)} mode=read_only`);
  }
} catch {
  // The driver error can include SQL or credential-bearing transport details.
  console.log('TIDB_SERVERLESS_STOP stage=connection');
  process.exitCode = 1;
} finally {
  if (db) try { await db.end(); } catch { /* No socket for stateless queries. */ }
}
