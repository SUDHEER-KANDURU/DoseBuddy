import { zonedParts } from "./scheduling.ts";

type Db = { query(sql: string, values?: unknown[]): Promise<[any, unknown]> };
export const STOCK_UNITS = ["TABLET", "CAPSULE", "ML", "BOTTLE", "SACHET", "DROP"] as const;
export type StockUnit = typeof STOCK_UNITS[number];

export function calendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function addCalendarDays(date: string, days: number): string {
  if (!calendarDate(date) || !Number.isInteger(days)) throw new Error("Invalid calendar date");
  const instant = new Date(`${date}T00:00:00.000Z`);
  instant.setUTCDate(instant.getUTCDate() + days);
  return instant.toISOString().slice(0, 10);
}

export function calendarDaysBetween(from: string, to: string): number {
  if (!calendarDate(from) || !calendarDate(to)) throw new Error("Invalid calendar date");
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
}

const quantity = (value: unknown, allowZero = false): number | null => {
  if (typeof value !== "number" || !Number.isFinite(value) || value > 100000 || value < (allowZero ? 0 : 0.001)) return null;
  return Math.abs(Math.round(value * 1000) - value * 1000) < 1e-7 ? value : null;
};

function compatibleUnit(dosage: string, unit: StockUnit): boolean {
  const forms: Array<[RegExp, StockUnit]> = [
    [/\btablets?\b/i, "TABLET"], [/\bcapsules?\b/i, "CAPSULE"],
    [/\b(?:ml|millilit(?:er|re)s?)\b/i, "ML"], [/\bbottles?\b/i, "BOTTLE"],
    [/\bsachets?\b/i, "SACHET"], [/\bdrops?\b/i, "DROP"]
  ];
  const found = forms.filter(([pattern]) => pattern.test(dosage)).map(([, form]) => form);
  return found.length === 0 || found.includes(unit);
}

export interface TrackingInput {
  enabled: boolean;
  initialQuantity: number | null;
  unit: StockUnit | null;
  quantityPerDose: number | null;
  quantityByTime: Record<string, number> | null;
  lowThreshold: number | null;
  courseStartDate: string | null;
  courseEndDate: string | null;
  durationDays: number | null;
  refillInstructions: string | null;
}

/** Explicit stock input is all-or-nothing. Missing stock never invents a balance. */
export function parseTrackingInput(body: any, dosage: string, startDate: string, endDate: string, times: string[]): { value?: TrackingInput; error?: string } {
  const durationDays = body.durationDays == null ? null : Number(body.durationDays);
  if (durationDays !== null && (!Number.isInteger(durationDays) || durationDays < 1 || durationDays > 365)) return { error: "Duration must be 1–365 days" };
  const courseStartDate = body.courseStartDate == null ? (body.courseEndDate || durationDays ? startDate : null) : body.courseStartDate;
  const courseEndDate = body.courseEndDate == null ? (durationDays && courseStartDate && calendarDate(courseStartDate) ? addCalendarDays(courseStartDate, durationDays - 1) : null) : body.courseEndDate;
  if ((courseStartDate !== null && !calendarDate(courseStartDate)) || (courseEndDate !== null && !calendarDate(courseEndDate)) ||
      (courseStartDate && courseEndDate && courseEndDate < courseStartDate)) return { error: "Invalid course dates" };
  if ((courseStartDate && courseStartDate < startDate) || (courseEndDate && courseEndDate > endDate))
    return { error: "Prescribed course must fit within the medicine schedule" };
  if (durationDays !== null && courseStartDate && courseEndDate && addCalendarDays(courseStartDate, durationDays - 1) !== courseEndDate) {
    return { error: "Course duration and dates do not agree" };
  }
  const refillInstructions = body.refillInstructions == null ? null : String(body.refillInstructions).trim();
  if (refillInstructions && refillInstructions.length > 500) return { error: "Refill instructions are too long" };
  const stock = body.stock;
  const base = { courseStartDate, courseEndDate, durationDays, refillInstructions };
  if (stock == null) return { value: { enabled: false, initialQuantity: null, unit: null, quantityPerDose: null,
    quantityByTime: null, lowThreshold: null, ...base } };
  if (typeof stock !== "object" || Array.isArray(stock) || stock.enabled !== true) return { error: "Invalid stock configuration" };
  const initialQuantity = quantity(stock.initialQuantity);
  const unit = STOCK_UNITS.includes(stock.unit) ? stock.unit as StockUnit : null;
  const quantityPerDose = stock.quantityPerDose == null ? null : quantity(stock.quantityPerDose);
  const lowThreshold = stock.lowThreshold == null ? null : quantity(stock.lowThreshold, true);
  if (initialQuantity === null || !unit || !compatibleUnit(dosage, unit)) return { error: "Enter a positive stock quantity and a compatible unit" };
  if (stock.quantityPerDose != null && quantityPerDose === null) return { error: "Invalid quantity per dose" };
  if (stock.lowThreshold != null && lowThreshold === null) return { error: "Invalid low-stock threshold" };
  let quantityByTime: Record<string, number> | null = null;
  if (stock.quantityByTime != null) {
    if (typeof stock.quantityByTime !== "object" || Array.isArray(stock.quantityByTime)) return { error: "Invalid per-time quantities" };
    quantityByTime = {};
    for (const [time, value] of Object.entries(stock.quantityByTime)) {
      if (!times.includes(time) || quantity(value) === null) return { error: "Invalid per-time quantities" };
      quantityByTime[time] = value as number;
    }
  }
  if (times.some(time => quantityByTime?.[time] == null && quantityPerDose == null)) return { error: "Enter the quantity used for each scheduled dose" };
  return { value: { enabled: true, initialQuantity, unit, quantityPerDose, quantityByTime, lowThreshold, ...base } };
}

export function dateValue(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = typeof value === "string" ? value.slice(0, 10) : "";
  return calendarDate(text) ? text : null;
}

export function doseQuantities(raw: unknown): Record<string, number> | null {
  if (raw == null) return null;
  try { return typeof raw === "string" ? JSON.parse(raw) : raw as Record<string, number>; }
  catch { return null; }
}

export function doseQuantityForTime(tracking: any, time: string): number | null {
  const byTime = doseQuantities(tracking.quantity_by_time);
  const value = byTime?.[time] ?? (tracking.quantity_per_dose == null ? null : Number(tracking.quantity_per_dose));
  return quantity(value);
}

/** Scheduled doses still ahead in the saved timezone consume the current balance. */
export function estimateStockExhaustion(input: {
  remaining: number; startDate: string; endDate: string; today: string; nowTime: string;
  times: string[]; quantityByTime?: Record<string, number> | null; quantityPerDose?: number | null; prn?: boolean;
}): string | null {
  if (input.prn || !calendarDate(input.today) || !calendarDate(input.startDate) || !calendarDate(input.endDate) ||
      input.times.length === 0 || !Number.isFinite(input.remaining)) return null;
  if (input.remaining <= 0) return input.today;
  let remaining = input.remaining;
  const first = input.today > input.startDate ? input.today : input.startDate;
  for (let date = first, count = 0; date <= input.endDate && count <= 366; date = addCalendarDays(date, 1), count++) {
    for (const time of [...input.times].sort()) {
      if (date === input.today && time <= input.nowTime) continue;
      const used = input.quantityByTime?.[time] ?? input.quantityPerDose;
      if (quantity(used) === null) return null;
      remaining -= used!;
      if (remaining <= 0) return date;
    }
  }
  return null;
}

export function reminderTarget(courseEnd: string | null, stockEnd: string | null): { date: string; reason: "COURSE" | "STOCK"; dueDate: string } | null {
  const course = courseEnd && calendarDate(courseEnd) ? courseEnd : null;
  const stock = stockEnd && calendarDate(stockEnd) ? stockEnd : null;
  const date = course && stock ? (stock < course ? stock : course) : course || stock;
  if (!date) return null;
  return { date, reason: stock && stock === date && (!course || stock < course) ? "STOCK" : "COURSE", dueDate: addCalendarDays(date, -7) };
}

export async function insertTracking(db: Db, userId: number, medicationId: number, input: TrackingInput): Promise<void> {
  await db.query(`INSERT INTO medicine_tracking
    (medication_id,user_id,stock_enabled,quantity,unit,quantity_per_dose,quantity_by_time,low_threshold,
     course_start_date,course_end_date,duration_days,refill_instructions,cycle)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1)`,
    [medicationId, userId, input.enabled ? 1 : 0, input.initialQuantity, input.unit, input.quantityPerDose,
      input.quantityByTime ? JSON.stringify(input.quantityByTime) : null, input.lowThreshold,
      input.courseStartDate, input.courseEndDate, input.durationDays, input.refillInstructions]);
  if (input.enabled) await db.query(`INSERT INTO medicine_stock_transactions
    (medication_id,user_id,kind,idempotency_key,delta,resulting_quantity,reason)
    VALUES (?,?,'INITIAL','INITIAL',?,?,NULL)`, [medicationId, userId, input.initialQuantity, input.initialQuantity]);
}

/** Must run inside the same transaction as the authoritative TAKEN transition. */
export async function deductTakenStock(db: Db, userId: number, medicationId: number, occurrenceId: number | null, time: string): Promise<boolean> {
  if (occurrenceId == null) return false;
  const [rows] = await db.query("SELECT quantity,quantity_per_dose,quantity_by_time FROM medicine_tracking WHERE medication_id=? AND user_id=? AND stock_enabled=1 FOR UPDATE", [medicationId, userId]);
  if (!rows.length) return false;
  const used = doseQuantityForTime(rows[0], time);
  if (used === null) return false; // No reliable quantity: never invent a deduction.
  const oldBalance = Number(rows[0].quantity);
  const newBalance = Math.max(0, Math.round((oldBalance - used) * 1000) / 1000);
  const [insert] = await db.query(`INSERT IGNORE INTO medicine_stock_transactions
    (medication_id,user_id,kind,occurrence_id,idempotency_key,delta,resulting_quantity,reason)
    VALUES (?,?,'DOSE',?,? ,?,?,NULL)`,
    [medicationId, userId, occurrenceId, `DOSE:${occurrenceId}`, newBalance - oldBalance, newBalance]);
  if (Number(insert.affectedRows) !== 1) return false;
  await db.query("UPDATE medicine_tracking SET quantity=? WHERE medication_id=? AND user_id=?", [newBalance, medicationId, userId]);
  return true;
}

export async function changeStock(db: Db, input: { userId: number; medicationId: number; kind: "REFILL" | "ADJUST";
  amount: number; unit: string; localDate: string; reason: string | null; idempotencyKey: string }): Promise<{ quantity: number; duplicate: boolean }> {
  const [rows] = await db.query("SELECT quantity,unit,cycle FROM medicine_tracking WHERE medication_id=? AND user_id=? AND stock_enabled=1 FOR UPDATE",
    [input.medicationId, input.userId]);
  if (!rows.length) throw new Error("Stock tracking is not enabled for this medicine");
  if (input.unit !== rows[0].unit) throw new Error("Refill unit must match the tracked unit");
  const oldBalance = Number(rows[0].quantity);
  const newBalance = input.kind === "REFILL" ? oldBalance + input.amount : input.amount;
  if (quantity(newBalance, true) === null) throw new Error("Invalid resulting quantity");
  const [insert] = await db.query(`INSERT IGNORE INTO medicine_stock_transactions
    (medication_id,user_id,kind,idempotency_key,delta,resulting_quantity,local_date,reason)
    VALUES (?,?,?,?,?,?,?,?)`, [input.medicationId, input.userId, input.kind, input.idempotencyKey,
      newBalance - oldBalance, newBalance, input.localDate, input.reason]);
  if (Number(insert.affectedRows) !== 1) {
    const [prior] = await db.query("SELECT kind,delta,resulting_quantity,DATE_FORMAT(local_date,'%Y-%m-%d') AS local_date,reason FROM medicine_stock_transactions WHERE medication_id=? AND idempotency_key=?", [input.medicationId, input.idempotencyKey]);
    if (!prior.length || prior[0].kind !== input.kind ||
        (input.kind === "REFILL" && Number(prior[0].delta) !== input.amount) ||
        (input.kind === "ADJUST" && Number(prior[0].resulting_quantity) !== input.amount) ||
        dateValue(prior[0].local_date) !== input.localDate || (prior[0].reason || null) !== input.reason)
      throw new Error("Request key was already used for a different stock update");
    return { quantity: oldBalance, duplicate: true };
  }
  await db.query("UPDATE medicine_tracking SET quantity=?,cycle=cycle+1 WHERE medication_id=? AND user_id=?", [newBalance, input.medicationId, input.userId]);
  await db.query("UPDATE medicine_refill_reminders SET superseded_at=UTC_TIMESTAMP(3) WHERE medication_id=? AND user_id=? AND superseded_at IS NULL",
    [input.medicationId, input.userId]);
  return { quantity: newBalance, duplicate: false };
}

export async function dueRefillReminders(db: Db, userId: number, zone: string, now = new Date()): Promise<any[]> {
  const { date: today, time: nowTime } = zonedParts(now, zone);
  const [tracking] = await db.query(`SELECT t.*,DATE_FORMAT(t.course_end_date,'%Y-%m-%d') AS course_end_text,
    m.name,m.dosage,m.instructions,m.active,
    DATE_FORMAT(m.start_date,'%Y-%m-%d') AS schedule_start_text,
    DATE_FORMAT(m.end_date,'%Y-%m-%d') AS schedule_end_text FROM medicine_tracking t
    JOIN medications m ON m.id=t.medication_id WHERE t.user_id=? AND m.user_id=? AND m.active=1 FOR UPDATE`, [userId, userId]);
  if (!tracking.length) return [];
  const ids: number[] = [...new Set<number>(tracking.map((item: any) => Number(item.medication_id)))];
  const chunks: number[][] = [];
  for (let start = 0; start < ids.length; start += 200) chunks.push(ids.slice(start, start + 200));
  const timesByMedicine = new Map<number, string[]>();
  for (const chunk of chunks) {
    const [rows] = await db.query(`SELECT medication_id,TIME_FORMAT(time_of_day,'%H:%i') AS time_str
      FROM medication_times WHERE medication_id IN (${chunk.map(() => "?").join(",")}) ORDER BY medication_id,time_of_day`, chunk);
    for (const row of rows) {
      const id = Number(row.medication_id);
      const times = timesByMedicine.get(id) || [];
      times.push(String(row.time_str));
      timesByMedicine.set(id, times);
    }
  }
  const candidates: Array<{ item: any; target: { date: string; reason: "COURSE" | "STOCK"; dueDate: string } }> = [];
  for (const item of tracking) {
    const times = timesByMedicine.get(Number(item.medication_id)) || [];
    const stockDate = item.stock_enabled ? estimateStockExhaustion({
      remaining: Number(item.quantity), startDate: dateValue(item.schedule_start_text) || "", endDate: dateValue(item.schedule_end_text) || "",
      today, nowTime, times, quantityByTime: doseQuantities(item.quantity_by_time),
      quantityPerDose: item.quantity_per_dose == null ? null : Number(item.quantity_per_dose),
      prn: /\b(?:prn|as[- ]needed|when needed)\b/i.test(String(item.instructions || ""))
    }) : null;
    const target = reminderTarget(dateValue(item.course_end_text), stockDate);
    const scheduleEnd = dateValue(item.schedule_end_text);
    if (!target || !scheduleEnd || target.date > scheduleEnd || today < target.dueDate || today > target.date ||
        (today === target.dueDate && nowTime < "09:00")) continue;
    candidates.push({ item, target });
  }
  if (!candidates.length) return [];
  const firstTarget = candidates.reduce((min, candidate) => candidate.target.date < min ? candidate.target.date : min, candidates[0].target.date);
  const lastTarget = candidates.reduce((max, candidate) => candidate.target.date > max ? candidate.target.date : max, candidates[0].target.date);
  const candidateIds = [...new Set(candidates.map(({ item }) => Number(item.medication_id)))];
  const candidateChunks: number[][] = [];
  for (let start = 0; start < candidateIds.length; start += 200) candidateChunks.push(candidateIds.slice(start, start + 200));
  const prior = new Map<string, Set<number>>();
  for (const chunk of candidateChunks) {
    const [rows] = await db.query(`SELECT medication_id,cycle,DATE_FORMAT(target_date,'%Y-%m-%d') AS target_date,reason
      FROM medicine_refill_reminders WHERE user_id=? AND medication_id IN (${chunk.map(() => "?").join(",")})
        AND target_date BETWEEN ? AND ?`, [userId, ...chunk, firstTarget, lastTarget]);
    for (const row of rows) {
      const key = `${row.medication_id}:${dateValue(row.target_date)}:${row.reason}`;
      const cycles = prior.get(key) || new Set<number>();
      cycles.add(Number(row.cycle));
      prior.set(key, cycles);
    }
  }
  const inserted: typeof candidates = [];
  for (const { item, target } of candidates) {
    // A refill advances the cycle, but cannot make an identical reminder for
    // the same course/run-out date appear again immediately.
    const cycles = prior.get(`${item.medication_id}:${target.date}:${target.reason}`);
    if (cycles && [...cycles].some(cycle => cycle !== Number(item.cycle))) continue;
    inserted.push({ item, target });
  }
  if (!inserted.length) return [];
  for (let start = 0; start < inserted.length; start += 100) {
    const chunk = inserted.slice(start, start + 100);
    await db.query(`INSERT INTO medicine_refill_reminders
      (medication_id,user_id,cycle,target_date,due_date,reason)
      VALUES ${chunk.map(() => "(?,?,?,?,?,?)").join(",")} ON DUPLICATE KEY UPDATE
      target_date=IF(dismissed_at IS NULL AND superseded_at IS NULL,VALUES(target_date),target_date),
      due_date=IF(dismissed_at IS NULL AND superseded_at IS NULL,VALUES(due_date),due_date),
      reason=IF(dismissed_at IS NULL AND superseded_at IS NULL,VALUES(reason),reason)`,
      chunk.flatMap(({ item, target }) => [item.medication_id, userId, item.cycle, target.date, target.dueDate, target.reason]));
  }
  const active = new Map<string, any>();
  for (const chunk of candidateChunks) {
    const [rows] = await db.query(`SELECT id,medication_id,cycle,reason,DATE_FORMAT(target_date,'%Y-%m-%d') AS target_date
      FROM medicine_refill_reminders WHERE user_id=? AND medication_id IN (${chunk.map(() => "?").join(",")})
        AND dismissed_at IS NULL AND superseded_at IS NULL`, [userId, ...chunk]);
    for (const row of rows) active.set(`${row.medication_id}:${row.cycle}`, row);
  }
  const notices: any[] = [];
  for (const { item } of inserted) {
    const row = active.get(`${item.medication_id}:${item.cycle}`);
    if (row) notices.push({ id: row.id, medicationId: item.medication_id, medicineName: item.name,
      dosage: item.dosage, reason: row.reason, targetDate: row.target_date,
      daysRemaining: calendarDaysBetween(today, row.target_date) });
  }
  return notices.sort((a, b) => a.targetDate.localeCompare(b.targetDate) || a.medicineName.localeCompare(b.medicineName));
}
