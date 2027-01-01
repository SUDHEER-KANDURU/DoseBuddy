import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createConnection } from "mysql2/promise";
import { disposableMysqlConfig, disposableMysqlUrl } from "./safe-db.ts";
import { chatMessages, chatThreads, markChatRead, sendChatMessage } from "../../cloudflare-worker/relationship-chat.ts";

const url = disposableMysqlUrl();
const config = disposableMysqlConfig();

test("caregiver chat migration and shared authorized messages", { skip: !url }, async () => {
  assert.match(config?.database ?? "", /^dosebuddy_test_caregiver_[0-9]{8}_[a-f0-9]{8}$/);
  const db = await createConnection({ ...config!, multipleStatements: true });
  let fixtureCreated = false;
  try {
    const [[identity]]: any = await db.query("SELECT DATABASE() AS db, @@port AS port");
    assert.equal(identity.db, config!.database);
    assert.equal(Number(identity.port), 3306);
    const [[inventory]]: any = await db.query("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE()");
    assert.equal(Number(inventory.n), 0);
    fixtureCreated = true;
    await db.query(`CREATE TABLE users(id BIGINT NOT NULL PRIMARY KEY,name VARCHAR(100) NOT NULL);
      CREATE TABLE dose_occurrences(id BIGINT NOT NULL PRIMARY KEY);
      CREATE TABLE push_subscriptions(id INT NOT NULL PRIMARY KEY,user_id BIGINT NOT NULL)`);
    await db.query(await readFile(new URL("../../database-migrations-caregiver.sql", import.meta.url), "utf8"));
    const migration = await readFile(new URL("../../scripts/migration/caregiver-chat.sql", import.meta.url), "utf8");
    await db.query(migration);
    await db.query(migration);
    await db.query("INSERT INTO users(id,name) VALUES (1,'Patient'),(2,'Caregiver'),(3,'Other caregiver')");
    await db.query(`INSERT INTO caregiver_relationships(patient_id,caregiver_user_id,status,patient_consent_at)
      VALUES (1,2,'ACTIVE',UTC_TIMESTAMP(3)),(1,3,'ACTIVE',UTC_TIMESTAMP(3))`);
    const patientThreads = await chatThreads(db as any, 1);
    const caregiverThreads = await chatThreads(db as any, 2);
    assert.equal(patientThreads.length, 2);
    assert.equal(caregiverThreads.length, 1);
    const threadId = Number(caregiverThreads[0].relationshipId);
    const requestId = "d00d0000-0000-4000-8000-000000000001";
    const sent = await sendChatMessage(db as any, threadId, 1, requestId, "Please call me");
    assert.equal(sent?.body, "Please call me");
    assert.equal(sent?.clientMessageId, requestId);
    const duplicate = await sendChatMessage(db as any, threadId, 1, requestId, "Please call me");
    assert.equal(duplicate?.id, sent?.id);
    assert.equal((await chatThreads(db as any, 2))[0].unreadCount, 1);
    assert.deepEqual((await chatMessages(db as any, threadId, 2)).map((m: any) => m.body), ["Please call me"]);
    assert.equal(await markChatRead(db as any, threadId, 2), 1);
    assert.equal((await chatThreads(db as any, 2))[0].unreadCount, 0);
    const reply = await sendChatMessage(db as any, threadId, 2, "d00d0000-0000-4000-8000-000000000002", "I am here");
    assert.equal(reply?.body, "I am here");
    assert.deepEqual((await chatMessages(db as any, threadId, 1)).map((m: any) => m.body), ["Please call me", "I am here"]);
    assert.deepEqual((await chatMessages(db as any, threadId, 1, Number(sent!.id))).map((m: any) => m.body), ["I am here"]);
    assert.deepEqual((await chatMessages(db as any, threadId, 1, 0, Number(reply!.id))).map((m: any) => m.body), ["Please call me"]);
    assert.equal((await chatThreads(db as any, 3))[0].unreadCount, 0, "other caregiver cannot see the first relationship's messages");
    assert.equal(await sendChatMessage(db as any, threadId, 3, "d00d0000-0000-4000-8000-000000000003", "Intrusion"), null);
    assert.deepEqual(await chatMessages(db as any, threadId, 3), []);
    await db.query("UPDATE caregiver_relationships SET status='REVOKED' WHERE id=?", [threadId]);
    assert.deepEqual(await chatMessages(db as any, threadId, 2), []);
    assert.equal(await sendChatMessage(db as any, threadId, 2, "d00d0000-0000-4000-8000-000000000004", "After revocation"), null);
    assert.equal((await chatThreads(db as any, 2)).length, 0);
  } finally {
    if (fixtureCreated) await db.query("SET FOREIGN_KEY_CHECKS=0; DROP TABLE IF EXISTS caregiver_chat_messages,caregiver_alert_attempts,caregiver_relationships,caregiver_invitations,push_subscriptions,dose_occurrences,users; SET FOREIGN_KEY_CHECKS=1");
    await db.end();
  }
});
