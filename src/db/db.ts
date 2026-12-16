import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { SCHEMA_SQL } from './schema.js'

export type ItemType = 'action' | 'trigger'

export interface PlugRow {
  plugin_id: string
  name: string
  tier: number
  owner_slack_id: string | null
  enabled: number
  last_seen_runs: number
}

export interface VersionDailyRow {
  date: string
  plugin_id: string
  item_type: ItemType
  item_name: string
  action_id: string
  version_id: string
  version_label: string
  is_current: number
  runs: number
  errors: number
  error_rate: number
}

export interface MemoryRow {
  key: string
  note: string
  updated_at: string
  run_id: number | null
}

/**
 * completed: summary posted and final report received. completed_no_report: summary posted, but no usable final
 * report (webhook never came and history had no answer, or the answer did not parse). incomplete: no summary.
 */
export type RunStatus = 'running' | 'completed' | 'completed_no_report' | 'incomplete' | 'failed'

export interface AgentRunRow {
  id: number
  date: string
  started_at: string
  finished_at: string | null
  status: RunStatus
  dry_run: number
  fixture: string | null
  period: 'day' | 'week' | 'month'
  start_date: string | null
  thread_id: string
  message_id: string | null
  followups: number
  tool_calls: number
  summary_ts: string | null
  red: number
  orange: number
  white: number
  final_json: string | null
  error: string | null
}

export interface ToolCallRow {
  id: number
  run_id: number
  seq: number
  name: string
  args_json: string
  duration_ms: number
  result_bytes: number
  ok: number
  error: string | null
  at: string
}

export type SlackKind = 'alert' | 'summary' | 'reply' | 'guard' | 'dry_run'

export interface SlackPostRow {
  ts: string
  run_id: number | null
  kind: SlackKind
  intended_kind: string | null
  thread_ts: string | null
  text_redacted: string
  at: string
}

export type Db = Database.Database

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path)
  db.pragma('journal_mode = WAL')
  db.exec(SCHEMA_SQL)
  migrate(db)
  return db
}

/** Columns added after the first release: databases made by an older version get them here (idempotent). */
function migrate(db: Db): void {
  const cols = (db.prepare(`PRAGMA table_info(agent_runs)`).all() as Array<{ name: string }>).map((c) => c.name)
  if (!cols.includes('period')) db.exec(`ALTER TABLE agent_runs ADD COLUMN period TEXT NOT NULL DEFAULT 'day'`)
  if (!cols.includes('start_date')) db.exec(`ALTER TABLE agent_runs ADD COLUMN start_date TEXT`)
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`)

export function createRepo(db: Db) {
  return {
    db,

    // ---- plugs ----
    /** Upserts name, tier and runs. Never overwrites owner_slack_id or enabled. */
    upsertPlugs(rows: Array<Pick<PlugRow, 'plugin_id' | 'name' | 'tier' | 'last_seen_runs'>>): void {
      const stmt = db.prepare(
        `INSERT INTO plugs (plugin_id, name, tier, last_seen_runs) VALUES (@plugin_id, @name, @tier, @last_seen_runs)
         ON CONFLICT (plugin_id) DO UPDATE SET name = excluded.name, tier = excluded.tier,
           last_seen_runs = excluded.last_seen_runs`,
      )
      db.transaction((items: typeof rows) => items.forEach((r) => stmt.run(r)))(rows)
    },
    getPlug(pluginId: string): PlugRow | undefined {
      return db.prepare(`SELECT * FROM plugs WHERE plugin_id = ?`).get(pluginId) as PlugRow | undefined
    },
    allPlugs(): PlugRow[] {
      return db.prepare(`SELECT * FROM plugs ORDER BY tier, last_seen_runs DESC`).all() as PlugRow[]
    },
    disabledPlugIds(): Set<string> {
      const rows = db.prepare(`SELECT plugin_id FROM plugs WHERE enabled = 0`).all() as Array<{ plugin_id: string }>
      return new Set(rows.map((r) => r.plugin_id))
    },

    // ---- version_daily ----
    upsertVersionDaily(rows: VersionDailyRow[]): void {
      const stmt = db.prepare(
        `INSERT INTO version_daily (date, plugin_id, item_type, item_name, action_id, version_id, version_label,
           is_current, runs, errors, error_rate)
         VALUES (@date, @plugin_id, @item_type, @item_name, @action_id, @version_id, @version_label,
           @is_current, @runs, @errors, @error_rate)
         ON CONFLICT (date, version_id) DO UPDATE SET plugin_id = excluded.plugin_id, item_type = excluded.item_type,
           item_name = excluded.item_name, action_id = excluded.action_id, version_label = excluded.version_label,
           is_current = excluded.is_current, runs = excluded.runs, errors = excluded.errors,
           error_rate = excluded.error_rate`,
      )
      db.transaction((items: VersionDailyRow[]) => items.forEach((r) => stmt.run(r)))(rows)
    },
    plugHistory(pluginId: string, fromDate: string): VersionDailyRow[] {
      return db
        .prepare(`SELECT * FROM version_daily WHERE plugin_id = ? AND date >= ? ORDER BY date, item_name, version_label`)
        .all(pluginId, fromDate) as VersionDailyRow[]
    },

    // ---- memory ----
    readMemory(key: string): MemoryRow | undefined {
      return db.prepare(`SELECT * FROM memory WHERE key = ?`).get(key) as MemoryRow | undefined
    },
    searchMemory(query: string, limit: number): MemoryRow[] {
      const like = `%${escapeLike(query)}%`
      return db
        .prepare(
          `SELECT * FROM memory WHERE key LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\'
           ORDER BY updated_at DESC LIMIT ?`,
        )
        .all(like, like, limit) as MemoryRow[]
    },
    writeMemory(key: string, note: string, runId: number | null, at: string): void {
      db.prepare(
        `INSERT INTO memory (key, note, updated_at, run_id) VALUES (?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET note = excluded.note, updated_at = excluded.updated_at, run_id = excluded.run_id`,
      ).run(key, note, at, runId)
    },
    listMemoryKeys(prefix: string | undefined, limit: number): Array<{ key: string; updated_at: string }> {
      if (prefix) {
        return db
          .prepare(`SELECT key, updated_at FROM memory WHERE key LIKE ? ESCAPE '\\' ORDER BY key LIMIT ?`)
          .all(`${escapeLike(prefix)}%`, limit) as Array<{ key: string; updated_at: string }>
      }
      return db.prepare(`SELECT key, updated_at FROM memory ORDER BY key LIMIT ?`).all(limit) as Array<{
        key: string
        updated_at: string
      }>
    },
    allMemory(): MemoryRow[] {
      return db.prepare(`SELECT * FROM memory ORDER BY key`).all() as MemoryRow[]
    },

    // ---- agent_runs ----
    createRun(r: {
      date: string
      startedAt: string
      dryRun: boolean
      fixture: string | null
      period?: 'day' | 'week' | 'month'
      startDate?: string | null
    }): AgentRunRow {
      const info = db
        .prepare(
          `INSERT INTO agent_runs (date, started_at, dry_run, fixture, period, start_date, thread_id) VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
        )
        .run(r.date, r.startedAt, r.dryRun ? 1 : 0, r.fixture, r.period ?? 'day', r.startDate && r.startDate !== r.date ? r.startDate : null)
      const id = Number(info.lastInsertRowid)
      const threadId = `run-${r.date}-${id}`
      db.prepare(`UPDATE agent_runs SET thread_id = ? WHERE id = ?`).run(threadId, id)
      return this.getRun(id)!
    },
    getRun(id: number): AgentRunRow | undefined {
      return db.prepare(`SELECT * FROM agent_runs WHERE id = ?`).get(id) as AgentRunRow | undefined
    },
    runningRun(): AgentRunRow | undefined {
      return db.prepare(`SELECT * FROM agent_runs WHERE status = 'running' ORDER BY id DESC LIMIT 1`).get() as
        | AgentRunRow
        | undefined
    },
    updateRun(id: number, fields: Partial<Omit<AgentRunRow, 'id'>>): void {
      const keys = Object.keys(fields)
      if (keys.length === 0) return
      const sets = keys.map((k) => `${k} = @${k}`).join(', ')
      db.prepare(`UPDATE agent_runs SET ${sets} WHERE id = @id`).run({ ...fields, id })
    },
    /** Atomically takes the next tool-call slot. Returns the 1-based seq, or null when the budget is used. */
    takeToolSlot(runId: number, max: number): number | null {
      const info = db
        .prepare(`UPDATE agent_runs SET tool_calls = tool_calls + 1 WHERE id = ? AND tool_calls < ?`)
        .run(runId, max)
      if (info.changes === 0) return null
      return (db.prepare(`SELECT tool_calls FROM agent_runs WHERE id = ?`).get(runId) as { tool_calls: number })
        .tool_calls
    },
    /** The one slot past the budget, used only for the run's summary. */
    takeSummarySlot(runId: number): number {
      db.prepare(`UPDATE agent_runs SET tool_calls = tool_calls + 1 WHERE id = ?`).run(runId)
      return (db.prepare(`SELECT tool_calls FROM agent_runs WHERE id = ?`).get(runId) as { tool_calls: number }).tool_calls
    },
    recentRuns(limit = 30): AgentRunRow[] {
      return db.prepare(`SELECT * FROM agent_runs ORDER BY id DESC LIMIT ?`).all(limit) as AgentRunRow[]
    },
    lastFinishedRun(): AgentRunRow | undefined {
      return db
        .prepare(`SELECT * FROM agent_runs WHERE status != 'running' ORDER BY id DESC LIMIT 1`)
        .get() as AgentRunRow | undefined
    },

    // ---- tool_calls ----
    logToolCall(r: Omit<ToolCallRow, 'id'>): void {
      db.prepare(
        `INSERT INTO tool_calls (run_id, seq, name, args_json, duration_ms, result_bytes, ok, error, at)
         VALUES (@run_id, @seq, @name, @args_json, @duration_ms, @result_bytes, @ok, @error, @at)`,
      ).run(r)
    },
    toolCalls(runId: number): ToolCallRow[] {
      return db.prepare(`SELECT * FROM tool_calls WHERE run_id = ? ORDER BY id`).all(runId) as ToolCallRow[]
    },

    // ---- slack_posts ----
    saveSlackPost(r: SlackPostRow): void {
      db.prepare(
        `INSERT INTO slack_posts (ts, run_id, kind, intended_kind, thread_ts, text_redacted, at)
         VALUES (@ts, @run_id, @kind, @intended_kind, @thread_ts, @text_redacted, @at)`,
      ).run(r)
    },
    getSlackPost(ts: string): SlackPostRow | undefined {
      return db.prepare(`SELECT * FROM slack_posts WHERE ts = ?`).get(ts) as SlackPostRow | undefined
    },
    slackPosts(runId: number): SlackPostRow[] {
      return db.prepare(`SELECT * FROM slack_posts WHERE run_id = ? ORDER BY at`).all(runId) as SlackPostRow[]
    },
    /** Whether this run already has its summary (posted, or captured in a dry run). */
    hasSummary(runId: number): boolean {
      return (
        db
          .prepare(
            `SELECT 1 FROM slack_posts WHERE run_id = ? AND (kind = 'summary' OR (kind = 'dry_run' AND intended_kind = 'summary'))`,
          )
          .get(runId) !== undefined
      )
    },

    // ---- settings ----
    getSetting(key: string): string | undefined {
      const row = db.prepare(`SELECT value FROM settings WHERE key = ?`).get(key) as { value: string } | undefined
      return row?.value
    },
    setSetting(key: string, value: string): void {
      db.prepare(
        `INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      ).run(key, value)
    },
    deleteSetting(key: string): void {
      db.prepare(`DELETE FROM settings WHERE key = ?`).run(key)
    },
  }
}

export type Repo = ReturnType<typeof createRepo>
