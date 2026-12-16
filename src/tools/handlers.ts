import { z } from 'zod'
import { LIMITS } from '../config/limits.js'
import type { AgentRunRow, Repo, SlackKind } from '../db/db.js'
import type { SlackPoster } from '../embed/slack.js'
import { plugsFromTop, rate, versionRows, publishedItems } from '../lib/analyticsShape.js'
import { addDays, daysInclusive, isDate } from '../lib/dates.js'
import { logSample, redactCode, redactNote, redactSlackText } from '../privacy/redact.js'
import type { AnalyticsApi, CodesType, ErrorCodeRow } from '../viasocket/analytics.js'

/** The read-only analytics calls the tools use: the live API (through viasocketClient) or a fixture. */
export type AnalyticsSource = Pick<AnalyticsApi, 'topPlugs' | 'pluginDetails' | 'errorCodes' | 'failedLogsRaw' | 'actionVersions'>

/** A tool refusal the agent should read and act on (not a server error). */
export class ToolRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ToolRefusal'
  }
}

export interface ToolContext {
  run: AgentRunRow
  seq: number
  repo: Repo
  analytics: AnalyticsSource
  slack: SlackPoster | null
  topPlugsLimit: number
  now: () => Date
  /** Dry-run memory writes live here for the run, so the agent can read back what it wrote. */
  dryMemory: Map<string, { note: string; updated_at: string }>
}

const pct = (r: number) => Math.round(r * 10000) / 100 // 0.1234 → 12.34 (percent)

const dateString = z.string().refine(isDate, 'must be a date YYYY-MM-DD')
const versionId = z.string().regex(/^[A-Za-z0-9_-]{3,40}$/, 'a version id like rowwbhe8g8n9')
const pluginId = z.string().regex(/^[A-Za-z0-9_-]{3,40}$/, 'a plugin id like rowk7lb9w')
const codesType = z.enum(['action', 'trigger', 'sheduleTrigger', 'instantTrigger'])

function notAfterRunDate(ctx: ToolContext, date: string) {
  if (date > ctx.run.date) throw new ToolRefusal(`Dates after ${ctx.run.date} (the day this run checks) have no data yet.`)
}

/** Codes for actions; for triggers try `sheduleTrigger` then `instantTrigger` (brief §5c). */
async function codesFor(ctx: ToolContext, version: string, type: z.infer<typeof codesType>) {
  if (type === 'trigger') {
    const scheduled = await ctx.analytics.errorCodes(version, 'sheduleTrigger')
    if (scheduled.length > 0) return { rows: scheduled, typeUsed: 'sheduleTrigger' as CodesType }
    return { rows: await ctx.analytics.errorCodes(version, 'instantTrigger'), typeUsed: 'instantTrigger' as CodesType }
  }
  return { rows: await ctx.analytics.errorCodes(version, type), typeUsed: type as CodesType }
}

export function summarizeCodeRows(rows: ErrorCodeRow[]) {
  const byStatus = new Map<number, { failed: number; orgs: Set<string> }>()
  const allOrgs = new Set<string>()
  for (const r of rows) {
    const s = byStatus.get(r.status) ?? { failed: 0, orgs: new Set<string>() }
    s.failed += r.count
    if (r.org_id) {
      s.orgs.add(r.org_id)
      allOrgs.add(r.org_id)
    }
    byStatus.set(r.status, s)
  }
  const statuses = [...byStatus.entries()]
    .map(([status, s]) => ({ status, failed: s.failed, orgs: s.orgs.size, top_org_share: topShare(rows, status) }))
    .sort((a, b) => b.failed - a.failed)
  return { statuses, orgs_affected: allOrgs.size, total_failed: statuses.reduce((n, s) => n + s.failed, 0) }
}

/** Share of a status's failures that come from its single biggest org (1 = one org only). Org ids never leave. */
function topShare(rows: ErrorCodeRow[], status: number): number {
  const perOrg = new Map<string, number>()
  let total = 0
  for (const r of rows) {
    if (r.status !== status) continue
    perOrg.set(r.org_id, (perOrg.get(r.org_id) ?? 0) + r.count)
    total += r.count
  }
  return total > 0 ? Math.round((Math.max(...perOrg.values()) / total) * 100) / 100 : 0
}

function overlayKeys(ctx: ToolContext) {
  return ctx.run.dry_run ? ctx.dryMemory : new Map<string, { note: string; updated_at: string }>()
}

async function slackSend(
  ctx: ToolContext,
  kind: Exclude<SlackKind, 'dry_run' | 'guard'>,
  text: string,
  threadTs: string | null,
): Promise<{ ts: string; dry_run: boolean }> {
  const redacted = redactSlackText(text, LIMITS.maxSlackChars)
  const at = ctx.now().toISOString()
  if (ctx.run.dry_run) {
    // Dry run is enforced here: Slack is never called.
    const ts = `dry-${ctx.run.id}-${ctx.seq}`
    ctx.repo.saveSlackPost({ ts, run_id: ctx.run.id, kind: 'dry_run', intended_kind: kind, thread_ts: threadTs, text_redacted: redacted, at })
    return { ts, dry_run: true }
  }
  if (!ctx.slack) throw new ToolRefusal('Slack is not connected yet, so nothing can be posted. Say so in your final report.')
  const { ts } = threadTs ? await ctx.slack.reply(threadTs, redacted) : await ctx.slack.post(redacted)
  ctx.repo.saveSlackPost({ ts, run_id: ctx.run.id, kind, intended_kind: kind, thread_ts: threadTs, text_redacted: redacted, at })
  return { ts, dry_run: false }
}

export const TOOL_HANDLERS = {
  async get_fleet_overview(args: unknown, ctx: ToolContext) {
    const parsed = z
      .object({
        day: dateString.optional(),
        start: dateString.optional(),
        end: dateString.optional(),
        limit: z.coerce.number().int().min(1).max(200).default(60),
      })
      .parse(args)
    // The window: `day`, or `start`..`end`, or by default the run's own window (a day, a week or a month).
    const start = parsed.day ?? parsed.start ?? ctx.run.start_date ?? ctx.run.date
    const end = parsed.day ?? parsed.end ?? (parsed.start ? parsed.start : ctx.run.date)
    const limit = parsed.limit
    if (start > end) throw new ToolRefusal('start must not be after end')
    notAfterRunDate(ctx, end)
    const length = daysInclusive(start, end)
    if (length > LIMITS.maxAnalyticsRangeDays) throw new ToolRefusal(`At most ${LIMITS.maxAnalyticsRangeDays} days per call.`)
    // A single day is compared with the 7 days before it; a longer window with the same number of days before it.
    const prevLength = length === 1 ? 7 : length
    const prevStart = addDays(start, -prevLength)
    const prevEnd = addDays(start, -1)
    const [current, before] = await Promise.all([ctx.analytics.topPlugs(start, end), ctx.analytics.topPlugs(prevStart, prevEnd)])
    ctx.repo.upsertPlugs(plugsFromTop(before.length ? before : current, ctx.topPlugsLimit))
    const disabled = ctx.repo.disabledPlugIds()
    const merged = new Map<string, { name: string; d: [number, number]; w: [number, number] }>()
    for (const p of current) {
      if (p.status !== 'published' || disabled.has(p.rowid)) continue
      merged.set(p.rowid, { name: p.name, d: [p.total_count, p.failed_count], w: [0, 0] })
    }
    for (const p of before) {
      if (p.status !== 'published' || disabled.has(p.rowid)) continue
      const m = merged.get(p.rowid) ?? { name: p.name, d: [0, 0] as [number, number], w: [0, 0] as [number, number] }
      m.w = [p.total_count, p.failed_count]
      merged.set(p.rowid, m)
    }
    const rows = [...merged.entries()]
      .map(([id, m]) => [
        id,
        m.name,
        m.d[0],
        m.d[1],
        pct(rate(m.d[1], m.d[0])),
        m.w[0],
        m.w[1],
        pct(rate(m.w[1], m.w[0])),
      ] as const)
      .sort((a, b) => b[3] - a[3] || b[2] - a[2])
    return {
      window: { start, end, days: length },
      previous_window: { start: prevStart, end: prevEnd, days: prevLength },
      columns: ['plugin_id', 'name', 'runs', 'failed', 'error_pct', 'prev_runs', 'prev_failed', 'prev_error_pct'],
      rows: rows.slice(0, limit),
      plugs_total: rows.length,
      note: 'Endpoint (a) lists at most 200 plugs per window, by runs. Sorted by failed. prev_* is the comparison window.',
    }
  },

  async list_live_plugs(args: unknown, ctx: ToolContext) {
    const { days, limit } = z
      .object({ days: z.coerce.number().int().min(1).max(31).default(7), limit: z.coerce.number().int().min(1).max(200).default(50) })
      .parse(args)
    const end = ctx.run.date
    const top = await ctx.analytics.topPlugs(addDays(end, -(days - 1)), end)
    ctx.repo.upsertPlugs(plugsFromTop(top, ctx.topPlugsLimit))
    const disabled = ctx.repo.disabledPlugIds()
    const plugs = plugsFromTop(top, ctx.topPlugsLimit).filter((p) => !disabled.has(p.plugin_id))
    const byId = new Map(top.map((t) => [t.rowid, t]))
    return {
      window: { start: addDays(end, -(days - 1)), end },
      columns: ['plugin_id', 'name', 'tier', 'runs', 'failed', 'error_pct', 'owner_slack_id'],
      rows: plugs.slice(0, limit).map((p) => {
        const t = byId.get(p.plugin_id)!
        return [p.plugin_id, p.name, p.tier, t.total_count, t.failed_count, pct(rate(t.failed_count, t.total_count)), ctx.repo.getPlug(p.plugin_id)?.owner_slack_id ?? null]
      }),
      plugs_total: plugs.length,
    }
  },

  async get_plug_analytics(args: unknown, ctx: ToolContext) {
    const { plugin_id, start, end } = z.object({ plugin_id: pluginId, start: dateString, end: dateString }).parse(args)
    if (start > end) throw new ToolRefusal('start must not be after end')
    notAfterRunDate(ctx, end)
    if (addDays(start, LIMITS.maxAnalyticsRangeDays - 1) < end) throw new ToolRefusal(`At most ${LIMITS.maxAnalyticsRangeDays} days per call.`)
    const details = await ctx.analytics.pluginDetails(plugin_id, start, end)
    if (start === end) ctx.repo.upsertVersionDaily(versionRows(plugin_id, details, start))
    return {
      plugin_id,
      start,
      end,
      items: publishedItems(details)
        .filter(({ item }) => item.totalRuns > 0 || item.versionsData.some((v) => v.runsCount > 0))
        .map(({ item, type }) => ({
          type,
          name: item.name,
          action_id: item.actionId,
          current_version: item.publishedVersion,
          runs: item.totalRuns,
          errors: item.totalErrors,
          versions_columns: ['label', 'version_id', 'runs', 'errors', 'error_pct', 'is_current', 'flows'],
          versions: item.versionsData
            .filter((v) => v.isDeleted !== true && (v.runsCount > 0 || v.actionVersionId === item.publishedVersionId))
            .map((v) => [v.versionId, v.actionVersionId, v.runsCount, v.errorCount, pct(rate(v.errorCount, v.runsCount)), v.actionVersionId === item.publishedVersionId, v.flowCount]),
        })),
      idle_items: publishedItems(details).filter(({ item }) => item.totalRuns === 0).length,
    }
  },

  async get_plug_history(args: unknown, ctx: ToolContext) {
    const { plugin_id, days } = z
      .object({ plugin_id: pluginId, days: z.coerce.number().int().min(1).max(LIMITS.maxHistoryDays).default(14) })
      .parse(args)
    const rows = ctx.repo.plugHistory(plugin_id, addDays(ctx.run.date, -(days - 1)))
    return {
      plugin_id,
      from: addDays(ctx.run.date, -(days - 1)),
      to: ctx.run.date,
      columns: ['date', 'item', 'type', 'version', 'version_id', 'is_current', 'runs', 'errors', 'error_pct'],
      rows: rows.map((r) => [r.date, r.item_name, r.item_type, r.version_label, r.version_id, r.is_current === 1, r.runs, r.errors, pct(r.error_rate)]),
      note:
        rows.length === 0
          ? 'No stored days yet. Days are stored when you call get_plug_analytics with start = end.'
          : 'Only days fetched with get_plug_analytics(start = end) are stored.',
    }
  },

  async get_error_codes(args: unknown, ctx: ToolContext) {
    const { version_id, type } = z.object({ version_id: versionId, type: codesType }).parse(args)
    const { rows, typeUsed } = await codesFor(ctx, version_id, type)
    return { version_id, type_used: typeUsed, ...summarizeCodeRows(rows), note: 'orgs = distinct customer orgs; top_org_share 1 means one org has all of them.' }
  },

  async get_failed_log_samples(args: unknown, ctx: ToolContext) {
    const { version_id, status, type } = z
      .object({ version_id: versionId, status: z.coerce.number().int().min(100).max(599), type: codesType })
      .parse(args)
    let typeUsed: CodesType = type === 'trigger' ? 'sheduleTrigger' : (type as CodesType)
    let raw = await ctx.analytics.failedLogsRaw(version_id, status, typeUsed)
    if (raw.length === 0 && type === 'trigger') {
      typeUsed = 'instantTrigger'
      raw = await ctx.analytics.failedLogsRaw(version_id, status, typeUsed)
    }
    // Raw logs never leave this function: only redacted error fields of at most 3 samples.
    const samples = raw.slice(0, LIMITS.maxLogSamples).map((item) => logSample(item, status))
    return { version_id, status, type_used: typeUsed, logs_on_page: raw.length, samples, note: 'Redacted error fields only; customer data is masked.' }
  },

  async get_action_code(args: unknown, ctx: ToolContext) {
    const { action_id, version } = z.object({ action_id: versionId, version: z.string().min(1).max(20) }).parse(args)
    const versions = await ctx.analytics.actionVersions(action_id)
    const wanted = versions.find((v) => v.versionid.toLowerCase() === version.toLowerCase())
    if (!wanted) throw new ToolRefusal(`No version ${version}. Versions: ${versions.map((v) => v.versionid).join(', ')}`)
    const knownCurrent = ctx.repo.db
      .prepare(`SELECT version_id FROM version_daily WHERE action_id = ? AND is_current = 1 ORDER BY date DESC LIMIT 1`)
      .get(action_id) as { version_id: string } | undefined
    const current =
      versions.find((v) => v.rowid === knownCurrent?.version_id) ??
      [...versions].reverse().find((v) => v.status === 'published')
    return {
      action_id,
      versions: versions.map((v) => [v.versionid, v.status, v.verificationstatus]),
      requested: { version: wanted.versionid, code: wanted.perform ? redactCode(wanted.perform, 5000) : null },
      current:
        current && current.rowid !== wanted.rowid
          ? { version: current.versionid, code: current.perform ? redactCode(current.perform, 5000) : null }
          : { version: wanted.versionid, same_as_requested: true },
    }
  },

  async read_memory(args: unknown, ctx: ToolContext) {
    const { key, query } = z.object({ key: z.string().max(120).optional(), query: z.string().max(120).optional() }).parse(args)
    const overlay = overlayKeys(ctx)
    if (key) {
      const dry = overlay.get(key)
      if (dry) return { key, note: dry.note, updated_at: dry.updated_at, dry_run_write: true }
      const row = ctx.repo.readMemory(key)
      return row ? { key, note: row.note, updated_at: row.updated_at } : { key, note: null }
    }
    if (query) {
      const rows = ctx.repo.searchMemory(query, LIMITS.maxMemoryRead)
      return { query, notes: rows.map((r) => ({ key: r.key, note: r.note, updated_at: r.updated_at })) }
    }
    throw new ToolRefusal('Give key (exact) or query (search).')
  },

  async write_memory(args: unknown, ctx: ToolContext) {
    const { key, note } = z
      .object({ key: z.string().regex(/^[A-Za-z0-9:._/-]{1,120}$/, 'letters, digits and : . _ / - only'), note: z.string().min(1) })
      .parse(args)
    const clean = redactNote(note, LIMITS.maxMemoryNoteChars)
    const at = ctx.now().toISOString()
    if (ctx.run.dry_run) {
      ctx.dryMemory.set(key, { note: clean, updated_at: at })
      return { key, saved: false, dry_run: true, note: 'Dry run: kept for this run only.' }
    }
    ctx.repo.writeMemory(key, clean, ctx.run.id, at)
    return { key, saved: true, chars: clean.length }
  },

  async list_memory_keys(args: unknown, ctx: ToolContext) {
    const { prefix } = z.object({ prefix: z.string().max(120).optional() }).parse(args)
    const stored = ctx.repo.listMemoryKeys(prefix, LIMITS.maxMemoryKeys)
    const dry = [...overlayKeys(ctx).entries()]
      .filter(([k]) => !prefix || k.startsWith(prefix))
      .map(([k, v]) => ({ key: k, updated_at: v.updated_at }))
    const all = new Map([...stored, ...dry].map((r) => [r.key, r.updated_at]))
    return {
      keys: [...all.entries()].sort().slice(0, LIMITS.maxMemoryKeys).map(([key, updated_at]) => ({ key, updated_at })),
    }
  },

  async post_slack_message(args: unknown, ctx: ToolContext) {
    const { text, kind } = z.object({ text: z.string().min(1).max(20_000), kind: z.enum(['alert', 'summary']) }).parse(args)
    if (kind === 'summary' && ctx.repo.hasSummary(ctx.run.id))
      throw new ToolRefusal('This run already posted its summary. Exactly one summary per run.')
    const { ts, dry_run } = await slackSend(ctx, kind, text, null)
    if (kind === 'summary') ctx.repo.updateRun(ctx.run.id, { summary_ts: ts })
    return { ts, kind, dry_run, note: kind === 'alert' ? 'Save this ts in memory to reply in its thread later.' : 'Summary posted. Finish with your final report.' }
  },

  async reply_in_thread(args: unknown, ctx: ToolContext) {
    const { ts, text } = z.object({ ts: z.string().min(1).max(40), text: z.string().min(1).max(20_000) }).parse(args)
    const own = ctx.repo.getSlackPost(ts)
    if (!own) throw new ToolRefusal('That ts is not a message this service posted. Replies go only to our own alerts.')
    if (own.kind === 'dry_run' && !ctx.run.dry_run) throw new ToolRefusal('That ts is from a dry run; it was never posted to Slack.')
    const threadTs = own.thread_ts ?? own.ts
    const result = await slackSend(ctx, 'reply', text, threadTs)
    return { ...result, thread_ts: threadTs }
  },
} as const

export type ToolName = keyof typeof TOOL_HANDLERS
export const TOOL_NAMES = Object.keys(TOOL_HANDLERS) as ToolName[]
