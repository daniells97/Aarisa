// Operational dates are calendar days in America/Los_Angeles, as YYYY-MM-DD strings.
export const TZ = 'America/Los_Angeles';

export function todayLA(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);
}

/**
 * Sunday of the week containing `date`: Aarisa's weeks run Sunday to Saturday, as it pays its drivers (AAR-004,
 * Dec 16 2026; they ran Monday to Sunday before). Both clients' reports run Monday to Saturday, so each fits one week.
 */
export function weekStart(date: string): string {
  return addDays(date, -new Date(`${date}T12:00:00Z`).getUTCDay()); // 0 = Sunday
}

/** First week start on or after the 1st of a month ("2026-11" → Nov 1). */
export function firstWeekStartIn(month: string): string {
  const first = `${month}-01`;
  return weekStart(first) === first ? first : addDays(weekStart(first), 7);
}

export function formatDate(date: string, locale: string, opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', year: 'numeric' }) {
  return new Intl.DateTimeFormat(locale, { ...opts, timeZone: 'UTC' }).format(new Date(`${date}T12:00:00Z`));
}
