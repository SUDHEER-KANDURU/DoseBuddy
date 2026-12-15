import { addLocalDays, canonicalTimeZone, zonedParts } from "./scheduling.ts";

export type DayCounts = { localDate: string; total: number; taken: number; missed: number; skipped: number; pending: number; unknown?: number };

export const STREAK_BADGES = [
  { key: "first_day", title: "First Perfect Day", description: "Complete every scheduled dose in a day", icon: "⭐", goal: 1 },
  { key: "three_day", title: "3-Day Streak", description: "Complete three consecutive perfect days", icon: "🔥", goal: 3 },
  { key: "week_warrior", title: "Week Warrior", description: "Complete seven consecutive perfect days", icon: "🏆", goal: 7 },
  { key: "month_master", title: "Month Master", description: "Complete 30 consecutive perfect days", icon: "🏅", goal: 30 }
];

/** SKIPPED is a non-perfect day. A date without scheduled occurrences is not a perfect day. */
export function calculateStreak(days: DayCounts[], zone: string, now: number, earnedKeys: string[] = [], recordedBest = 0) {
  const timeZone = canonicalTimeZone(zone) || "UTC";
  const today = zonedParts(now, timeZone).date;
  const byDate = new Map<string, "perfect" | "incomplete" | "failed" | "unknown">();
  for (const day of days) {
    if (day.localDate > today || day.total <= 0) continue;
    const state = day.missed > 0 || day.skipped > 0 ? "failed"
      : (day.unknown || 0) > 0 ? "unknown"
      : day.pending > 0 ? "incomplete" : day.taken === day.total ? "perfect" : "failed";
    byDate.set(day.localDate, state);
  }
  const dates = [...byDate.keys()].sort();
  let longestStreak = 0, run = 0, prior: string | null = null;
  for (const date of dates) {
    if (byDate.get(date) === "perfect") {
      run = prior === addLocalDays(date, -1) ? run + 1 : 1;
      longestStreak = Math.max(longestStreak, run);
      prior = date;
    } else { run = 0; prior = null; }
  }
  // An unfinished today does not erase yesterday's completed run. A missed or
  // skipped dose today does end it. Calendar days without doses break a run.
  let cursor = byDate.get(today) === "perfect" ? today : addLocalDays(today, -1);
  let currentStreak = 0;
  if (byDate.get(today) !== "failed") {
    while (byDate.get(cursor) === "perfect") { currentStreak++; cursor = addLocalDays(cursor, -1); }
  }
  longestStreak = Math.max(longestStreak, currentStreak, recordedBest);
  const monday = addLocalDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7));
  const firstEvidence = dates[0], lastEvidence = dates[dates.length - 1];
  const weekDays = Array.from({ length: 7 }, (_, i) => {
    const date = addLocalDays(monday, i);
    return { date, state: date > today ? "future" : byDate.get(date) ||
      (firstEvidence && lastEvidence && date >= firstEvidence && date <= lastEvidence ? "unknown" : "unscheduled") };
  });
  const perfectDaysThisWeek = weekDays.filter(day => day.state === "perfect").length;
  const month = today.slice(0, 7);
  const perfectDaysThisMonth = dates.filter(date => date.startsWith(month) && byDate.get(date) === "perfect").length;
  const daysInMonth = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0)).getUTCDate();
  const earned = new Set(earnedKeys);
  for (const badge of STREAK_BADGES) if (longestStreak >= badge.goal) earned.add(badge.key);
  const allBadges = STREAK_BADGES.map(badge => ({ ...badge, unlocked: earned.has(badge.key) }));
  return { currentStreak, longestStreak, perfectDaysThisWeek, perfectDaysThisMonth, daysInMonth, weekDays, today,
    allBadges, unlockedBadges: allBadges.filter(b => b.unlocked), earnedKeys: [...earned].sort(),
    lastTakenDate: dates.reverse().find(date => byDate.get(date) === "perfect") || null, timeZone };
}
