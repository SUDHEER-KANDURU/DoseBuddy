import test from "node:test";
import assert from "node:assert/strict";
import { dispatchEmergency, emergencyPayload, emergencySettings, saveEmergencySettings } from "../cloudflare-worker/emergency-sharing.ts";

class EmergencyDb {
  enabled = false;
  shareLocation = false;
  relationshipId: number | null = null;
  active = true;
  subscriptions: any[] = [{ id: 8, subscription_data: JSON.stringify({ endpoint: "https://push.example.test", keys: { p256dh: "x", auth: "x" } }) }];
  events = new Map<string, any>();
  attempts = new Map<string, { outcome: string; count: number }>();
  async beginTransaction() {}
  async commit() {}
  async rollback() {}
  async query(sql: string, values: any[] = []): Promise<any> {
    if (sql.includes("FROM emergency_sharing_settings s WHERE")) return [[this.relationshipId === null ? null : { enabled: this.active ? Number(this.enabled) : 0, shareLocation: Number(this.shareLocation) }].filter(Boolean), []];
    if (sql.includes("SELECT id FROM caregiver_relationships")) return [[this.active && Number(values[0]) === 4 && Number(values[1]) === 1 ? { id: 4 } : null].filter(Boolean), []];
    if (sql.includes("INSERT INTO emergency_sharing_settings")) { this.relationshipId = values[1]; this.enabled = Boolean(values[2]); this.shareLocation = Boolean(values[3]); return [{ affectedRows: 1 }, []]; }
    if (sql.includes("FROM emergency_sharing_settings s JOIN caregiver_relationships r") && !sql.includes("FOR UPDATE")) return [[this.enabled && this.active && Number(values[0]) === 1 ? { shareLocation: Number(this.shareLocation), relationshipId: 4, caregiverId: 2 } : null].filter(Boolean), []];
    if (sql.includes("INSERT IGNORE INTO emergency_events")) { const key = `${values[1]}:${values[2]}`; if (!this.events.has(key)) this.events.set(key, { id: values[0], relationship_id: values[3], created_at: new Date("2026-12-09T12:00:00Z") }); return [{ affectedRows: 1 }, []]; }
    if (sql.includes("FROM emergency_events WHERE")) return [[this.events.get(`${values[0]}:${values[1]}`)].filter(Boolean), []];
    if (sql.includes("FROM push_subscriptions WHERE")) return [this.subscriptions, []];
    if (sql.includes("INSERT IGNORE INTO emergency_delivery_attempts")) { const key = `${values[0]}:${values[1]}`; if (this.attempts.has(key)) return [{ affectedRows: 0 }, []]; this.attempts.set(key, { outcome: "CLAIMED", count: 1 }); return [{ affectedRows: 1 }, []]; }
    if (sql.includes("SELECT outcome FROM emergency_delivery_attempts WHERE event_id=?")) return [[...this.attempts.entries()].filter(([key]) => key.startsWith(`${values[0]}:`)).map(([, row]) => ({ outcome: row.outcome })), []];
    if (sql.includes("SET outcome='CLAIMED',attempt_count")) { const row = this.attempts.get(`${values[0]}:${values[1]}`); if (!row || !["RETRY", "FAILED"].includes(row.outcome) || row.count >= 3) return [{ affectedRows: 0 }, []]; row.outcome = "CLAIMED"; row.count++; return [{ affectedRows: 1 }, []]; }
    if (sql.includes("FOR UPDATE")) return [[this.enabled && this.active && Number(values[0]) === 1 ? { share_location: Number(this.shareLocation) } : null].filter(Boolean), []];
    if (sql.includes("SET dispatch_started_at")) return [{ affectedRows: 1 }, []];
    if (sql.includes("UPDATE emergency_delivery_attempts SET outcome=?")) { this.attempts.get(`${values[values.length-2]}:${values[values.length-1]}`)!.outcome = values[0]; return [{ affectedRows: 1 }, []]; }
    if (sql.includes("UPDATE emergency_delivery_attempts SET outcome='FAILED'")) return [{ affectedRows: 1 }, []];
    if (sql.includes("UPDATE push_subscriptions")) return [{ affectedRows: 1 }, []];
    throw new Error(`Unexpected query: ${sql.slice(0, 60)}`);
  }
}

test("emergency consent defaults off and requires a patient-owned approved caregiver", async () => {
  const db = new EmergencyDb();
  assert.equal((await emergencySettings(db as any, 1)).enabled, 0);
  assert.equal(await saveEmergencySettings(db as any, 1, true, false, 5), false);
  assert.equal(await saveEmergencySettings(db as any, 2, true, false, 4), false);
  assert.equal(await saveEmergencySettings(db as any, 1, true, true, 4), true);
  assert.equal((await emergencySettings(db as any, 1)).enabled, 1);
  assert.equal(await saveEmergencySettings(db as any, 1, false, true, 4), true);
  assert.equal((await emergencySettings(db as any, 1)).shareLocation, 1);
  assert.equal(await saveEmergencySettings(db as any, 1, false, false, null), true);
  assert.equal((await emergencySettings(db as any, 1)).enabled, 0);
});

test("approved consent sends once, strips location without consent, and does not expose chat text", async () => {
  const db = new EmergencyDb();
  await saveEmergencySettings(db as any, 1, true, false, 4);
  const sent: any[] = [];
  const input = { userId: 1, conversationId: "c1", displayName: "Patient", location: { latitude: 12.5, longitude: 77.6 }, config: {}, push: async (_: any, payload: any) => { sent.push(payload); return { ok: true, status: 201 }; } };
  const first = await dispatchEmergency(db as any, input);
  assert.equal(first.status, "PROVIDER_ACCEPTED");
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0].body, /maps|chat|medical history/i);
  await dispatchEmergency(db as any, input);
  assert.equal(sent.length, 1, "same conversation must not send twice");
  assert.equal((await dispatchEmergency(db as any, { ...input, userId: 2 })).status, "DISABLED");
});

test("enabled location never appears in a push payload", async () => {
  const db = new EmergencyDb();
  await saveEmergencySettings(db as any, 1, true, true, 4);
  const sent: any[] = [];
  await dispatchEmergency(db as any, { userId: 1, conversationId: "c2", displayName: "Patient", location: { latitude: 12.5, longitude: 77.6 }, config: {}, push: async (_: any, p: any) => { sent.push(p); return { ok: true }; } });
  assert.doesNotMatch(JSON.stringify(sent[0]), /12\.5|77\.6|maps\?q=/);
  db.active = false;
  assert.equal((await dispatchEmergency(db as any, { userId: 1, conversationId: "c3", displayName: "Patient", config: {} })).status, "DISABLED");
  assert.equal((await emergencySettings(db as any, 1)).enabled, 0);
  assert.equal(emergencyPayload("id", "Patient", "time").body.includes("maps"), false);
});

test("provider failure is recorded and can be retried; uncertain outcomes are held", async () => {
  const db = new EmergencyDb();
  await saveEmergencySettings(db as any, 1, true, false, 4);
  let sends = 0;
  const input = { userId: 1, conversationId: "c4", displayName: "Patient", config: {}, push: async () => { sends++; return sends === 1 ? { ok: false, status: 503, retryable: true } : { ok: true, status: 201 }; } };
  assert.equal((await dispatchEmergency(db as any, input)).status, "FAILED");
  assert.equal((await dispatchEmergency(db as any, { ...input, forceRetry: true })).status, "PROVIDER_ACCEPTED");
  assert.equal(sends, 2);
  await dispatchEmergency(db as any, { ...input, forceRetry: true });
  assert.equal(sends, 2);
  const uncertainDb = new EmergencyDb();
  await saveEmergencySettings(uncertainDb as any, 1, true, false, 4);
  let attempts = 0;
  const uncertain = { ...input, conversationId: "c5", push: async () => { attempts++; throw new Error("network result unknown"); } };
  assert.equal((await dispatchEmergency(uncertainDb as any, uncertain)).status, "UNCERTAIN");
  await dispatchEmergency(uncertainDb as any, { ...uncertain, forceRetry: true });
  assert.equal(attempts, 1);
});

test("no subscription records an event without falsely claiming delivery", async () => {
  const db = new EmergencyDb(); db.subscriptions = [];
  await saveEmergencySettings(db as any, 1, true, false, 4);
  const result = await dispatchEmergency(db as any, { userId: 1, conversationId: "c6", displayName: "Patient", config: {} });
  assert.equal(result.status, "NO_SUBSCRIPTION");
  assert.equal(result.acceptedSubscriptions, 0);
  assert.ok(result.eventId);
});

test("missing push credentials fail before dispatch and remain safely retryable", async () => {
  const db = new EmergencyDb();
  await saveEmergencySettings(db as any, 1, true, false, 4);
  let sends = 0;
  const base = { userId: 1, conversationId: "c7", displayName: "Patient" };
  const first = await dispatchEmergency(db as any, { ...base, config: () => { throw new Error("missing VAPID"); }, push: async () => { sends++; return { ok: true }; } });
  assert.equal(first.status, "FAILED");
  assert.equal(sends, 0);
  const retry = await dispatchEmergency(db as any, { ...base, config: {}, forceRetry: true, push: async () => { sends++; return { ok: true }; } });
  assert.equal(retry.status, "PROVIDER_ACCEPTED");
  assert.equal(sends, 1);
});
