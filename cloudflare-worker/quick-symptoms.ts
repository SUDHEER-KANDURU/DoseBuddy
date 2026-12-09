import { canonicalTimeZone } from "./scheduling.ts";

export interface QuickSymptomInput {
  symptom: string;
  severity: number;
  onsetAt: Date;
  timeZone: string;
  medicationId: number | null;
  notes: string | null;
}

export function parseQuickSymptomInput(body: unknown, fallbackTimeZone: unknown, now = Date.now()): { value?: QuickSymptomInput; error?: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "A symptom record is required" };
  const input = body as Record<string, unknown>;
  if (typeof input.symptom !== "string" || !input.symptom.trim() || input.symptom.trim().length > 120) {
    return { error: "Enter a symptom using 1 to 120 characters" };
  }
  if (!Number.isInteger(input.severity) || Number(input.severity) < 1 || Number(input.severity) > 10) {
    return { error: "Severity must be a whole number from 1 to 10" };
  }
  if (typeof input.onsetAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(input.onsetAt)) {
    return { error: "Symptom date and time must be a complete ISO timestamp with a timezone" };
  }
  const onsetAt = new Date(input.onsetAt);
  if (!Number.isFinite(onsetAt.getTime())) return { error: "Enter a valid symptom date and time" };
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(input.onsetAt)!;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  const calendarCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (calendarCheck.getUTCFullYear() !== year || calendarCheck.getUTCMonth() !== month - 1 || calendarCheck.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) {
    return { error: "Enter a valid symptom date and time" };
  }
  if (onsetAt.getTime() > now + 5 * 60_000) return { error: "Symptom start time cannot be in the future" };
  const requestedZone = input.timeZone === undefined ? fallbackTimeZone : input.timeZone;
  const validatedZone = canonicalTimeZone(requestedZone);
  if (!validatedZone) return { error: "A valid IANA time zone is required" };
  const timeZone = String(requestedZone).trim();
  let medicationId: number | null = null;
  if (input.medicationId !== undefined && input.medicationId !== null) {
    if (!Number.isSafeInteger(input.medicationId) || Number(input.medicationId) < 1) return { error: "Choose a valid medication" };
    medicationId = Number(input.medicationId);
  }
  if (input.notes !== undefined && input.notes !== null && typeof input.notes !== "string") return { error: "Notes must be text" };
  if (typeof input.notes === "string" && input.notes.length > 500) return { error: "Notes must be 500 characters or fewer" };
  const notes = typeof input.notes === "string" && input.notes.trim() ? input.notes : null;
  return { value: { symptom: input.symptom.trim(), severity: Number(input.severity), onsetAt, timeZone, medicationId, notes } };
}

export function mysqlUtcDateTime(date: Date): string {
  return date.toISOString().replace("T", " ").replace("Z", "");
}
