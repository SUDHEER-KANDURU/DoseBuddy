import assert from "node:assert/strict";
import test from "node:test";
import languages from "../shared/languages.json" with { type: "json" };
import { serverLanguage, serverText } from "../cloudflare-worker/server-localization.ts";
import { buildDoseNotificationPayload } from "../cloudflare-worker/notification-delivery.ts";
import { otpEmailContent } from "../cloudflare-worker/auth-upgrade.ts";
import { formatMessage } from "../cloudflare-worker/gmail-smtp.ts";
import { buildPatientApprovedUpdatePayload } from "../cloudflare-worker/caregiver-support.ts";

test("server copy covers only the ten selected languages and preserves pending fallback", () => {
  const selected = languages.filter(language => language.status !== "pending");
  assert.deepEqual(selected.map(language => language.code),
    ["en", "bn", "gu", "hi", "kn", "ml", "mr", "ta", "te", "ur"]);
  for (const language of selected) {
    assert.equal(serverLanguage(language.code), language.code);
    assert.ok(serverText("notifications.waterTitle", language.code).trim());
    assert.ok(serverText("notifications.waterBody", language.code).trim());
  }
  assert.equal(serverLanguage("as"), "en");
  assert.equal(serverText("notifications.waterTitle", "as"), serverText("notifications.waterTitle", "en"));
  assert.equal(serverText("notifications.waterTitle", "unknown"), serverText("notifications.waterTitle", "en"));
  assert.notEqual(serverText("notifications.waterTitle", "te"), serverText("notifications.waterTitle", "en"));
  assert.throws(() => serverText("nonexistent.key", "te"), /Missing server translation/);
});

test("clinical dose copy falls back to English while drafts await review without changing event identity", () => {
  const event = { occurrenceId: 1, medicationId: 2, userId: 3, scheduleVersion: 4,
    localDate: "2027-01-01", localTime: "09:00", eventType: "REMINDER" as const };
  const dose = { medicationName: "Test medicine", dosage: "5 mg" };
  const english = buildDoseNotificationPayload(event, dose, "en");
  const draft = buildDoseNotificationPayload(event, dose, "te");
  assert.equal(draft.title, english.title);
  assert.equal(draft.body, english.body);
  assert.equal(draft.tag, english.tag);
  assert.deepEqual(draft.data, english.data);
});

test("OTP messages use each selected language, retain the code and expiry, and encode UTF-8 mail", () => {
  for (const language of languages.filter(item => item.status !== "pending")) {
    for (const purpose of ["REGISTER", "VERIFY", "RESET"] as const) {
      const email = otpEmailContent("123456", purpose, language.code);
      assert.equal(email.text.match(/123456/g)?.length, 1);
      assert.match(email.html, /123456/);
      assert.match(email.html, new RegExp(`lang="${language.code}"`));
      assert.match(email.html, new RegExp(`dir="${language.code === "ur" ? "rtl" : "ltr"}"`));
      const mime = formatMessage({ from: "DoseBuddy <test@example.com>", to: "user@example.com", ...email });
      assert.match(mime, /Content-Transfer-Encoding: base64/);
    }
  }
  assert.notEqual(otpEmailContent("123456", "RESET", "te").subject,
    otpEmailContent("123456", "RESET", "en").subject);
  assert.equal(otpEmailContent("123456", "REGISTER", "as").text,
    otpEmailContent("123456", "REGISTER", "en").text);
});

test("caregiver update uses recipient copy while preserving patient-entered text and event identity", () => {
  const message = "I am feeling better";
  const english = buildPatientApprovedUpdatePayload(message, 4, "request-1", "en");
  const urdu = buildPatientApprovedUpdatePayload(message, 4, "request-1", "ur");
  assert.notEqual(urdu.title, english.title);
  assert.match(urdu.body, /I am feeling better/);
  assert.equal(urdu.tag, english.tag);
  assert.deepEqual(urdu.data, english.data);
});
