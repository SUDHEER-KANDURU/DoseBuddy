import { canonicalTimeZone, resolveLocalOccurrence, zonedParts } from "./scheduling.ts";

export const DEFAULT_WATER_GOAL_ML = 2000;
export const WATER_MAX_ENTRY_ML = 2000;
export const WATER_REMINDER_DELIVERY_WINDOW_MS = 30 * 60_000;
export const WATER_DEFAULT_CADENCE_MINUTES = 180;
export const WATER_NEW_SEND_GRACE_MS = 5 * 60_000;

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
  snoozedUntil?: string | null;
}, graceMs = WATER_NEW_SEND_GRACE_MS): { localDate: string; slot: string } | null {
  const valid = canonicalTimeZone(zone);
  if (!valid || !prefs.remindersEnabled || prefs.clinicianLimit) return null;
  if (prefs.snoozedUntil && now.getTime() < Date.parse(prefs.snoozedUntil)) return null;
  const local = zonedParts(now, valid);
  if (prefs.pausedLocalDate === local.date) return null;
  if (![60, 120, 180, 240].includes(prefs.intervalMinutes)) return null;
  if (![prefs.wakeStart, prefs.wakeEnd, prefs.quietStart, prefs.quietEnd].every(validWaterTime)) return null;
  const minutes = local.hour * 60 + local.minute;
  const toMinutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  const wake = toMinutes(prefs.wakeStart), end = toMinutes(prefs.wakeEnd);
  const windowLength = (end - wake + 1440) % 1440;
  const elapsed = (minutes - wake + 1440) % 1440;
  if (!windowLength || elapsed >= windowLength) return null;
  const quiet = toMinutes(prefs.quietStart), quietEnd = toMinutes(prefs.quietEnd);
  const inQuiet = quiet < quietEnd ? minutes >= quiet && minutes < quietEnd : quiet > quietEnd && (minutes >= quiet || minutes < quietEnd);
  if (inQuiet) return null;
  // Reuse the slot identity for bounded provider retries. Fresh sends are
  // allowed only in the short default grace window.
  const slotElapsed = Math.floor(elapsed / prefs.intervalMinutes) * prefs.intervalMinutes;
  if (!slotElapsed || slotElapsed >= windowLength) return null;
  const slotMinutes = (wake + slotElapsed) % 1440;
  const slotQuiet = quiet < quietEnd ? slotMinutes >= quiet && slotMinutes < quietEnd
    : quiet > quietEnd && (slotMinutes >= quiet || slotMinutes < quietEnd);
  if (slotQuiet) return null;
  const slot = `${String(Math.floor(slotMinutes / 60)).padStart(2, "0")}:${String(slotMinutes % 60).padStart(2, "0")}`;
  const startsAt = waterReminderExpiresAt(local.date, slot, valid) - WATER_REMINDER_DELIVERY_WINDOW_MS;
  if (now.getTime() < startsAt || now.getTime() - startsAt > graceMs ||
      now.getTime() >= startsAt + WATER_REMINDER_DELIVERY_WINDOW_MS) return null;
  return { localDate: local.date, slot };
}

/** Next scheduled opportunity, not a guarantee that a device will display push. */
export function waterNextReminderAt(now: Date, zone: unknown, prefs: Parameters<typeof waterReminderSlot>[2],
  todayTotalMl: number, dailyGoalMl: number): string | null {
  const valid = canonicalTimeZone(zone);
  if (!valid || !prefs.remindersEnabled || prefs.clinicianLimit ||
      ![60, 120, 180, 240].includes(prefs.intervalMinutes) ||
      ![prefs.wakeStart, prefs.wakeEnd, prefs.quietStart, prefs.quietEnd].every(validWaterTime)) return null;
  const toMinutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  const wake = toMinutes(prefs.wakeStart), end = toMinutes(prefs.wakeEnd);
  const length = (end - wake + 1440) % 1440;
  if (!length) return null;
  const today = zonedParts(now, valid).date;
  const base = Date.parse(`${today}T00:00:00Z`);
  let next = Infinity;
  for (let day = -1; day <= 2; day++) {
    for (let elapsed = prefs.intervalMinutes; elapsed < length; elapsed += prefs.intervalMinutes) {
      const total = wake + elapsed;
      const localDate = new Date(base + (day + Math.floor(total / 1440)) * 86400000).toISOString().slice(0, 10);
      if (prefs.pausedLocalDate === localDate || (localDate === today && todayTotalMl >= dailyGoalMl)) continue;
      const minute = total % 1440;
      const quiet = toMinutes(prefs.quietStart), quietEnd = toMinutes(prefs.quietEnd);
      if (quiet < quietEnd ? minute >= quiet && minute < quietEnd :
          quiet > quietEnd && (minute >= quiet || minute < quietEnd)) continue;
      const time = `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
      const instant = waterReminderExpiresAt(localDate, time, valid) - WATER_REMINDER_DELIVERY_WINDOW_MS;
      if (instant > now.getTime() && (!prefs.snoozedUntil || instant >= Date.parse(prefs.snoozedUntil))) next = Math.min(next, instant);
    }
  }
  return Number.isFinite(next) ? new Date(next).toISOString() : null;
}
