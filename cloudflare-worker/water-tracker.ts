import { canonicalTimeZone, resolveLocalOccurrence, zonedParts } from "./scheduling.ts";

export const DEFAULT_WATER_GOAL_ML = 2000;
export const WATER_MAX_ENTRY_ML = 2000;
export const WATER_REMINDER_DELIVERY_WINDOW_MS = 30 * 60_000;

export function waterReminderExpiresAt(localDate: string, localTime: string, timeZone: string): number {
  return resolveLocalOccurrence(localDate, localTime, timeZone).getTime() + WATER_REMINDER_DELIVERY_WINDOW_MS;
}

export function waterGoal(value: unknown, clinicianLimit = false): number | null {
  return Number.isInteger(value) && Number(value) >= (clinicianLimit ? 50 : 250) && Number(value) <= 6000 ? Number(value) : null;
}

export function waterAmount(value: unknown): number | null {
  return Number.isInteger(value) && Number(value) >= 1 && Number(value) <= WATER_MAX_ENTRY_ML ? Number(value) : null;
}

export function waterLocalDate(now: Date, zone: unknown): string | null {
  const valid = canonicalTimeZone(zone);
  return valid ? zonedParts(now, valid).date : null;
}

export function validWaterTime(value: unknown): value is string {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function waterReminderSlot(now: Date, zone: unknown, prefs: {
  remindersEnabled: boolean; clinicianLimit: boolean; pausedLocalDate: string | null;
  intervalMinutes: number; wakeStart: string; wakeEnd: string; quietStart: string; quietEnd: string;
}): { localDate: string; slot: string } | null {
  const valid = canonicalTimeZone(zone);
  if (!valid || !prefs.remindersEnabled || prefs.clinicianLimit) return null;
  const local = zonedParts(now, valid);
  if (prefs.pausedLocalDate === local.date) return null;
  if (![60, 120, 180, 240].includes(prefs.intervalMinutes)) return null;
  if (![prefs.wakeStart, prefs.wakeEnd, prefs.quietStart, prefs.quietEnd].every(validWaterTime)) return null;
  const minutes = local.hour * 60 + local.minute;
  const toMinutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  const wake = toMinutes(prefs.wakeStart), end = toMinutes(prefs.wakeEnd);
  if (wake >= end || minutes < wake || minutes >= end) return null;
  const quiet = toMinutes(prefs.quietStart), quietEnd = toMinutes(prefs.quietEnd);
  const inQuiet = quiet < quietEnd ? minutes >= quiet && minutes < quietEnd : quiet > quietEnd && (minutes >= quiet || minutes < quietEnd);
  if (inQuiet) return null;
  // Reuse the most recent slot's identity during bounded catch-up and provider
  // retries. The unique dispatch identity prevents additional reminders.
  const slotMinutes = wake + Math.floor((minutes - wake) / prefs.intervalMinutes) * prefs.intervalMinutes;
  if (slotMinutes <= wake || slotMinutes >= end || minutes - slotMinutes > 30) return null;
  const slotQuiet = quiet < quietEnd ? slotMinutes >= quiet && slotMinutes < quietEnd
    : quiet > quietEnd && (slotMinutes >= quiet || slotMinutes < quietEnd);
  if (slotQuiet) return null;
  const slot = `${String(Math.floor(slotMinutes / 60)).padStart(2, "0")}:${String(slotMinutes % 60).padStart(2, "0")}`;
  if (now.getTime() >= waterReminderExpiresAt(local.date, slot, valid)) return null;
  return { localDate: local.date, slot };
}
