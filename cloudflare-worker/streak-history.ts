import type { SqlConnection } from "./dose-occurrences.ts";

/** Preserve the pre-edit or pre-delete ledger before a cascading medicine delete.
 * This must execute in the caller's transaction. The unique source ID makes
 * retries harmless; an existing snapshot is never overwritten. */
export async function archiveMedicationDoses(db: SqlConnection, medicationId: number, userId: number, zone: string, localToday: string, includePending = true): Promise<void> {
  await db.query(
    `INSERT INTO streak_dose_history
      (user_id,source_occurrence_id,medication_id,medication_name,dosage,schedule_version,
       local_date,local_time,time_zone,final_state,taken_at)
     SELECT o.user_id,o.id,o.medication_id,m.name,m.dosage,o.schedule_version,
            o.local_date,o.local_time,?,o.state,o.taken_at
     FROM dose_occurrences o JOIN medications m ON m.id=o.medication_id
     WHERE o.medication_id=? AND o.user_id=? AND o.local_date<=?
       AND o.state IN (${includePending ? "'TAKEN','MISSED','SKIPPED','PENDING'" : "'TAKEN','MISSED','SKIPPED'"})
     ON DUPLICATE KEY UPDATE streak_dose_history.id=streak_dose_history.id`,
    [zone, medicationId, userId, localToday]
  );
  await db.query(
    `INSERT INTO streak_legacy_evidence
      (user_id,source_log_id,medication_id,medication_name,local_date,local_time,recorded_state,time_zone)
     SELECT l.marker_user_id,l.id,l.medication_id,m.name,l.date,l.time,l.status,?
     FROM intake_logs l JOIN medications m ON m.id=l.medication_id
     WHERE l.medication_id=? AND l.marker_user_id=? AND l.occurrence_id IS NULL
       AND l.date<=? AND l.status IN ('TAKEN','MISSED','SKIPPED','PENDING')
     ON DUPLICATE KEY UPDATE streak_legacy_evidence.id=streak_legacy_evidence.id`,
    [zone, medicationId, userId, localToday]
  );
}

/** Archive every owned medicine in two set-based writes during a zone change. */
export async function archiveUserMedicationDoses(db: SqlConnection, userId: number, zone: string, localToday: string): Promise<void> {
  await db.query(
    `INSERT INTO streak_dose_history
      (user_id,source_occurrence_id,medication_id,medication_name,dosage,schedule_version,
       local_date,local_time,time_zone,final_state,taken_at)
     SELECT o.user_id,o.id,o.medication_id,m.name,m.dosage,o.schedule_version,
            o.local_date,o.local_time,?,o.state,o.taken_at
     FROM dose_occurrences o JOIN medications m ON m.id=o.medication_id AND m.user_id=o.user_id
     WHERE o.user_id=? AND o.local_date<=? AND o.state IN ('TAKEN','MISSED','SKIPPED')
     ON DUPLICATE KEY UPDATE streak_dose_history.id=streak_dose_history.id`,
    [zone, userId, localToday]
  );
  await db.query(
    `INSERT INTO streak_legacy_evidence
      (user_id,source_log_id,medication_id,medication_name,local_date,local_time,recorded_state,time_zone)
     SELECT l.marker_user_id,l.id,l.medication_id,m.name,l.date,l.time,l.status,?
     FROM intake_logs l JOIN medications m ON m.id=l.medication_id AND m.user_id=l.marker_user_id
     WHERE l.marker_user_id=? AND l.occurrence_id IS NULL AND l.date<=?
       AND l.status IN ('TAKEN','MISSED','SKIPPED','PENDING')
     ON DUPLICATE KEY UPDATE streak_legacy_evidence.id=streak_legacy_evidence.id`,
    [zone, userId, localToday]
  );
}
