import test from "node:test";
import assert from "node:assert/strict";
import { createEmergencyEvent, dispatchEmergencyEvent, emergencyEventForActor, updateEmergencyLocation,
  stopEmergencySharing, resolveEmergencyEvent, expireEmergencyLocations, respondToEmergency, emergencyRequestIdForConversation, emergencyUtcIso } from "../cloudflare-worker/emergency-workflow.ts";

const REQUEST_ID = "b8bc8409-5c2e-474e-8215-2836a06d8c4e";
class EmergencyMemoryDb {
  event: any = null;
  active = new Set([2, 3]);
  settings = { auto_alerts_enabled: 1, share_location: 1, consent_created_at: new Date(), consent_version: 1 };
  push = new Map<number, string>();
  email = new Map<number, string>();
  responses = new Map<number, string>();
  async query(sql: string, values: any[] = []): Promise<any> {
    if (sql.includes("FROM emergency_sharing_settings WHERE")) return [[this.settings], []];
    if (sql.includes("SELECT id FROM caregiver_relationships WHERE patient_id=?") && sql.includes("ORDER BY")) return [[...this.active].slice(0, 1).map(id => ({ id: id + 10 })), []];
    if (sql.includes("INSERT IGNORE INTO emergency_events")) {
      if (!this.event) this.event = { id: values[0], patientId: values[1], conversationId: values[2], relationship_id: values[3],
        status: "ACTIVE", shareLocation: values[5], sharingExpiresAt: new Date(Date.now() + 3600000), created_at: new Date() };
      return [{ affectedRows: 1 }, []];
    }
    if (sql.includes("FROM emergency_events WHERE user_id=? AND conversation_id=?")) return [[this.event], []];
    if (sql.includes("DATE_FORMAT(created_at") && sql.includes("FROM emergency_events WHERE id=?")) return [[this.event && values[0] === this.event.id && values[1] === 1 ? { id: this.event.id, status: this.event.status, created_at: this.event.created_at,
      share_location: this.event.shareLocation, latitude: this.event.latitude, longitude: this.event.longitude, accuracy_m: this.event.accuracyMeters,
      location_updated_at: this.event.locationUpdatedAt, sharing_expires_at: this.event.sharingExpiresAt } : null].filter(Boolean), []];
    if (sql.includes("FROM caregiver_relationships r JOIN users u")) return [[...this.active].map(id => ({ relationshipId: id + 10, caregiverId: id, name: `Caregiver ${id}`, email: `caregiver${id}@example.test` })), []];
    if (sql.includes("FROM push_subscriptions")) return [[{ id: values[0] + 100, subscription_data: JSON.stringify({ endpoint: "https://push.example.test", keys: { p256dh: "a", auth: "b" } }) }], []];
    if (sql.includes("INSERT IGNORE INTO emergency_delivery_attempts")) { const key = values[1]; if (this.push.has(key)) return [{ affectedRows: 0 }, []]; this.push.set(key, "CLAIMED"); return [{ affectedRows: 1 }, []]; }
    if (sql.includes("INSERT IGNORE INTO emergency_email_attempts")) { const key = values[1]; if (this.email.has(key)) return [{ affectedRows: 0 }, []]; this.email.set(key, "CLAIMED"); return [{ affectedRows: 1 }, []]; }
    if (sql.includes("SET outcome='CLAIMED',attempt_count")) return [{ affectedRows: 0 }, []];
    if (sql.includes("SELECT id FROM caregiver_relationships WHERE id=?")) return [[this.active.has(values[2]) ? { id: values[0] } : null].filter(Boolean), []];
    if (sql.includes("UPDATE emergency_delivery_attempts SET outcome=?")) { this.push.set(values.at(-1), values[0]); return [{ affectedRows: 1 }, []]; }
    if (sql.includes("UPDATE emergency_email_attempts SET outcome=?")) { this.email.set(values.at(-1), values[0]); return [{ affectedRows: 1 }, []]; }
    if (sql.includes("UPDATE emergency_delivery_attempts SET") || sql.includes("UPDATE emergency_email_attempts SET")) return [{ affectedRows: 1 }, []];
    if (sql.includes("FROM emergency_events e JOIN users u")) return [[this.event && values[0] === this.event.id ? { ...this.event, patientName: "Patient", patientPhone: "+911234567890", acknowledgedCount: this.responses.size,
      latitude: this.event.latitude ?? null, longitude: this.event.longitude ?? null, locationNote: this.event.locationNote ?? null,
      locationUpdatedAt: this.event.locationUpdatedAt ?? null, accuracyMeters: this.event.accuracyMeters ?? null } : null].filter(Boolean), []];
    if (sql.includes("SELECT id FROM caregiver_relationships WHERE patient_id=?")) return [[this.active.has(values[1]) ? { id: 12 } : null].filter(Boolean), []];
    if (sql.includes("FROM emergency_medical_profiles")) return [[{ allergies: "fixture" }], []];
    if (sql.includes("UPDATE emergency_events SET latitude=COALESCE")) { if (this.event?.status !== "ACTIVE" || !this.event.shareLocation || values.at(-1) !== 1) return [{ affectedRows: 0 }, []];
      this.event.latitude = values[0] ?? this.event.latitude; this.event.longitude = values[1] ?? this.event.longitude;
      if (sql.includes("accuracy_m") && values[2] != null) this.event.accuracyMeters = values[3];
      this.event.locationNote = values[sql.includes("accuracy_m") ? 4 : 2] ?? this.event.locationNote;
      if (values[sql.includes("accuracy_m") ? 5 : 3] != null) this.event.locationUpdatedAt = new Date(); return [{ affectedRows: 1 }, []]; }
    if (sql.includes("UPDATE emergency_events SET share_location=0")) { this.event.shareLocation = 0; this.event.latitude = null; this.event.longitude = null; this.event.accuracyMeters = null; return [{ affectedRows: 1 }, []]; }
    if (sql.includes("SELECT e.id FROM emergency_events e JOIN caregiver_relationships")) return [[this.active.has(values[0]) ? { id: this.event.id } : null].filter(Boolean), []];
    if (sql.includes("INSERT INTO emergency_caregiver_responses")) { this.responses.set(values[1], values[2]); return [{ affectedRows: 1 }, []]; }
    throw new Error(`Unexpected emergency query: ${sql.slice(0, 70)}`);
  }
}

test("manual event is idempotent and alerts every approved caregiver once per channel", async () => {
  const db = new EmergencyMemoryDb();
  const first = await createEmergencyEvent(db as any, 1, REQUEST_ID, "MANUAL", true);
  const second = await createEmergencyEvent(db as any, 1, REQUEST_ID, "MANUAL", true);
  assert.equal(first.event.id, second.event.id);
  const pushed: any[] = [], mailed: any[] = [];
  const input = { eventId: first.event.id, patientId: 1, patientName: "Patient", frontendOrigin: "https://dosebuddy.example.test", config: {},
    push: async (_subscription: any, payload: any) => { pushed.push(payload); return { ok: true, status: 201 }; },
    email: async (message: any) => { mailed.push(message); } };
  const result = await dispatchEmergencyEvent(db as any, input);
  assert.deepEqual([result.caregivers, result.pushAccepted, result.emailAccepted], [2, 2, 2]);
  await dispatchEmergencyEvent(db as any, input);
  assert.deepEqual([pushed.length, mailed.length], [2, 2]);
  assert.ok(mailed.every(message => message.text.includes("https://dosebuddy.example.test/?emergency=")));
  assert.ok(pushed.every(payload => !JSON.stringify(payload).includes("12.5")));
});

test("email failure does not block the other caregiver or push", async () => {
  const db = new EmergencyMemoryDb();
  const created = await createEmergencyEvent(db as any, 1, REQUEST_ID, "MANUAL", false);
  let pushes = 0, emails = 0;
  const result = await dispatchEmergencyEvent(db as any, { eventId: created.event.id, patientId: 1, patientName: "Patient", frontendOrigin: "https://dosebuddy.example.test", config: {},
    push: async () => { pushes++; return { ok: true, status: 201 }; }, email: async () => { emails++; if (emails === 1) throw new Error("unknown provider result"); } });
  assert.deepEqual([pushes, emails, result.pushAccepted, result.emailAccepted, result.emailUncertain], [2, 2, 2, 1, 1]);
});

test("available location and accuracy are announced through secure event links", async () => {
  const db = new EmergencyMemoryDb();
  const created = await createEmergencyEvent(db as any, 1, REQUEST_ID, "MANUAL", true);
  await updateEmergencyLocation(db as any, created.event.id, 1, { latitude: 12.5, longitude: 77.6, accuracyMeters: 35 });
  const pushed: any[] = [], mailed: any[] = [];
  await dispatchEmergencyEvent(db as any, { eventId: created.event.id, patientId: 1, patientName: "Patient", frontendOrigin: "https://dosebuddy.example.test", config: {},
    push: async (_subscription: any, payload: any) => { pushed.push(payload); return { ok: true }; },
    email: async (message: any) => { mailed.push(message); } });
  assert.match(pushed[0].body, /Location available in DoseBuddy \(accuracy ±35 m\)/);
  assert.match(mailed[0].text, /Location recorded.*accuracy ±35 m/);
  assert.doesNotMatch(JSON.stringify([...pushed, ...mailed]), /12\.5|77\.6/);
});

test("late location appears on the authorized event without repeating the emergency alert", async () => {
  const db = new EmergencyMemoryDb();
  const created = await createEmergencyEvent(db as any, 1, REQUEST_ID, "MANUAL", true);
  const pushed: any[] = [];
  const input = { eventId: created.event.id, patientId: 1, patientName: "Patient", frontendOrigin: "https://dosebuddy.example.test", config: {},
    push: async (_subscription: any, payload: any) => { pushed.push(payload); return { ok: true, status: 201 }; } };
  await dispatchEmergencyEvent(db as any, input);
  assert.equal(pushed.length, 2);
  assert.ok(pushed.every(payload => !payload.body.includes("Location available")));
  assert.equal(await updateEmergencyLocation(db as any, created.event.id, 1, { latitude: 12.5, longitude: 77.6 }), true);
  const caregiverView = await emergencyEventForActor(db as any, created.event.id, 2);
  assert.equal(caregiverView.latitude, 12.5);
  assert.ok(caregiverView.locationUpdatedAt);
  await dispatchEmergencyEvent(db as any, input);
  assert.equal(pushed.length, 2, "location updates do not replay emergency notifications");
});

test("push uncertainty does not block caregiver email or another caregiver", async () => {
  const db = new EmergencyMemoryDb();
  const created = await createEmergencyEvent(db as any, 1, REQUEST_ID, "MANUAL", false);
  let pushes = 0, emails = 0;
  const result = await dispatchEmergencyEvent(db as any, { eventId: created.event.id, patientId: 1,
    patientName: "Patient", frontendOrigin: "https://dosebuddy.example.test", config: {},
    push: async () => { pushes++; if (pushes === 1) throw new Error("provider response unavailable"); return { ok: true, status: 201 }; },
    email: async () => { emails++; } });
  assert.deepEqual([pushes, emails, result.pushAccepted, result.pushUncertain, result.emailAccepted], [2, 2, 1, 1, 2]);
  await dispatchEmergencyEvent(db as any, { eventId: created.event.id, patientId: 1,
    patientName: "Patient", frontendOrigin: "https://dosebuddy.example.test", config: {},
    push: async () => { pushes++; return { ok: true, status: 201 }; }, email: async () => { emails++; } });
  assert.deepEqual([pushes, emails], [2, 2], "an uncertain provider result cannot cause a duplicate burst");
});

test("revocation blocks event read and acknowledgment; location expires or stops without coordinates in alerts", async () => {
  const db = new EmergencyMemoryDb();
  const created = await createEmergencyEvent(db as any, 1, REQUEST_ID, "MANUAL", true);
  const id = created.event.id;
  assert.equal(await updateEmergencyLocation(db as any, id, 1, { latitude: 12.5, longitude: 77.6 }), true);
  assert.equal((await emergencyEventForActor(db as any, id, 2)).latitude, 12.5);
  assert.equal(await emergencyEventForActor(db as any, id, 9), null);
  assert.equal(await updateEmergencyLocation(db as any, id, 9, { latitude: 19, longitude: 72 }), false);
  assert.equal(await respondToEmergency(db as any, id, 2, "ACKNOWLEDGED"), true);
  db.active.delete(2);
  assert.equal(await emergencyEventForActor(db as any, id, 2), null);
  assert.equal(await respondToEmergency(db as any, id, 2, "RESPONDING"), false);
  assert.equal(await stopEmergencySharing(db as any, id, 1), true);
  assert.equal((await emergencyEventForActor(db as any, id, 3)).latitude, null);
});

test("conversation request identity is stable and patient scoped", async () => {
  const id = await emergencyRequestIdForConversation(1, "chat-one");
  assert.equal(id, await emergencyRequestIdForConversation(1, "chat-one"));
  assert.notEqual(id, await emergencyRequestIdForConversation(2, "chat-one"));
});

test("TiDB datetime strings are explicitly returned as UTC instants", () => {
  assert.equal(emergencyUtcIso("2026-12-30 09:30:00.000"), "2026-12-30T09:30:00.000Z");
  assert.equal(emergencyUtcIso(null), null);
});

test("automatic alerts require prior setup and an approved caregiver; manual calling proceeds without one", async () => {
  const db = new EmergencyMemoryDb(); db.settings.auto_alerts_enabled = 0; db.active.clear();
  assert.equal((await createEmergencyEvent(db as any, 1, REQUEST_ID, "AI", false)).status, "DISABLED");
  assert.equal(db.event, null);
  const manual = await createEmergencyEvent(db as any, 1, REQUEST_ID, "MANUAL", false);
  assert.equal(manual.event.relationship_id, null);
  const result = await dispatchEmergencyEvent(db as any, { eventId: manual.event.id, patientId: 1, patientName: "Patient", frontendOrigin: "https://dosebuddy.example.test", config: {}, push: async () => { throw new Error("Unexpected push"); } });
  assert.equal(result.status, "NO_CAREGIVER");
});

test("approved caregiver receives preconfigured automatic location without an emergency prompt", async () => {
  const db = new EmergencyMemoryDb();
  const created = await createEmergencyEvent(db as any, 1, REQUEST_ID, "AI", true);
  assert.equal(created.event.shareLocation, 1);
  assert.equal(await updateEmergencyLocation(db as any, created.event.id, 1, { latitude: 12.5, longitude: 77.6, accuracyMeters: 24.5 }), true);
  assert.equal(await updateEmergencyLocation(db as any, created.event.id, 1, undefined, "Building 2"), true);
  assert.equal((await emergencyEventForActor(db as any, created.event.id, 2)).latitude, 12.5);
  assert.equal((await emergencyEventForActor(db as any, created.event.id, 2)).accuracyMeters, 24.5);
});

test("location setup off keeps hospital discovery possible without sharing coordinates", async () => {
  const db = new EmergencyMemoryDb(); db.settings.share_location = 0;
  const created = await createEmergencyEvent(db as any, 1, REQUEST_ID, "MANUAL", true);
  assert.equal(created.event.shareLocation, 0);
  assert.equal(await updateEmergencyLocation(db as any, created.event.id, 1, { latitude: 12.5, longitude: 77.6 }), false);
});

test("emergency location and dispatch work before the optional accuracy migration", async () => {
  class LegacyAccuracyDb extends EmergencyMemoryDb {
    async query(sql: string, values: any[] = []): Promise<any> {
      if (/(?<!AS )\baccuracy_m\b/i.test(sql)) throw Object.assign(new Error("Unknown column 'accuracy_m' in 'field list'"), { code: "ER_BAD_FIELD_ERROR", errno: 1054 });
      if (sql.includes("UPDATE emergency_events SET status='RESOLVED'")) { this.event.status = "RESOLVED"; return [{ affectedRows: 1 }, []]; }
      return super.query(sql, values);
    }
  }
  const db = new LegacyAccuracyDb();
  const created = await createEmergencyEvent(db as any, 1, REQUEST_ID, "MANUAL", true);
  assert.equal(await updateEmergencyLocation(db as any, created.event.id, 1, { latitude: 12.5, longitude: 77.6, accuracyMeters: 35 }), true);
  assert.equal(db.event.latitude, 12.5);
  assert.equal((await emergencyEventForActor(db as any, created.event.id, 2)).latitude, 12.5);
  const alert = await dispatchEmergencyEvent(db as any, { eventId: created.event.id, patientId: 1, patientName: "Patient", frontendOrigin: "https://dosebuddy.example.test", config: {},
    push: async () => ({ ok: true, status: 201 }) });
  assert.equal(alert.pushAccepted, 2);
  assert.equal(await stopEmergencySharing(db as any, created.event.id, 1), true);
  assert.equal(db.event.latitude, null);
  await resolveEmergencyEvent(db as any, created.event.id, 1);
  await expireEmergencyLocations({ query: async (sql: string, values?: any[]) => {
    if (/\baccuracy_m\b/i.test(sql)) throw Object.assign(new Error("Unknown column 'accuracy_m'"), { code: "ER_BAD_FIELD_ERROR" });
    assert.match(sql, /status='EXPIRED'/); return [{ affectedRows: 0 }, []];
  } } as any);
});
