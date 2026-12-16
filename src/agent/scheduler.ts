import type { Repo } from '../db/db.js'
import { DEFAULT_SCHEDULE, dueNow, istParts, nextRun, parseStoredSchedule, type Schedule, type Window } from '../lib/schedule.js'
import type { Runner } from './runner.js'

/**
 * The tick: the host (Embarko's scheduler, or an in-process timer) calls it every 15 minutes. It reads the team's
 * schedule from the settings table and starts a run only when one is due, so changing the schedule on the dashboard
 * needs no redeploy. A firing starts at most once: its IST date is stored before the run starts.
 */

export const SCHEDULE_SETTING = 'schedule'
export const LAST_FIRED_SETTING = 'schedule_last_fired'

export interface TickResult {
  started: boolean
  reason: string
  runId?: number
  window?: Window
}

export function loadSchedule(repo: Repo): Schedule {
  return parseStoredSchedule(repo.getSetting(SCHEDULE_SETTING))
}

/**
 * Saves a new schedule. If today's time has already passed, today is marked as done, so saving 09:00 at 15:00 does
 * not fire at once; if it is still ahead (for example moving 09:00 to 22:00), today's firing is allowed again.
 */
export function saveSchedule(repo: Repo, schedule: Schedule, now: Date): void {
  repo.setSetting(SCHEDULE_SETTING, JSON.stringify(schedule))
  const p = istParts(now)
  const [h, m] = schedule.time.split(':').map(Number)
  if (p.minutes >= h! * 60 + m!) repo.setSetting(LAST_FIRED_SETTING, p.date)
  else repo.deleteSetting(LAST_FIRED_SETTING)
}

/**
 * At startup: a database that has never had a schedule saved gets the default one saved now. This matters on the first
 * start of a version that has schedules, on a database whose daily run already happened today under the old
 * 09:00 timer: saving marks today as done, so the first tick does not start a second run.
 */
export function initSchedule(repo: Repo, now: Date): boolean {
  if (repo.getSetting(SCHEDULE_SETTING) !== undefined) return false
  saveSchedule(repo, { ...DEFAULT_SCHEDULE }, now)
  return true
}

export function scheduleStatus(repo: Repo, now: Date) {
  const schedule = loadSchedule(repo)
  const lastFired = repo.getSetting(LAST_FIRED_SETTING)
  return { schedule, lastFired: lastFired ?? null, next: nextRun(schedule, now, lastFired) }
}

export async function scheduleTick(deps: { repo: Repo; runner: Runner | null; now?: () => Date }): Promise<TickResult> {
  const { repo } = deps
  const now = (deps.now ?? (() => new Date()))()
  const schedule = loadSchedule(repo)
  const check = dueNow(schedule, now, repo.getSetting(LAST_FIRED_SETTING))
  if (!check.due || !check.window) return { started: false, reason: schedule.frequency === 'off' ? 'schedule is off' : 'not due' }
  if (!deps.runner) throw new Error('The agent is not configured, so the scheduled run cannot start')
  const running = repo.runningRun()
  if (running) return { started: false, reason: `run ${running.id} is still running; will try again at the next tick` }
  // Mark the firing first: a failing start must not retry every tick. The failed run is on the Runs page.
  repo.setSetting(LAST_FIRED_SETTING, check.key)
  const { window } = check
  const run = await deps.runner.start({ date: window.end, startDate: window.start, period: window.period, dryRun: false })
  return { started: true, reason: 'started', runId: run.id, window }
}
