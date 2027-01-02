# Caregiver chat production migration — 2 January 2027

The live caregiver Emergency Help dialog showed `Chat is being set up. Please try again later.` and kept the heading `Loading conversation…`. The deployed Worker returns HTTP 503 from `/api/caregiver/chat/threads` when `caregiver_chat_messages` does not exist.

The user reported a completed TiDB Cloud backup at **2027-01-01 17:00 UTC**. The guarded production runner connected to the exact `dosebuddy` TiDB database over verified TLS, checked the pinned CA, the reviewed SQL checksum, the 36-table baseline and parent key types, and applied only the additive `caregiver_chat_messages` table. The user ran the password prompt locally; no password was shared in chat.

Reported result:

```text
TIDB_CHAT_PREFLIGHT_PASS target=dosebuddy tables=36 chat_present=0 tls=verified backup_age_hours=12.1
TIDB_CHAT_MIGRATION_PASS mode=applied tables=37 columns=7 indexes=verified foreign_keys=verified
```

The runner verified the seven columns, the primary/unique/thread/unread indexes, both cascading foreign keys, a read of the new table, and the final 37-table inventory. It is repeatable and reports `already_applied` if run again. It does not add or modify patient or caregiver rows.

The frontend now replaces a failed `Loading conversation…` label with a clear unavailable state while it retries. A live patient/caregiver message exchange remains to be checked; the migration result alone does not prove browser delivery or that both accounts can send and read messages.
