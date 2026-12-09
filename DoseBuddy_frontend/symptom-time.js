function zonedParts(date, timeZone) {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone, year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
    }).formatToParts(date);
    return Object.fromEntries(parts.map(part => [part.type, part.value]));
}

function isValidCalendarTime(year, month, day, hour, minute) {
    if (year < 1000 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59) return false;
    const check = new Date(Date.UTC(year, month - 1, day, hour, minute));
    return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 &&
        check.getUTCDate() === day && check.getUTCHours() === hour && check.getUTCMinutes() === minute;
}

/** Convert a datetime-local wall time to UTC using the saved IANA zone. */
export function wallTimeToIso(value, timeZone) {
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(value || ""));
    if (!match) throw new Error("Choose a valid start date and time.");
    const [, yearText, monthText, dayText, hourText, minuteText] = match;
    const [year, month, day, hour, minute] = [yearText, monthText, dayText, hourText, minuteText].map(Number);
    if (!isValidCalendarTime(year, month, day, hour, minute)) throw new Error("Choose a valid start date and time.");
    try { new Intl.DateTimeFormat("en", { timeZone }).format(new Date(0)); }
    catch { throw new Error("Your saved time zone is invalid. Update it in profile settings."); }

    const target = Date.UTC(year, month - 1, day, hour, minute);
    const offsets = new Set();
    for (let delta = -36; delta <= 36; delta += 3) {
        const sample = target + delta * 60 * 60 * 1000;
        const parts = zonedParts(new Date(sample), timeZone);
        const represented = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day),
            Number(parts.hour), Number(parts.minute), Number(parts.second));
        offsets.add(Math.round((represented - sample) / 60_000) * 60_000);
    }
    const candidates = [...offsets]
        .map(offset => target - offset)
        .filter(candidate => {
            const parts = zonedParts(new Date(candidate), timeZone);
            return Number(parts.year) === year && Number(parts.month) === month && Number(parts.day) === day &&
                Number(parts.hour) === hour && Number(parts.minute) === minute;
        })
        .sort((a, b) => a - b);
    if (!candidates.length) throw new Error("That local time does not exist because clocks change in this time zone. Choose another time.");
    // During the repeated hour at a fall-back transition, use the earlier instant consistently.
    return new Date(candidates[0]).toISOString();
}

export function formatWallDateTime(instant, timeZone) {
    const parts = zonedParts(new Date(instant), timeZone);
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}
