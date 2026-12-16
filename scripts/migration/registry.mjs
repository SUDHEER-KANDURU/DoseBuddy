import { createHash } from "node:crypto";

/**
 * Migration digests are over UTF-8 SQL after CRLF -> LF normalization. Git's
 * committed SQL blobs are LF, so Windows checkouts produce the same digest.
 * Lone CR bytes are retained and therefore still change the digest.
 */
export function hashMigrationBytes(bytes) {
  const source = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes), "utf8");
  const normalized = [];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === 0x0d && source[i + 1] === 0x0a) continue;
    normalized.push(source[i]);
  }
  return createHash("sha256").update(Buffer.from(normalized)).digest("hex").toUpperCase();
}

export const MIGRATIONS = Object.freeze({
  canonical: Object.freeze({
    id: "canonical",
    path: new URL("../../database-migrations.sql", import.meta.url),
    sha256: "D3579C55DE55D54F3302DFB9AB7AF141AFCE602AB377B04F3219C619AF62B02C",
    approvalPhrase: "APPROVE_DOSEBUDDY_PRODUCTION_MIGRATION",
    preflightPath: new URL("../../.agents/tasks/db-migration-aiven/10-gate-drift-readonly.sql", import.meta.url),
    postverifyPath: new URL("../../.agents/tasks/db-migration-aiven/10-postverify-v0-v9.sql", import.meta.url)
  }),
  "caregiver-support": Object.freeze({
    id: "caregiver-support",
    path: new URL("../../database-migrations-caregiver.sql", import.meta.url),
    sha256: "42E53719DDDA497EB0EBC0350203959AF372AD8C0737F53A700806288BA45F16",
    approvalPhrase: "APPROVE_DOSEBUDDY_CAREGIVER_SUPPORT_MIGRATION",
    preflightPath: new URL("./caregiver-preflight-readonly.sql", import.meta.url),
    postverifyPath: new URL("./caregiver-postverify-readonly.sql", import.meta.url)
  }),
  "emergency-sharing": Object.freeze({
    id: "emergency-sharing",
    path: new URL("../../database-migrations-emergency.sql", import.meta.url),
    sha256: "0EE2D516E31BA6726C2A4DFD7124D2271E61C3F5111A8DF87AA083DABD5C85AF",
    approvalPhrase: "APPROVE_DOSEBUDDY_EMERGENCY_SHARING_MIGRATION",
    preflightPath: new URL("./emergency-preflight-readonly.sql", import.meta.url),
    postverifyPath: new URL("./emergency-postverify-readonly.sql", import.meta.url)
  }),
  "missed-dose-notifications": Object.freeze({
    id: "missed-dose-notifications",
    path: new URL("./missed-dose-notifications.sql", import.meta.url),
    sha256: "0D6B56C97E0713C85EAC3815814FB784ADEE06E3E5222ACAB56AF15D5AF6147F",
    approvalPhrase: "APPROVE_DOSEBUDDY_MISSED_DOSE_NOTIFICATIONS_MIGRATION",
    preflightPath: new URL("./missed-dose-preflight-readonly.sql", import.meta.url),
    postverifyPath: new URL("./missed-dose-postverify-readonly.sql", import.meta.url)
  }),
  "medicine-stock": Object.freeze({
    id: "medicine-stock",
    path: new URL("./medicine-stock.sql", import.meta.url),
    sha256: "8E6F7FDBB3AFC44DD65CA6E998831D5F654C2F2AC556F3A911BB855E2960D03A",
    approvalPhrase: "APPROVE_DOSEBUDDY_MEDICINE_STOCK_MIGRATION",
    preflightPath: new URL("./medicine-stock-preflight-readonly.sql", import.meta.url),
    postverifyPath: new URL("./medicine-stock-postverify-readonly.sql", import.meta.url)
  }),
  "streak-history": Object.freeze({
    id: "streak-history",
    path: new URL("./streak-history.sql", import.meta.url),
    sha256: "59B65BDE8E906F723999C96DD70E1C0C49A8FA38CB7CF6178693554AC7A2EADB",
    approvalPhrase: "APPROVE_DOSEBUDDY_STREAK_HISTORY_MIGRATION",
    preflightPath: new URL("./streak-history-preflight.sql", import.meta.url),
    postverifyPath: new URL("./streak-history-postverify.sql", import.meta.url)
  }),
  "authentication-upgrade": Object.freeze({
    id: "authentication-upgrade",
    path: new URL("./authentication-upgrade.sql", import.meta.url),
    sha256: "CA4FD76EC04400476E41DC8122E46633568EF0F502916A259FB1F0A4F5D71174",
    approvalPhrase: "APPROVE_DOSEBUDDY_AUTHENTICATION_UPGRADE_MIGRATION",
    preflightPath: new URL("./authentication-preflight.sql", import.meta.url),
    postverifyPath: new URL("./authentication-postverify.sql", import.meta.url)
  })
});

export function getMigrationDefinition(id = "canonical") {
  const migration = MIGRATIONS[id];
  if (!migration) throw new Error(`Migration gate failed: unregistered migration profile '${id}'.`);
  return migration;
}
