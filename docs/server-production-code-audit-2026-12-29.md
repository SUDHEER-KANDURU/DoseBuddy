# Server production code audit — 2026-12-29

> Historical findings from the pre-fix working tree. The `fix/server-audit-2026-12-29` branch addresses these paths. Existing databases need the reviewed migrations in `scripts/migration/spring-startup-data-once.sql` and `scripts/migration/spring-intake-log-slot-unique.sql`; they were not applied by this code change. The Spring activity log and clear endpoints are removed, and Spring caregiver access to vitals, BMI, activities, and streaks is now patient-only because those data categories have no corresponding consent permission. Worker all-time reports over 366 days and history pages beyond 20 now return HTTP 400.

> Follow-up: Google and password sessions now share a fixed 30-day login window, even when tokens refresh in the background, in both the Worker and Spring backend. The Log Vitals form and selected small mobile text were adjusted from the supplied screenshot. The live site could only be inspected at its signed-out screen; authenticated layout changes were checked from source and the screenshot.

## Scope and method

Static review of the current, locally modified server source: `cloudflare-worker/*.ts`, `DoseBuddy_Backend/src/main/java`, and server configuration. `wrangler.jsonc` names `cloudflare-worker/index.ts` as the Worker entry point. The Spring backend is included because it contains production controllers and a Dockerfile, but its current deployment status was not established. Findings about Spring apply if that service is reachable. No endpoint was called, tests were run, code was changed, or deployment was made. Line references point to this working tree and can move as files change.

## Findings

### Critical — Spring caregiver signup grants access from an unverified patient email

**Evidence:** `DoseBuddy_Backend/src/main/java/com/example/dosebuddy/controller/AuthController.java:69-89` accepts `role=CAREGIVER` and any `patientEmail` from a public signup request. The access helpers in `MedicationController.java:168-174`, `IntakeLogController.java:388-394`, `ActivityController.java:191-197`, `VitalController.java:134-140`, and `BmiController.java:108-114` authorize that account by string comparison with the target patient's email. There is no patient acceptance check in these helpers.

**Impact:** If the Spring API is exposed, someone who knows a patient's email can sign up as its caregiver and read medication, adherence, activity, BMI, and vital data. They can also invoke routes that write patient data. The Worker uses separate relationship permissions; the Spring API does not use them.

**Suggested fix:** Make an accepted, revocable patient–caregiver relationship the only basis for caregiver access in Spring, or retire these routes if the Worker is the sole production API. Apply separate read and write permissions.

### Critical — Spring medication responses include the user's password hash

**Evidence:** `MedicationController.java:100-104` and `:124-128` return `List<Medication>` directly. `model/Medication.java:16-19` exposes its `user` through a public getter, and `model/User.java:84` exposes `passwordHash` through a public getter. No Jackson exclusion appears on that field or relationship.

**Impact:** A successful medication schedule request can serialize the user object and its password hash. Combined with the caregiver issue above, a self-registered caregiver can obtain a patient's hash. Even a patient's own response unnecessarily sends credential material to the browser.

**Suggested fix:** Return a medication DTO containing only intended fields. Exclude password hashes from every serialized user representation.

### High — Spring activity routes permit forged and deleted patient history

**Evidence:** `ActivityController.java:121-173` accepts arbitrary `type`, `message`, and related entity identifiers, then writes the activity after the email-based `canAccessUser` check. `:176-188` allows the same actor to clear all activities for the target user.

**Impact:** A caregiver account created with a patient's email can falsify or erase that patient's activity history. An ordinary account can also forge its own server-generated activity types. Reports or audit views that rely on these records can be misleading.

**Suggested fix:** Keep system activity creation inside trusted service operations. Restrict deletion and distinguish user-authored notes from system events.

### High — Spring dose marking accepts unscheduled slots and arbitrary statuses

**Evidence:** `IntakeLogController.java:55-103` verifies that a medication exists and the caller can access its owner, but does not check that the requested date lies within the medication course or that the requested time is in `medication_times`. `:81-103` stores any nonblank status and overwrites an existing log for the same slot.

**Impact:** A caller can create or change dose records for dates/times that were never prescribed, including future `TAKEN` doses and unrecognized statuses. The associated activity and streak are then recalculated from unreliable data.

**Suggested fix:** Validate the course, scheduled time, allowed status, and transition rules in one transaction. Add a uniqueness constraint for the dose slot and handle concurrent writes.

### High — Worker all-time health report has no effective span limit

**Evidence:** `cloudflare-worker/index.ts:4061-4075` derives `from` from the earliest record when `from=all`. The guard at `:4076-4078` applies the 366-day maximum only when `!allTime`. The report then iterates every day for each medication at `:4095-4104` and performs further range reads.

**Impact:** An authenticated request for a long-lived account can produce many years of dose slots and large query results in one Worker invocation, causing high memory use, timeouts, or a failed report. The response message says ranges cannot exceed 366 days, but `all` bypasses that limit.

**Suggested fix:** Define a bounded all-time report strategy, such as server-side aggregation or paged/chunked export, and cap generated dose slots and response size.

### Medium — Worker history pagination loads up to five million live rows and all archived rows

**Evidence:** `cloudflare-worker/index.ts:6082-6084` permits `page=10000` and `size=500`. The live query at `:6100-6104` uses `LIMIT ${offset + size}` (up to 5,000,500) with no SQL offset, then slices in JavaScript at `:6108-6110`. `archivedAdherenceRows` at `:230-259` reads all matching archive rows into memory, and history supplies no default date bound.

**Impact:** A deep page can make TiDB scan and return millions of rows even though the API emits at most 500. Repeated requests can exhaust Worker memory or database capacity and delay other users.

**Suggested fix:** Use keyset pagination or database `LIMIT/OFFSET` with an appropriate maximum offset, paginate archive rows in SQL, and merge only the rows needed for the requested page.

### Medium — Spring medication writes can leave partial records

**Evidence:** `MedicationController.java:63-78` saves the medication before parsing and saving each requested time, without a transaction around the method. `:146-158` deletes intake logs, times, and the medication in separate operations, also without a transaction.

**Impact:** An invalid time or database failure can leave a medication with only some scheduled times. A delete failure can remove logs or times while leaving the medication in place. The endpoint then returns an error after some data has already changed.

**Suggested fix:** Validate the full request before writing and put each create/delete operation in a service-level transaction.

### Medium — Spring adherence stats can generate an unbounded schedule

**Evidence:** `IntakeLogController.java:361-365` passes the caller's positive `days` directly into the summary range. `ScheduledDoseService.java:73-99` builds dose and daily objects for every date and medication time in that range. Other summary routes clamp their day range, but this endpoint does not.

**Impact:** A very large `days` value can consume substantial CPU and memory or throw a date-range error, yielding a server error. This can be triggered by any authenticated caller who can access the target.

**Suggested fix:** Set a documented maximum `days` before constructing the range and aggregate large windows in SQL.

### Medium — Spring startup work scales with every user and writes during boot

**Evidence:** `config/DataMigrationConfig.java:40-52` runs an unconditional `UPDATE users` and loads every user with `findAll()` on every non-test startup, then potentially saves them one by one.

**Impact:** As the user table grows, startup time, memory use, and database write load grow with it. A failed migration can prevent the service from becoming ready. Multiple replicas starting together repeat the same work.

**Suggested fix:** Move this into a versioned, one-time database migration. Batch any necessary password conversion separately.

### Low — Spring configuration logs SQL and updates schema at runtime

**Evidence:** `DoseBuddy_Backend/src/main/resources/application.properties:7-9` sets `spring.jpa.hibernate.ddl-auto=update` and enables SQL display and formatting without a production profile override in this file.

**Impact:** If these settings are active in production, startup can alter schema outside a reviewed migration, and application logs can contain health-data query details with added log volume.

**Suggested fix:** Use explicit migrations and production logging settings.

## Deployment and review notes

- The Worker findings apply to the current Worker entry point. The Spring findings require confirming that the Spring service is still deployed or reachable; its controllers are materially less restrictive than the Worker equivalents.
- The working tree already had modifications to `cloudflare-worker/index.ts` and `cloudflare-worker/water-tracker.ts` before this review. This report describes the local files, not a verified live deployment.
- These findings are based on source inspection. No live exploit or load test was performed, so the precise production impact depends on deployment, database size, and routing.
