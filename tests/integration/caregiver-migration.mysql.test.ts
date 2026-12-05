import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createConnection } from "mysql2/promise";
import { disposableMysqlConfig, disposableMysqlUrl } from "./safe-db.ts";

const url = disposableMysqlUrl();
const config = disposableMysqlConfig();
const cleanup = `SET FOREIGN_KEY_CHECKS=0;
  DROP TABLE IF EXISTS caregiver_alert_attempts,caregiver_relationships,caregiver_invitations,push_subscriptions,dose_occurrences,users;
  SET FOREIGN_KEY_CHECKS=1`;

test("caregiver migration applies twice with expected indexes and foreign-key delete rules", { skip: !url }, async () => {
  assert.equal(config?.host, "127.0.0.1");
  assert.match(config?.database ?? "", /^dosebuddy_test(?:_caregiver_[0-9]{8}_[a-f0-9]{8})?$/);
  const db = await createConnection({ ...config!, multipleStatements: true });
  let fixtureCreated = false;
  try {
    const [[identity]]: any = await db.query("SELECT DATABASE() AS db, @@port AS port");
    assert.equal(identity.db, config!.database, "migration fixture target must be the explicitly disposable test schema");
    assert.equal(Number(identity.port), config!.port);
    const [[{ table_count }]]: any = await db.query("SELECT COUNT(*) AS table_count FROM information_schema.tables WHERE table_schema=DATABASE()");
    assert.equal(Number(table_count), 0, "refusing fixture writes unless the disposable schema is empty");
    fixtureCreated = true;

    await db.query(`CREATE TABLE users(id BIGINT NOT NULL PRIMARY KEY);
      CREATE TABLE dose_occurrences(id BIGINT NOT NULL PRIMARY KEY);
      CREATE TABLE push_subscriptions(id INT NOT NULL PRIMARY KEY,user_id BIGINT NOT NULL)`);
    const migration = await readFile(new URL("../../database-migrations-caregiver.sql", import.meta.url), "utf8");
    await db.query(migration);
    await db.query(migration);

    const [tables]: any = await db.query(`SELECT table_name AS table_name FROM information_schema.tables WHERE table_schema=DATABASE()
      AND table_name IN ('caregiver_invitations','caregiver_relationships','caregiver_alert_attempts') ORDER BY table_name`);
    assert.deepEqual(tables.map((row: any) => row.table_name), ["caregiver_alert_attempts", "caregiver_invitations", "caregiver_relationships"]);
    const [indexes]: any = await db.query(`SELECT table_name AS table_name,index_name AS index_name FROM information_schema.statistics WHERE table_schema=DATABASE()
      AND ((table_name='caregiver_invitations' AND index_name IN ('idx_caregiver_invite_email_status','idx_caregiver_invite_patient','uq_caregiver_pending_invite'))
        OR (table_name='caregiver_relationships' AND index_name IN ('uq_caregiver_relationship','idx_caregiver_relationship_active','idx_patient_relationship_active'))
        OR (table_name='caregiver_alert_attempts' AND index_name IN ('uq_caregiver_alert_dedupe','idx_caregiver_alert_retry')))
      GROUP BY table_name,index_name ORDER BY table_name,index_name`);
    assert.equal(indexes.length, 8, "all migration indexes must exist once after the repeat run");
    const [fks]: any = await db.query(`SELECT k.table_name AS table_name,k.constraint_name AS constraint_name,k.referenced_table_name AS referenced_table_name,r.delete_rule AS delete_rule
      FROM information_schema.key_column_usage k JOIN information_schema.referential_constraints r
        ON r.constraint_schema=k.constraint_schema AND r.constraint_name=k.constraint_name
      WHERE k.table_schema=DATABASE() AND k.table_name LIKE 'caregiver_%' AND k.referenced_table_name IS NOT NULL
      ORDER BY k.table_name,k.constraint_name`);
    assert.equal(fks.length, 6);
    assert.equal(fks.find((row: any) => row.constraint_name === "fk_caregiver_alert_occurrence")?.delete_rule, "SET NULL");
    assert.equal(fks.filter((row: any) => row.table_name !== "caregiver_alert_attempts").every((row: any) => row.delete_rule === "CASCADE"), true);
    const [columns]: any = await db.query(`SELECT table_name AS table_name,column_name AS column_name FROM information_schema.columns WHERE table_schema=DATABASE()
      AND ((table_name='caregiver_invitations' AND column_name='pending_slot')
        OR (table_name='caregiver_relationships' AND column_name='chatbot_consent_at')
        OR (table_name='caregiver_alert_attempts' AND column_name IN ('event_key','outcome','attempt_count')))
      ORDER BY table_name,column_name`);
    assert.equal(columns.length, 5);
  } finally {
    if (fixtureCreated) await db.query(cleanup);
    await db.end();
  }
});
