/** Date helpers. Dates are `YYYY-MM-DD` strings in Asia/Kolkata. */

export const TIME_ZONE = 'Asia/Kolkata'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export function isDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false
  const d = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value
}

/** Today's date in Asia/Kolkata. */
export function todayIST(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(now)
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

export function yesterdayIST(now: Date = new Date()): string {
  return addDays(todayIST(now), -1)
}

/** The inclusive window of `days` days that ends the day before `date`. */
export function windowBefore(date: string, days: number): { from: string; to: string } {
  return { from: addDays(date, -days), to: addDays(date, -1) }
}

/** The inclusive window of `days` days that ends on `date`. */
export function windowEnding(date: string, days: number): { from: string; to: string } {
  return { from: addDays(date, -(days - 1)), to: date }
}

/** How many days `start`..`end` holds, both included. */
export function daysInclusive(start: string, end: string): number {
  return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000) + 1
}
