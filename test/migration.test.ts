import Database from 'better-sqlite3'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createRepo, openDb } from '../src/db/db.js'

// The schema of the first release: agent_runs without period and start_date. The live Embarko database looks like this.
const OLD_AGENT_RUNS = `
CREATE TABLE agent_runs (
  id INTEGER PRIMARY KEY, date TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'completed_no_report', 'incomplete', 'failed')),
  dry_run INTEGER NOT NULL DEFAULT 0, fixture TEXT, thread_id TEXT NOT NULL, message_id TEXT,
  followups INTEGER NOT NULL DEFAULT 0, tool_calls INTEGER NOT NULL DEFAULT 0, summary_ts TEXT,
  red INTEGER NOT NULL DEFAULT 0, orange INTEGER NOT NULL DEFAULT 0, white INTEGER NOT NULL DEFAULT 0,
  final_json TEXT, error TEXT
);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE memory (key TEXT PRIMARY KEY, note TEXT NOT NULL, updated_at TEXT NOT NULL, run_id INTEGER);
`

describe('database upgrade', () => {
  it('adds period and start_date to an existing database and keeps its runs, settings and memory', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'ph-')), 'old.sqlite')
    const old = new Database(path)
    old.exec(OLD_AGENT_RUNS)
    old.prepare(`INSERT INTO agent_runs (id, date, started_at, status, thread_id) VALUES (1, '2026-12-14', 'x', 'completed', 'run-2026-12-14-1')`).run()
    old.prepare(`INSERT INTO settings (key, value) VALUES ('slack_auth_id', 'auth-1')`).run()
    old.prepare(`INSERT INTO memory (key, note, updated_at) VALUES ('fleet:last_run', 'kept', 'x')`).run()
    old.close()

    const repo = createRepo(openDb(path))
    expect(repo.getRun(1)).toMatchObject({ id: 1, date: '2026-12-14', status: 'completed', period: 'day', start_date: null })
    expect(repo.getSetting('slack_auth_id')).toBe('auth-1')
    expect(repo.readMemory('fleet:last_run')?.note).toBe('kept')
    const week = repo.createRun({ date: '2026-12-19', startedAt: 'now', dryRun: false, fixture: null, period: 'week', startDate: '2026-12-13' })
    expect(week).toMatchObject({ period: 'week', start_date: '2026-12-13', date: '2026-12-19' })
  })

  it('opening an already-upgraded database again changes nothing', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'ph-')), 'twice.sqlite')
    const first = createRepo(openDb(path))
    first.createRun({ date: '2026-12-14', startedAt: 'now', dryRun: false, fixture: null })
    const second = createRepo(openDb(path))
    expect(second.recentRuns(5)).toHaveLength(1)
    expect(second.getRun(1)).toMatchObject({ period: 'day', start_date: null })
  })

  it('a one-day run stores no start_date, and an invalid period is refused by the database', () => {
    const repo = createRepo(openDb(':memory:'))
    expect(repo.createRun({ date: '2026-12-14', startedAt: 'now', dryRun: false, fixture: null, period: 'day', startDate: '2026-12-14' }).start_date).toBeNull()
    expect(() => repo.db.prepare(`UPDATE agent_runs SET period = 'year'`).run()).toThrow(/CHECK/)
  })
})
