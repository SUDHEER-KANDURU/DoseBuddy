import { addCalendarDays, calendarDate } from "./medicine-stock.ts";

/** Preserve stated course facts. Never fill an unstated date from a calculated course. */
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
  const rawStart = m.startDate || m.start_date || m.courseStartDate;
  const rawEnd = m.endDate || m.end_date || m.courseEndDate;
  const startDate = calendarDate(rawStart) ? rawStart as string : null;
  const explicitEnd = calendarDate(rawEnd) ? rawEnd as string : null;
  const monthMatch = /\b(?:for\s+)?(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)[\s-]*months?\b/i.exec(durationText);
  const monthWords: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
    seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
  const monthCount = monthMatch ? (monthWords[monthMatch[1].toLowerCase()] || Number(monthMatch[1])) : Number(m.duration_value);
  const hasMonths = Boolean(monthMatch || (/^months?$/.test(String(m.duration_unit || "").toLowerCase()) && Number.isInteger(monthCount)));
  let monthEnd: string | null = null;
  if (startDate && hasMonths && Number.isInteger(monthCount) && monthCount > 0 && monthCount <= 12) {
    const [year, month, day] = startDate.split("-").map(Number);
    const anniversary = new Date(Date.UTC(year, month - 1 + monthCount, 1));
    const lastDay = new Date(Date.UTC(anniversary.getUTCFullYear(), anniversary.getUTCMonth() + 1, 0)).getUTCDate();
    const endAnchor = `${anniversary.getUTCFullYear()}-${String(anniversary.getUTCMonth() + 1).padStart(2, "0")}-${String(Math.min(day, lastDay)).padStart(2, "0")}`;
    monthEnd = addCalendarDays(endAnchor, -1);
  }
  const calculatedEnd = startDate && durationDays ? addCalendarDays(startDate, durationDays - 1) : monthEnd;
  return { durationDays, startDate, endDate: explicitEnd,
    ambiguous: hasMonths || Boolean(durationText && !durationDays && !monthEnd) ||
      Boolean(calculatedEnd && !explicitEnd) || Boolean(explicitEnd && calculatedEnd && explicitEnd !== calculatedEnd) };
}
