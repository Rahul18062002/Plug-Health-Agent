import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SCHEDULE,
  describeSchedule,
  dueNow,
  istParts,
  nextRun,
  parseStoredSchedule,
  sameDayLastMonth,
  validateSchedule,
  windowEndingOn,
  windowFor,
  type Schedule,
} from '../src/lib/schedule.js'

// IST = UTC+05:30. 22:00 IST is 16:30 UTC the same day; 09:00 IST is 03:30 UTC.
const ist = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+05:30`)
const daily = (time = '22:00'): Schedule => ({ ...DEFAULT_SCHEDULE, frequency: 'daily', time })
const weekly = (weekday: number, time = '22:00'): Schedule => ({ ...DEFAULT_SCHEDULE, frequency: 'weekly', weekday, time })
const monthly = (monthday: number, time = '22:00'): Schedule => ({ ...DEFAULT_SCHEDULE, frequency: 'monthly', monthday, time })

describe('validateSchedule', () => {
  it('accepts every frequency and fills defaults', () => {
    expect(validateSchedule({ frequency: 'daily', time: '22:00' })).toEqual({ ok: true, value: { frequency: 'daily', time: '22:00', weekday: 1, monthday: 1 } })
    expect(validateSchedule({ frequency: 'weekly', time: '07:15', weekday: 0 })).toMatchObject({ ok: true, value: { weekday: 0 } })
    expect(validateSchedule({ frequency: 'monthly', time: '23:45', monthday: 28 })).toMatchObject({ ok: true, value: { monthday: 28 } })
    expect(validateSchedule({ frequency: 'off' })).toMatchObject({ ok: true })
  })

  it('rejects bad values with a reason', () => {
    for (const bad of [
      null,
      'daily',
      {},
      { frequency: 'hourly' },
      { frequency: 'daily', time: '24:00' },
      { frequency: 'daily', time: '9:00' },
      { frequency: 'daily', time: '22:60' },
      { frequency: 'weekly', weekday: 7 },
      { frequency: 'weekly', weekday: -1 },
      { frequency: 'weekly', weekday: 1.5 },
      { frequency: 'monthly', monthday: 0 },
      { frequency: 'monthly', monthday: 29 },
      { frequency: 'monthly', monthday: 31 },
    ]) {
      const v = validateSchedule(bad)
      expect(v.ok, JSON.stringify(bad)).toBe(false)
      if (!v.ok) expect(v.error.length).toBeGreaterThan(5)
    }
  })

  it('a broken stored value falls back to the default instead of stopping runs', () => {
    expect(parseStoredSchedule(undefined)).toEqual(DEFAULT_SCHEDULE)
    expect(parseStoredSchedule('not json')).toEqual(DEFAULT_SCHEDULE)
    expect(parseStoredSchedule('{"frequency":"weekly","time":"99:99"}')).toEqual(DEFAULT_SCHEDULE)
    expect(parseStoredSchedule(JSON.stringify(weekly(3, '10:00')))).toEqual(weekly(3, '10:00'))
  })
})

describe('IST clock', () => {
  it('moves to the next IST day at 18:30 UTC', () => {
    expect(istParts(new Date('2026-12-15T18:29:00Z'))).toMatchObject({ date: '2026-12-15', minutes: 23 * 60 + 59 })
    expect(istParts(new Date('2026-12-15T18:30:00Z'))).toMatchObject({ date: '2026-12-16', minutes: 0, weekday: 3 })
  })
})

describe('windows', () => {
  it('daily checks yesterday, weekly the 7 days ending yesterday', () => {
    expect(windowFor('day', '2026-12-16')).toEqual({ period: 'day', start: '2026-12-15', end: '2026-12-15' })
    expect(windowFor('week', '2026-12-16')).toEqual({ period: 'week', start: '2026-12-09', end: '2026-12-15' })
  })

  it('monthly runs from the same day last month to yesterday, never more than 31 days', () => {
    expect(windowFor('month', '2026-12-15')).toEqual({ period: 'month', start: '2026-11-15', end: '2026-12-14' })
    expect(windowFor('month', '2027-01-10')).toEqual({ period: 'month', start: '2026-12-10', end: '2027-01-09' })
    expect(windowFor('month', '2026-03-01')).toEqual({ period: 'month', start: '2026-02-01', end: '2026-02-28' })
    for (let m = 1; m <= 12; m++) for (let d = 1; d <= 28; d++) {
      const today = `2026-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
      const w = windowFor('month', today)
      const days = (Date.parse(w.end) - Date.parse(w.start)) / 86_400_000 + 1
      expect(days, today).toBeGreaterThanOrEqual(28)
      expect(days, today).toBeLessThanOrEqual(31)
    }
  })

  it('same day last month clamps to the month end and crosses the year', () => {
    expect(sameDayLastMonth('2026-03-31')).toBe('2026-02-28')
    expect(sameDayLastMonth('2024-03-31')).toBe('2024-02-29')
    expect(sameDayLastMonth('2026-01-05')).toBe('2025-12-05')
    expect(sameDayLastMonth('2026-05-31')).toBe('2026-04-30')
  })

  it('a manual run names the last day and gets the same window', () => {
    expect(windowEndingOn('week', '2026-12-15')).toEqual(windowFor('week', '2026-12-16'))
    expect(windowEndingOn('day', '2026-12-15')).toEqual({ period: 'day', start: '2026-12-15', end: '2026-12-15' })
  })
})

describe('dueNow: daily at 22:00', () => {
  const s = daily('22:00')
  it('is not due before the time, due from the time on, and only once per day', () => {
    expect(dueNow(s, ist('2026-12-16', '21:59'), undefined).due).toBe(false)
    const at = dueNow(s, ist('2026-12-16', '22:00'), undefined)
    expect(at).toMatchObject({ due: true, key: '2026-12-16', window: { period: 'day', start: '2026-12-15', end: '2026-12-15' } })
    expect(dueNow(s, ist('2026-12-16', '22:15'), undefined).due).toBe(true) // a missed tick is made up the same day
    expect(dueNow(s, ist('2026-12-16', '22:15'), '2026-12-16').due).toBe(false)
    expect(dueNow(s, ist('2026-12-17', '22:00'), '2026-12-16').due).toBe(true)
  })

  it('a 22:00 IST run happens on the right IST day even though it is the afternoon in UTC', () => {
    // 16:30 UTC on the 16th is 22:00 IST on the 16th.
    expect(dueNow(s, new Date('2026-12-16T16:30:00Z'), undefined)).toMatchObject({ due: true, key: '2026-12-16' })
    // 00:10 IST on the 17th is the next day's key: not the same firing.
    expect(dueNow(s, new Date('2026-12-16T18:40:00Z'), '2026-12-16').due).toBe(false)
  })

  it('off never fires', () => {
    expect(dueNow({ ...s, frequency: 'off' }, ist('2026-12-16', '23:00'), undefined).due).toBe(false)
  })
})

describe('dueNow: weekly and monthly', () => {
  it('weekly fires only on its weekday and checks the last 7 days', () => {
    const s = weekly(1, '22:00') // Monday; 2026-12-14 is a Monday
    expect(dueNow(s, ist('2026-12-14', '22:00'), undefined)).toMatchObject({ due: true, window: { period: 'week', start: '2026-12-07', end: '2026-12-13' } })
    for (const d of ['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20']) {
      expect(dueNow(s, ist(d, '22:30'), undefined).due, d).toBe(false)
    }
    expect(dueNow(s, ist('2026-12-21', '22:00'), '2026-12-14').due).toBe(true)
  })

  it('monthly fires on its day of the month and checks since the same day last month', () => {
    const s = monthly(15, '22:00')
    expect(dueNow(s, ist('2026-12-15', '22:00'), undefined)).toMatchObject({ due: true, window: { period: 'month', start: '2026-11-15', end: '2026-12-14' } })
    expect(dueNow(s, ist('2026-12-14', '23:00'), undefined).due).toBe(false)
    expect(dueNow(s, ist('2026-12-16', '23:00'), undefined).due).toBe(false)
    expect(dueNow(s, ist('2027-01-15', '22:00'), '2026-12-15')).toMatchObject({ due: true, window: { start: '2026-12-15', end: '2027-01-14' } })
  })

  it('monthly on day 28 fires every month, including February', () => {
    expect(dueNow(monthly(28), ist('2027-02-28', '22:00'), undefined).due).toBe(true)
  })
})

describe('nextRun', () => {
  it('finds today when the time is still ahead, tomorrow when it has passed or already fired', () => {
    expect(nextRun(daily('22:00'), ist('2026-12-16', '10:00'))).toEqual({ date: '2026-12-16', time: '22:00' })
    expect(nextRun(daily('22:00'), ist('2026-12-16', '22:30'))).toEqual({ date: '2026-12-17', time: '22:00' })
    expect(nextRun(daily('22:00'), ist('2026-12-16', '10:00'), '2026-12-16')).toEqual({ date: '2026-12-17', time: '22:00' })
  })
  it('finds the next matching weekday and month day', () => {
    expect(nextRun(weekly(5, '22:00'), ist('2026-12-16', '10:00'))).toEqual({ date: '2026-12-18', time: '22:00' }) // Friday
    expect(nextRun(monthly(1, '22:00'), ist('2026-12-16', '10:00'))).toEqual({ date: '2027-01-01', time: '22:00' })
    expect(nextRun({ ...daily(), frequency: 'off' }, ist('2026-12-16', '10:00'))).toBeNull()
  })
})

describe('describeSchedule', () => {
  it('says in one sentence what will happen', () => {
    expect(describeSchedule(daily('22:00'))).toBe('Runs every day at 22:00 IST and checks yesterday.')
    expect(describeSchedule(weekly(0, '22:00'))).toMatch(/every Sunday at 22:00 IST and checks the last 7 days/)
    expect(describeSchedule(monthly(5, '22:00'))).toMatch(/day 5 of every month at 22:00 IST and checks the last month/)
    expect(describeSchedule({ ...daily(), frequency: 'off' })).toMatch(/off/)
  })
})
