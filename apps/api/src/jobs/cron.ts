/**
 * Minimal 5-field cron matcher (minute hour day-of-month month day-of-week)
 * for the `schedules` table: supports star, numbers, comma lists and step
 * syntax (star-slash-n). Matches against wall-clock time — pass a Date
 * already converted with wallClock() for non-UTC schedules.
 */
interface Field {
  /** null = wildcard; otherwise the explicit set of allowed values. */
  values: Set<number> | null;
  step: number;
}

function parseField(raw: string, min: number, max: number): Field {
  if (raw === "*") return { values: null, step: 1 };
  if (raw.startsWith("*/")) {
    const step = Number(raw.slice(2));
    if (!Number.isFinite(step) || step < 1) throw new Error(`invalid cron field: ${raw}`);
    return { values: null, step };
  }
  const values = new Set<number>();
  for (const part of raw.split(",")) {
    const n = Number(part);
    if (!Number.isFinite(n) || n < min || n > max) {
      throw new Error(`invalid cron field: ${raw}`);
    }
    values.add(n);
  }
  if (values.size === 0) throw new Error(`invalid cron field: ${raw}`);
  return { values, step: 1 };
}

function fieldMatches(f: Field, value: number, alt?: number): boolean {
  if (f.values === null) return value % f.step === 0;
  if (f.values.has(value)) return true;
  return alt !== undefined && f.values.has(alt);
}

export function cronMatches(expr: string, date: Date): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`invalid cron expression: ${expr}`);
  const [minute, hour, dom, month, dow] = parts as [string, string, string, string, string];

  const m = parseField(minute, 0, 59);
  const h = parseField(hour, 0, 23);
  const d = parseField(dom, 1, 31);
  const mo = parseField(month, 1, 12);
  const w = parseField(dow, 0, 7); // 0 and 7 are both Sunday

  if (!fieldMatches(m, date.getUTCMinutes())) return false;
  if (!fieldMatches(h, date.getUTCHours())) return false;
  if (!fieldMatches(mo, date.getUTCMonth() + 1)) return false;

  const domOk = fieldMatches(d, date.getUTCDate());
  const dowOk = fieldMatches(w, date.getUTCDay(), date.getUTCDay() === 0 ? 7 : undefined);
  const domRestricted = d.values !== null || d.step > 1;
  const dowRestricted = w.values !== null || w.step > 1;
  // Standard cron: when both day fields are restricted, either may match.
  if (domRestricted && dowRestricted) return domOk || dowOk;
  return domOk && dowOk;
}

/**
 * Converts an instant to a Date whose UTC fields carry the wall-clock time
 * in `timeZone` (e.g. 7:00 in the owner's zone), so cronMatches can stay
 * UTC-only. Unknown timezones fall back to UTC.
 */
export function wallClock(date: Date, timeZone: string): Date {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(date);
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? "0");
    return new Date(
      Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")),
    );
  } catch {
    return date;
  }
}
