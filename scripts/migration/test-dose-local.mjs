import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createConnection } from "mysql2/promise";

const password = process.env.DOSEBUDDY_LOCAL_MYSQL_PASSWORD;
if (!password) throw new Error("Enter the local MySQL password at the masked PowerShell prompt.");
// The existing integration allowlist accepts fresh caregiver-prefixed schemas.
// This runner uses one for the whole integration suite, including dose tests.
const schema = `dosebuddy_test_caregiver_${new Date().toISOString().slice(0, 10).replaceAll("-", "")}_${randomBytes(4).toString("hex")}`;
const schemaPattern = /^dosebuddy_test_caregiver_[0-9]{8}_[a-f0-9]{8}$/;
if (!schemaPattern.test(schema)) throw new Error("Disposable schema guard failed");
const db = await createConnection({ host: "127.0.0.1", port: 3306, user: "root", password, multipleStatements: false });
let created = false;
let expectedServerHost = "";
try {
  const [[server]] = await db.query("SELECT @@port AS port, @@hostname AS host, VERSION() AS version, DATABASE() AS db");
  if (Number(server.port) !== 3306 || server.db !== null ||
      String(server.host).toLowerCase() !== String(process.env.COMPUTERNAME || "").toLowerCase() ||
      !String(server.version).startsWith("8.")) throw new Error("Unexpected local MySQL target");
  expectedServerHost = String(server.host);
  const [existing] = await db.query("SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME=?", [schema]);
  if (existing.length) throw new Error("Generated schema already exists; refusing to reuse it");
  await db.query(`CREATE DATABASE \`${schema}\``);
  created = true;
  console.log(`LOCAL_PREFLIGHT_PASS host=127.0.0.1 port=3306 server=${server.host} schema=${schema}; newly created disposable schema`);
  const url = new URL("mysql://127.0.0.1:3306");
  url.username = "root";
  url.password = password;
  url.pathname = `/${schema}`;
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "--test", "--test-concurrency=1", "tests/integration/caregiver-migration.mysql.test.ts", "tests/integration/caregiver-chat.mysql.test.ts", "tests/integration/dose-concurrency.mysql.test.ts", "tests/integration/migration.mysql.test.ts"], {
    cwd: new URL("../../", import.meta.url), stdio: "inherit",
    env: { ...process.env, DOSEBUDDY_TEST_MYSQL_URL: url.href, DOSEBUDDY_TEST_MYSQL_DATABASE: schema }
  });
  if (result.error || result.status !== 0) throw result.error || new Error(`Dose integration tests failed (${result.status})`);
  console.log(`LOCAL_DOSE_MYSQL_PASS schema=${schema}`);
} finally {
  if (created) {
    const [[identity]] = await db.query("SELECT @@port AS port, @@hostname AS host, DATABASE() AS db");
    if (Number(identity.port) !== 3306 || identity.db !== null || String(identity.host) !== expectedServerHost || !schemaPattern.test(schema)) throw new Error("Refusing cleanup: local target identity changed");
    await db.query(`DROP DATABASE \`${schema}\``);
    console.log(`DISPOSABLE_SCHEMA_REMOVED ${schema}`);
  }
  await db.end();
}
