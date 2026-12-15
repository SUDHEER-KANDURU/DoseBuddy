# Streak history migration (review before any deployment)

## Production status (2026-12-15)

Applied to the verified Aiven `defaultdb` target after a fresh 18-table backup was
restored into a disposable local schema and all 733 backed-up rows matched.
The controlled SQL run completed, but its first verification program failed on
a result-column naming error. A separate SELECT-only MySQL Shell post-verification
then confirmed both archive tables, their two primary keys, two unique keys,
two checks, two user foreign keys with CASCADE delete, and all five named indexes.
No production backfill was performed. Earlier missing dose history remains unknown.

`streak-history.sql` creates two additive tables with primary keys and unique
source-occurrence or legacy-log IDs, indexed `(user_id, local_date)` lookups, user-only
foreign key with cascade on account deletion, and an allowed-state check. It
also adds `idx_streak_occurrence_user_date` to `dose_occurrences` if absent.
There is deliberately no foreign key to `medications`: medicine deletion must
not cascade into archived adherence evidence. The migration contains no
production backfill and does not mark any historical dose TAKEN.

## Controlled rollout

1. Confirm the exact database hostname, port, schema, deployment, and account
   in a read-only session using `streak-history-preflight.sql`. Never infer the
   target from an empty database.
2. Take and verify a fresh backup under the existing backup procedure. Check
   that `users`, `medications`, and `dose_occurrences` exist; inspect their
   columns, transactions, metadata locks, and any partial `streak_dose_history`
   table. Review the SQL and its SHA-256 before approval.
3. Test the migration twice against a newly created disposable local schema.
4. Obtain separate approval for the exact production target and checksum.
   Apply the migration only through a controlled wrapper with same-session
   target/schema/lock checks. Do not deploy code that requires archival until
   this table is verified.
5. Verify both tables, `uq_streak_history_occurrence`, `uq_streak_legacy_log`,
   `idx_streak_history_user_date`, `fk_streak_history_user` (CASCADE), and
   `chk_streak_history_state`, plus `idx_streak_occurrence_user_date`, using
   `streak-history-postverify.sql`. Verify no medication
   foreign key exists. Record row counts and checksums in the change log.

## Historical limits

Existing occurrence and intake records remain unchanged by the migration. The
application copies unlinked legacy intake rows before deleting their medicine,
but a TAKEN row alone does not prove that every scheduled dose was completed.
A missing scheduled
dose without trustworthy completion evidence is UNKNOWN, never TAKEN. Past
timezones or schedule versions absent from existing records cannot be
reconstructed from today's settings. A separately reviewed audit or backup
recovery could establish more history; this migration does not guess it.

The app archives available dose occurrence evidence transactionally before a
medicine edit or deletion. It also archives finalized evidence before a
timezone change. The source occurrence ID makes retries idempotent. Previously
archived records are never overwritten.
