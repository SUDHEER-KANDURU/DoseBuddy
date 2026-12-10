import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createConnection } from "mysql2/promise";
import { disposableMysqlConfig, disposableMysqlUrl } from "./safe-db.ts";
import { dispatchEmergency, saveEmergencySettings } from "../../cloudflare-worker/emergency-sharing.ts";

const url = disposableMysqlUrl();
const config = disposableMysqlConfig();

test("emergency migration is repeatable and existing users remain opted out", { skip: !url }, async () => {
  assert.equal(config?.host, "127.0.0.1");
  assert.match(config?.database ?? "", /^dosebuddy_test(?:_emergency_[0-9]{8}_[a-f0-9]{8})?$/);
  const db = await createConnection({ ...config!, multipleStatements: true });
  let fixtureCreated = false;
  try {
    const [[identity]]: any = await db.query("SELECT DATABASE() AS db, @@port AS port");
    assert.equal(identity.db, config!.database);
    assert.equal(Number(identity.port), config!.port);
    const [[{ n }]]: any = await db.query("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE()");
    assert.equal(Number(n), 0, "refusing destructive fixtures unless explicitly disposable schema is empty");
    fixtureCreated = true;
    await db.query(`CREATE TABLE users(id BIGINT NOT NULL PRIMARY KEY);
      CREATE TABLE dose_occurrences(id BIGINT NOT NULL PRIMARY KEY);
      CREATE TABLE push_subscriptions(id INT NOT NULL PRIMARY KEY,user_id BIGINT NOT NULL,active TINYINT NOT NULL DEFAULT 1,subscription_data TEXT);`);
    await db.query("INSERT INTO users(id) VALUES (1),(2)");
    await db.query(await readFile(new URL("../../database-migrations-caregiver.sql", import.meta.url), "utf8"));
    const migration = await readFile(new URL("../../database-migrations-emergency.sql", import.meta.url), "utf8");
    await db.query(migration);
    await db.query(migration);
    const [tables]: any = await db.query(`SELECT table_name FROM information_schema.tables WHERE table_schema=DATABASE()
      AND table_name IN ('emergency_sharing_settings','emergency_events','emergency_delivery_attempts') ORDER BY table_name`);
    assert.equal(tables.length, 3);
    const [settings]: any = await db.query("SELECT * FROM emergency_sharing_settings");
    assert.equal(settings.length, 0, "existing users must have no implicit consent row");
    const [foreignKeys]: any = await db.query(`SELECT k.constraint_name AS constraint_name,r.delete_rule AS delete_rule FROM information_schema.key_column_usage k
      JOIN information_schema.referential_constraints r ON r.constraint_schema=k.constraint_schema AND r.constraint_name=k.constraint_name
      WHERE k.table_schema=DATABASE() AND k.table_name IN ('emergency_sharing_settings','emergency_events','emergency_delivery_attempts')
      AND k.referenced_table_name IS NOT NULL`);
    assert.equal(foreignKeys.length, 6);
    assert.equal(foreignKeys.find((row: any) => row.constraint_name === "fk_emergency_settings_relationship")?.delete_rule, "SET NULL");
    await db.query("INSERT INTO emergency_sharing_settings(user_id) VALUES (1)");
    const [[disabled]]: any = await db.query("SELECT auto_alerts_enabled,share_location FROM emergency_sharing_settings WHERE user_id=1");
    assert.equal(disabled.auto_alerts_enabled, 0);
    assert.equal(disabled.share_location, 0);
    await assert.rejects(db.query("UPDATE emergency_sharing_settings SET auto_alerts_enabled=2 WHERE user_id=1"));
    await db.query("INSERT INTO caregiver_relationships(patient_id,caregiver_user_id,patient_consent_at) VALUES (1,2,NOW(3))");
    const [[relation]]: any = await db.query("SELECT id FROM caregiver_relationships WHERE patient_id=1 AND caregiver_user_id=2");
    await db.query("INSERT INTO push_subscriptions(id,user_id,subscription_data) VALUES (8,2,'{}')");
    await db.query("UPDATE emergency_sharing_settings SET caregiver_relationship_id=? WHERE user_id=1", [relation.id]);
    const eventId = "00000000-0000-4000-8000-000000000001";
    await db.query("INSERT INTO emergency_events(id,user_id,conversation_id,relationship_id) VALUES (?,?,?,?)", [eventId, 1, "conversation-one", relation.id]);
    await assert.rejects(db.query("INSERT INTO emergency_events(id,user_id,conversation_id,relationship_id) VALUES (?,?,?,?)", ["00000000-0000-4000-8000-000000000002", 1, "conversation-one", relation.id]));
    await db.query("INSERT INTO emergency_delivery_attempts(event_id,subscription_id,outcome) VALUES (?,8,'CLAIMED')", [eventId]);
    await assert.rejects(db.query("INSERT INTO emergency_delivery_attempts(event_id,subscription_id,outcome) VALUES (?,8,'CLAIMED')", [eventId]));
    assert.equal(await saveEmergencySettings(db as any, 1, true, true, relation.id), true);
    const sent: any[] = [];
    const dispatch = { userId: 1, conversationId: "controlled-emergency", displayName: "Fixture Patient",
      location: { latitude: 12.5, longitude: 77.6 }, config: {},
      push: async (_subscription: any, payload: any) => { sent.push(payload); return { ok: true, status: 201 }; } };
    const delivered = await dispatchEmergency(db as any, dispatch);
    assert.equal(delivered.status, "PROVIDER_ACCEPTED");
    assert.equal(sent.length, 1, "one push request reaches the controlled provider stub");
    assert.match(sent[0].body, /Fixture Patient/);
    assert.match(sent[0].body, /maps\?q=12\.50000,77\.60000/);
    await dispatchEmergency(db as any, dispatch);
    assert.equal(sent.length, 1, "repeated emergency response must not send twice");
    const [[attempt]]: any = await db.query("SELECT outcome,provider_status FROM emergency_delivery_attempts WHERE event_id=?", [delivered.eventId]);
    assert.equal(attempt.outcome, "ACCEPTED");
    assert.equal(attempt.provider_status, 201);
    await db.query("DELETE FROM caregiver_relationships WHERE id=?", [relation.id]);
    const [[afterDelete]]: any = await db.query("SELECT caregiver_relationship_id FROM emergency_sharing_settings WHERE user_id=1");
    assert.equal(afterDelete.caregiver_relationship_id, null);
    const [[{ remaining }]]: any = await db.query("SELECT COUNT(*) AS remaining FROM emergency_events");
    assert.equal(Number(remaining), 0, "revoking the relationship removes event and delivery rows");
  } finally {
    if (fixtureCreated) await db.query(`SET FOREIGN_KEY_CHECKS=0;
      DROP TABLE IF EXISTS emergency_delivery_attempts,emergency_events,emergency_sharing_settings,caregiver_alert_attempts,caregiver_relationships,caregiver_invitations,push_subscriptions,dose_occurrences,users;
      SET FOREIGN_KEY_CHECKS=1`);
    await db.end();
  }
});
