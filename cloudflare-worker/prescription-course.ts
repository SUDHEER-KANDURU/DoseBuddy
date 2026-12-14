import { addCalendarDays, calendarDate } from "./medicine-stock.ts";

/** Preserve only calendar facts present in the prescription; months are ambiguous. */
export function prescriptionCourse(m: Record<string, any>) {
  const rawDuration = m.durationDays ?? m.duration_days;
  let durationDays: number | null = rawDuration == null || rawDuration === "" ? null : Number(rawDuration);
  const durationText = typeof m.duration === "string" ? m.duration.trim() : "";
  if (/\b(?:months?|years?|approximately|about|around)\b/i.test(durationText)) durationDays = null;
  if (durationDays === null && !/\b(?:months?|years?|approximately|about|around)\b/i.test(durationText)) {
    const value = m.duration_value == null ? null : Number(m.duration_value);
    const unit = String(m.duration_unit || "").toLowerCase();
    if (value !== null && Number.isInteger(value) && value > 0) {
      if (/^days?$/.test(unit)) durationDays = value;
      else if (/^weeks?$/.test(unit)) durationDays = value * 7;
    }
  }
  if (durationDays === null && durationText) {
    const match = /^(\d+)\s*(days?|weeks?)$/i.exec(durationText);
    if (match) durationDays = Number(match[1]) * (match[2].toLowerCase().startsWith("week") ? 7 : 1);
  }
  if (durationDays !== null && (!Number.isInteger(durationDays) || durationDays < 1 || durationDays > 365)) durationDays = null;
  const startDate = calendarDate(m.startDate) ? m.startDate as string : null;
  const explicitEnd = calendarDate(m.endDate) ? m.endDate as string : null;
  const calculatedEnd = startDate && durationDays ? addCalendarDays(startDate, durationDays - 1) : null;
  return { durationDays, startDate, endDate: explicitEnd || calculatedEnd,
    ambiguous: Boolean(durationText && !durationDays) || Boolean(explicitEnd && calculatedEnd && explicitEnd !== calculatedEnd) };
}
