import { describe, expect, it, vi } from 'vitest'
import { LAST_FIRED_SETTING, SCHEDULE_SETTING, loadSchedule, saveSchedule, scheduleStatus, scheduleTick } from '../src/agent/scheduler.js'
import type { Runner } from '../src/agent/runner.js'
import { createRepo, openDb } from '../src/db/db.js'
import type { Schedule } from '../src/lib/schedule.js'

const ist = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+05:30`)

function setup(schedule?: Schedule) {
  const repo = createRepo(openDb(':memory:'))
  const runner = {
    start: vi.fn(async (o: { date: string; startDate?: string | null; period?: 'day' | 'week' | 'month'; dryRun: boolean }) =>
      repo.createRun({ date: o.date, startedAt: 'now', dryRun: o.dryRun, fixture: null, period: o.period, startDate: o.startDate }),
    ),
  } as unknown as Runner
  if (schedule) saveSchedule(repo, schedule, ist('2026-01-01', '00:00'))
  return { repo, runner, start: runner.start as ReturnType<typeof vi.fn> }
}
const sch = (o: Partial<Schedule>): Schedule => ({ frequency: 'daily', time: '22:00', weekday: 1, monthday: 1, ...o })

describe('scheduleTick', () => {
  it('with nothing saved it keeps the old behaviour: daily at 09:00 IST', async () => {
    const { repo, runner, start } = setup()
    expect((await scheduleTick({ repo, runner, now: () => ist('2026-12-16', '08:45') })).started).toBe(false)
    const out = await scheduleTick({ repo, runner, now: () => ist('2026-12-16', '09:00') })
    expect(out).toMatchObject({ started: true, window: { period: 'day', start: '2026-12-15', end: '2026-12-15' } })
    expect(start).toHaveBeenCalledWith({ date: '2026-12-15', startDate: '2026-12-15', period: 'day', dryRun: false })
  })

  it('starts a daily 22:00 run once, however many ticks come', async () => {
    const { repo, runner, start } = setup(sch({}))
    const at = (t: string) => scheduleTick({ repo, runner, now: () => ist('2026-12-16', t) })
    expect((await at('21:45')).started).toBe(false)
    expect((await at('22:00')).started).toBe(true)
    repo.updateRun(repo.runningRun()!.id, { status: 'completed' })
    expect((await at('22:15')).started).toBe(false)
    expect((await at('23:45')).started).toBe(false)
    expect(start).toHaveBeenCalledTimes(1)
    expect(repo.getSetting(LAST_FIRED_SETTING)).toBe('2026-12-16')
    // and again the next day
    expect((await scheduleTick({ repo, runner, now: () => ist('2026-12-17', '22:00') })).started).toBe(true)
    expect(start).toHaveBeenCalledTimes(2)
  })

  it('weekly runs on its weekday only, with a 7-day window', async () => {
    const { repo, runner, start } = setup(sch({ frequency: 'weekly', weekday: 0 })) // Sunday; 2026-12-20 is a Sunday
    expect((await scheduleTick({ repo, runner, now: () => ist('2026-12-19', '22:00') })).started).toBe(false)
    expect((await scheduleTick({ repo, runner, now: () => ist('2026-12-20', '22:00') })).started).toBe(true)
    expect(start).toHaveBeenCalledWith({ date: '2026-12-19', startDate: '2026-12-13', period: 'week', dryRun: false })
    const run = repo.runningRun()!
    expect(run).toMatchObject({ period: 'week', start_date: '2026-12-13', date: '2026-12-19' })
  })

  it('monthly runs on its day with a window back to the same day last month', async () => {
    const { repo, runner, start } = setup(sch({ frequency: 'monthly', monthday: 3 }))
    expect((await scheduleTick({ repo, runner, now: () => ist('2026-12-02', '22:00') })).started).toBe(false)
    expect((await scheduleTick({ repo, runner, now: () => ist('2026-12-03', '22:00') })).started).toBe(true)
    expect(start).toHaveBeenCalledWith({ date: '2026-12-02', startDate: '2026-11-03', period: 'month', dryRun: false })
  })

  it('off starts nothing', async () => {
    const { repo, runner, start } = setup(sch({ frequency: 'off' }))
    expect(await scheduleTick({ repo, runner, now: () => ist('2026-12-16', '23:00') })).toEqual({ started: false, reason: 'schedule is off' })
    expect(start).not.toHaveBeenCalled()
  })

  it('waits while another run is going and tries again at a later tick, without losing the firing', async () => {
    const { repo, runner, start } = setup(sch({}))
    const busy = repo.createRun({ date: '2026-12-14', startedAt: 'now', dryRun: true, fixture: null })
    const first = await scheduleTick({ repo, runner, now: () => ist('2026-12-16', '22:00') })
    expect(first.started).toBe(false)
    expect(first.reason).toMatch(new RegExp(`run ${busy.id} is still running`))
    expect(repo.getSetting(LAST_FIRED_SETTING)).not.toBe('2026-12-16')
    repo.updateRun(busy.id, { status: 'completed' })
    expect((await scheduleTick({ repo, runner, now: () => ist('2026-12-16', '22:15') })).started).toBe(true)
    expect(start).toHaveBeenCalledTimes(1)
  })

  it('a failing start is not retried every 15 minutes, and the error is raised for the host to report', async () => {
    const { repo, start, runner } = setup(sch({}))
    start.mockRejectedValueOnce(new Error('viaSocket AI is down'))
    await expect(scheduleTick({ repo, runner, now: () => ist('2026-12-16', '22:00') })).rejects.toThrow(/AI is down/)
    expect((await scheduleTick({ repo, runner, now: () => ist('2026-12-16', '22:15') })).started).toBe(false)
    expect(start).toHaveBeenCalledTimes(1)
  })

  it('throws when a run is due but there is no runner (setup mode)', async () => {
    const { repo } = setup(sch({}))
    await expect(scheduleTick({ repo, runner: null, now: () => ist('2026-12-16', '22:00') })).rejects.toThrow(/not configured/)
  })
})

describe('saveSchedule', () => {
  it('saving a time that already passed today does not fire at once', async () => {
    const { repo, runner, start } = setup()
    saveSchedule(repo, sch({ time: '09:00' }), ist('2026-12-16', '15:00'))
    expect((await scheduleTick({ repo, runner, now: () => ist('2026-12-16', '15:15') })).started).toBe(false)
    expect(start).not.toHaveBeenCalled()
    expect((await scheduleTick({ repo, runner, now: () => ist('2026-12-17', '09:00') })).started).toBe(true)
  })

  it('moving the time to later today (09:00 → 22:00 after the 09:00 run) allows tonight\'s run', async () => {
    const { repo, runner, start } = setup()
    await scheduleTick({ repo, runner, now: () => ist('2026-12-16', '09:00') })
    repo.updateRun(repo.runningRun()!.id, { status: 'completed' })
    saveSchedule(repo, sch({ time: '22:00' }), ist('2026-12-16', '12:00'))
    expect((await scheduleTick({ repo, runner, now: () => ist('2026-12-16', '22:00') })).started).toBe(true)
    expect(start).toHaveBeenCalledTimes(2)
  })

  it('stores the schedule and reports the next run', () => {
    const { repo } = setup()
    saveSchedule(repo, sch({ frequency: 'weekly', weekday: 5, time: '22:00' }), ist('2026-12-16', '10:00'))
    expect(JSON.parse(repo.getSetting(SCHEDULE_SETTING)!)).toMatchObject({ frequency: 'weekly', weekday: 5 })
    expect(loadSchedule(repo).frequency).toBe('weekly')
    expect(scheduleStatus(repo, ist('2026-12-16', '10:00')).next).toEqual({ date: '2026-12-18', time: '22:00' })
  })
})

import { initSchedule } from '../src/agent/scheduler.js'

describe('initSchedule (first start of a database that never had a schedule)', () => {
  it('after 09:00 it marks today as done, so the first tick does not start a second run', async () => {
    const { repo, runner, start } = setup()
    expect(initSchedule(repo, ist('2026-12-16', '16:51'))).toBe(true)
    expect((await scheduleTick({ repo, runner, now: () => ist('2026-12-16', '16:51') })).started).toBe(false)
    expect((await scheduleTick({ repo, runner, now: () => ist('2026-12-16', '23:45') })).started).toBe(false)
    expect(start).not.toHaveBeenCalled()
    expect((await scheduleTick({ repo, runner, now: () => ist('2026-12-17', '09:00') })).started).toBe(true)
  })

  it('before 09:00 it leaves today\'s run to happen at 09:00', async () => {
    const { repo, runner, start } = setup()
    initSchedule(repo, ist('2026-12-16', '07:00'))
    expect((await scheduleTick({ repo, runner, now: () => ist('2026-12-16', '07:15') })).started).toBe(false)
    expect((await scheduleTick({ repo, runner, now: () => ist('2026-12-16', '09:00') })).started).toBe(true)
    expect(start).toHaveBeenCalledTimes(1)
  })

  it('never changes a schedule the team already saved', () => {
    const { repo } = setup()
    saveSchedule(repo, { frequency: 'weekly', time: '22:00', weekday: 5, monthday: 1 }, ist('2026-12-16', '10:00'))
    expect(initSchedule(repo, ist('2026-12-17', '10:00'))).toBe(false)
    expect(loadSchedule(repo)).toMatchObject({ frequency: 'weekly', weekday: 5 })
  })
})
