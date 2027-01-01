import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createConnection } from "mysql2/promise";
import { disposableMysqlConfig, disposableMysqlUrl } from "./safe-db.ts";
import { dispatchEmergency, saveEmergencySettings } from "../../cloudflare-worker/emergency-sharing.ts";
import { createEmergencyEvent, dispatchEmergencyEvent, emergencyEventForActor, updateEmergencyLocation, stopEmergencySharing, respondToEmergency } from "../../cloudflare-worker/emergency-workflow.ts";
import { applyEmergencyLocationAccuracy } from "../../scripts/migration/emergency-location-accuracy.mjs";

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
    await db.query(`CREATE TABLE users(id BIGINT NOT NULL PRIMARY KEY,name VARCHAR(100),email VARCHAR(254),phone VARCHAR(32));
      CREATE TABLE dose_occurrences(id BIGINT NOT NULL PRIMARY KEY);
      CREATE TABLE push_subscriptions(id INT NOT NULL PRIMARY KEY,user_id BIGINT NOT NULL,active TINYINT NOT NULL DEFAULT 1,subscription_data TEXT);`);
    await db.query("INSERT INTO users(id,name,email) VALUES (1,'Fixture Patient','patient@example.test'),(2,'Fixture Caregiver','caregiver2@example.test'),(3,'Second Caregiver','caregiver3@example.test')");
    await db.query(await readFile(new URL("../../database-migrations-caregiver.sql", import.meta.url), "utf8"));
    const migration = await readFile(new URL("../../database-migrations-emergency.sql", import.meta.url), "utf8");
    await db.query(migration);
    await db.query(migration);
    await db.query(await readFile(new URL("../../database-migrations-emergency-assistance.sql", import.meta.url), "utf8"));
    const retainedEventId = "00000000-0000-4000-8000-000000000099";
    await db.query("INSERT INTO emergency_events(id,user_id,conversation_id,relationship_id,status,sharing_expires_at) VALUES (?,1,'before-accuracy',NULL,'EXPIRED',UTC_TIMESTAMP(3))", [retainedEventId]);
    assert.deepEqual(await applyEmergencyLocationAccuracy(db), { applied: true });
    assert.deepEqual(await applyEmergencyLocationAccuracy(db), { applied: false });
    const [[existingEvent]]: any = await db.query("SELECT user_id,conversation_id FROM emergency_events WHERE id=?", [retainedEventId]);
    assert.deepEqual([Number(existingEvent.user_id), existingEvent.conversation_id], [1, "before-accuracy"]);
    const [tables]: any = await db.query(`SELECT table_name FROM information_schema.tables WHERE table_schema=DATABASE()
      AND table_name IN ('emergency_sharing_settings','emergency_events','emergency_delivery_attempts','emergency_email_attempts','emergency_caregiver_responses','emergency_medical_profiles') ORDER BY table_name`);
    assert.equal(tables.length, 6);
    const [columns]: any = await db.query("SELECT column_name FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='emergency_events' AND column_name IN ('trigger_source','status','share_location','latitude','longitude','accuracy_m','location_updated_at','sharing_expires_at','resolved_at')");
    assert.equal(columns.length, 9);
    const [[legacyState]]: any = await db.query("SELECT COUNT(*) AS n FROM emergency_events WHERE status='ACTIVE' AND sharing_expires_at IS NULL");
    assert.equal(Number(legacyState.n), 0);
    const [settings]: any = await db.query("SELECT * FROM emergency_sharing_settings");
    assert.equal(settings.length, 0, "existing users must have no implicit consent row");
    const [foreignKeys]: any = await db.query(`SELECT k.constraint_name AS constraint_name,r.delete_rule AS delete_rule FROM information_schema.key_column_usage k
      JOIN information_schema.referential_constraints r ON r.constraint_schema=k.constraint_schema AND r.constraint_name=k.constraint_name
      WHERE k.table_schema=DATABASE() AND k.table_name IN ('emergency_sharing_settings','emergency_events','emergency_delivery_attempts')
      AND k.referenced_table_name IS NOT NULL`);
    assert.equal(foreignKeys.length, 6);
    assert.equal(foreignKeys.find((row: any) => row.constraint_name === "fk_emergency_settings_relationship")?.delete_rule, "SET NULL");
    assert.equal(foreignKeys.find((row: any) => row.constraint_name === "fk_emergency_event_relationship")?.delete_rule, "SET NULL");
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
    assert.doesNotMatch(JSON.stringify(sent[0]), /12\.5|77\.6|maps\?q=/);
    await dispatchEmergency(db as any, dispatch);
    assert.equal(sent.length, 1, "repeated emergency response must not send twice");
    const [[attempt]]: any = await db.query("SELECT outcome,provider_status FROM emergency_delivery_attempts WHERE event_id=?", [delivered.eventId]);
    assert.equal(attempt.outcome, "ACCEPTED");
    assert.equal(attempt.provider_status, 201);
    await db.query("INSERT INTO caregiver_relationships(patient_id,caregiver_user_id,patient_consent_at) VALUES (1,3,NOW(3))");
    await db.query("INSERT INTO push_subscriptions(id,user_id,subscription_data) VALUES (9,3,'{}')");
    const manual = await createEmergencyEvent(db as any, 1, "b8bc8409-5c2e-474e-8215-2836a06d8c4e", "MANUAL", true);
    assert.equal(manual.status, "ACTIVE");
    const pushed: any[] = [], mailed: any[] = [];
    const multiple = { eventId: manual.event.id, patientId: 1, patientName: "Fixture Patient", frontendOrigin: "https://example.test", config: {},
      push: async (_subscription: any, payload: any) => { pushed.push(payload); return { ok: true, status: 201 }; },
      email: async (message: any) => { mailed.push(message); } };
    const result = await dispatchEmergencyEvent(db as any, multiple);
    assert.deepEqual([result.caregivers, result.pushAccepted, result.emailAccepted], [2, 2, 2]);
    await dispatchEmergencyEvent(db as any, multiple);
    assert.deepEqual([pushed.length, mailed.length], [2, 2], "one event cannot replay accepted alerts");
    assert.equal(await updateEmergencyLocation(db as any, manual.event.id, 1, { latitude: 12.5, longitude: 77.6, accuracyMeters: 28 }), true);
    assert.equal(Number((await emergencyEventForActor(db as any, manual.event.id, 3)).latitude), 12.5);
    assert.equal(Number((await emergencyEventForActor(db as any, manual.event.id, 3)).accuracyMeters), 28);
    assert.equal(await respondToEmergency(db as any, manual.event.id, 2, "ACKNOWLEDGED"), true);
    assert.equal((await emergencyEventForActor(db as any, manual.event.id, 1)).delivery.find((row: any) => Number(row.caregiverId) === 2).responseStatus, "ACKNOWLEDGED");
    assert.equal(await respondToEmergency(db as any, manual.event.id, 2, "RESPONDING"), true);
    assert.equal(await respondToEmergency(db as any, manual.event.id, 2, "ACKNOWLEDGED"), true);
    assert.equal((await emergencyEventForActor(db as any, manual.event.id, 1)).delivery.find((row: any) => Number(row.caregiverId) === 2).responseStatus, "RESPONDING", "a later acknowledge cannot downgrade a response");
    await db.query("UPDATE caregiver_relationships SET status='REVOKED' WHERE patient_id=1 AND caregiver_user_id=3");
    assert.equal(await respondToEmergency(db as any, manual.event.id, 3, "ACKNOWLEDGED"), false);
    assert.equal(await emergencyEventForActor(db as any, manual.event.id, 3), null);
    assert.equal(await stopEmergencySharing(db as any, manual.event.id, 1), true);
    assert.equal((await emergencyEventForActor(db as any, manual.event.id, 1)).latitude, null);
    await db.query("DELETE FROM caregiver_relationships WHERE id=?", [relation.id]);
    const [[afterDelete]]: any = await db.query("SELECT caregiver_relationship_id FROM emergency_sharing_settings WHERE user_id=1");
    assert.equal(afterDelete.caregiver_relationship_id, null);
    const [[{ remaining }]]: any = await db.query("SELECT COUNT(*) AS remaining FROM emergency_events");
    assert.equal(Number(remaining), 4, "revoking one relationship preserves patient-owned emergency history");
    const [[retained]]: any = await db.query("SELECT relationship_id FROM emergency_events WHERE id=?", [manual.event.id]);
    assert.equal(retained.relationship_id, null);
  } finally {
    if (fixtureCreated) await db.query(`SET FOREIGN_KEY_CHECKS=0;
      DROP TABLE IF EXISTS emergency_medical_profiles,emergency_caregiver_responses,emergency_email_attempts,emergency_delivery_attempts,emergency_events,emergency_sharing_settings,caregiver_alert_attempts,caregiver_relationships,caregiver_invitations,push_subscriptions,dose_occurrences,users;
      SET FOREIGN_KEY_CHECKS=1`);
    await db.end();
  }
});
