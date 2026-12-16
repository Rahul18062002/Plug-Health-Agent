import { addDays } from './dates.js'

/**
 * The run schedule the team picks on the dashboard: off, daily, weekly or monthly, at a time of day (Asia/Kolkata).
 * Pure functions only (no clock, no I/O) so every rule is unit-tested.
 *
 * What a scheduled run checks (always complete days, never today):
 * - daily:   yesterday
 * - weekly:  the 7 days ending yesterday
 * - monthly: from the same day last month up to yesterday (28–31 days)
 */

export type Frequency = 'off' | 'daily' | 'weekly' | 'monthly'
export type Period = 'day' | 'week' | 'month'

export interface Schedule {
  frequency: Frequency
  /** "HH:MM", 24 h, Asia/Kolkata. */
  time: string
  /** 0 = Sunday … 6 = Saturday. Used by weekly. */
  weekday: number
  /** 1–28 (so every month has it). Used by monthly. */
  monthday: number
}

/** What the service did before schedules were selectable: every day at 09:00 IST. */
export const DEFAULT_SCHEDULE: Schedule = { frequency: 'daily', time: '09:00', weekday: 1, monthday: 1 }

export interface Window {
  period: Period
  /** First and last day checked, inclusive, YYYY-MM-DD. */
  start: string
  end: string
}

/** IST is UTC+05:30 all year (no daylight saving), so plain arithmetic is exact. */
const IST_OFFSET_MS = 330 * 60_000

export interface IstParts {
  date: string
  weekday: number
  monthday: number
  minutes: number
}

export function istParts(now: Date): IstParts {
  const d = new Date(now.getTime() + IST_OFFSET_MS)
  return {
    date: d.toISOString().slice(0, 10),
    weekday: d.getUTCDay(),
    monthday: d.getUTCDate(),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
  }
}

export const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
const toMinutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5))

export function validateSchedule(input: unknown): { ok: true; value: Schedule } | { ok: false; error: string } {
  if (!input || typeof input !== 'object') return { ok: false, error: 'Send a JSON object' }
  const o = input as Record<string, unknown>
  const frequency = o.frequency
  if (frequency !== 'off' && frequency !== 'daily' && frequency !== 'weekly' && frequency !== 'monthly')
    return { ok: false, error: 'frequency must be off, daily, weekly or monthly' }
  const time = o.time ?? DEFAULT_SCHEDULE.time
  if (typeof time !== 'string' || !TIME_RE.test(time)) return { ok: false, error: 'time must be HH:MM (24 hours)' }
  const weekday = o.weekday === undefined ? DEFAULT_SCHEDULE.weekday : Number(o.weekday)
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) return { ok: false, error: 'weekday must be 0 (Sunday) to 6 (Saturday)' }
  const monthday = o.monthday === undefined ? DEFAULT_SCHEDULE.monthday : Number(o.monthday)
  if (!Number.isInteger(monthday) || monthday < 1 || monthday > 28) return { ok: false, error: 'monthday must be 1 to 28' }
  return { ok: true, value: { frequency, time, weekday, monthday } }
}

/** Reads the stored JSON; anything missing or broken falls back to the default, so a bad value never stops runs. */
export function parseStoredSchedule(raw: string | undefined): Schedule {
  if (!raw) return { ...DEFAULT_SCHEDULE }
  try {
    const v = validateSchedule(JSON.parse(raw))
    return v.ok ? v.value : { ...DEFAULT_SCHEDULE }
  } catch {
    return { ...DEFAULT_SCHEDULE }
  }
}

/** The same calendar day one month earlier; a day the month lacks becomes that month's last day. */
export function sameDayLastMonth(date: string): string {
  const y = Number(date.slice(0, 4))
  const m = Number(date.slice(5, 7))
  const d = Number(date.slice(8, 10))
  const py = m === 1 ? y - 1 : y
  const pm = m === 1 ? 12 : m - 1
  const lastDay = new Date(Date.UTC(py, pm, 0)).getUTCDate()
  return `${py}-${String(pm).padStart(2, '0')}-${String(Math.min(d, lastDay)).padStart(2, '0')}`
}

/** The days a run on `today` (IST date) checks. */
export function windowFor(period: Period, today: string): Window {
  const end = addDays(today, -1)
  if (period === 'day') return { period, start: end, end }
  if (period === 'week') return { period, start: addDays(end, -6), end }
  return { period, start: sameDayLastMonth(today), end }
}

/** The window for a run that checks days up to and including `end` (manual runs name the last day). */
export function windowEndingOn(period: Period, end: string): Window {
  return windowFor(period, addDays(end, 1))
}

export const periodOf = (f: Exclude<Frequency, 'off'>): Period => (f === 'daily' ? 'day' : f === 'weekly' ? 'week' : 'month')

/** Does the schedule fire on this IST day? */
function firesOn(s: Schedule, p: IstParts): boolean {
  if (s.frequency === 'daily') return true
  if (s.frequency === 'weekly') return p.weekday === s.weekday
  if (s.frequency === 'monthly') return p.monthday === s.monthday
  return false
}

/**
 * The run key of a firing: the IST date it fires on. Stored after a run starts so the same firing never starts twice,
 * however often the host ticks.
 */
export function dueNow(s: Schedule, now: Date, lastKey: string | undefined): { due: boolean; key: string; window: Window | null } {
  const p = istParts(now)
  const key = p.date
  if (s.frequency === 'off' || !firesOn(s, p)) return { due: false, key, window: null }
  if (p.minutes < toMinutes(s.time)) return { due: false, key, window: null }
  if (lastKey === key) return { due: false, key, window: null }
  return { due: true, key, window: windowFor(periodOf(s.frequency), p.date) }
}

/** The next firing at or after `now`, as an IST date and time, or null when the schedule is off. */
export function nextRun(s: Schedule, now: Date, lastKey?: string): { date: string; time: string } | null {
  if (s.frequency === 'off') return null
  const p = istParts(now)
  for (let i = 0; i < 62; i++) {
    const date = addDays(p.date, i)
    const day = new Date(`${date}T00:00:00Z`)
    const parts: IstParts = { date, weekday: day.getUTCDay(), monthday: day.getUTCDate(), minutes: 0 }
    if (!firesOn(s, parts)) continue
    if (i === 0 && (p.minutes > toMinutes(s.time) || lastKey === date)) continue
    return { date, time: s.time }
  }
  return null
}

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const

/** One plain sentence for the dashboard. */
export function describeSchedule(s: Schedule): string {
  if (s.frequency === 'off') return 'Scheduled runs are off. Nothing runs by itself.'
  const when =
    s.frequency === 'daily'
      ? 'every day'
      : s.frequency === 'weekly'
        ? `every ${WEEKDAYS[s.weekday]}`
        : `on day ${s.monthday} of every month`
  const checks =
    s.frequency === 'daily' ? 'yesterday' : s.frequency === 'weekly' ? 'the last 7 days' : 'the last month (since the same day last month)'
  return `Runs ${when} at ${s.time} IST and checks ${checks}.`
}
