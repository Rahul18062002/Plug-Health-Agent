import { LIMITS } from '../config/limits.js'
import type { AgentRunRow, Repo } from '../db/db.js'
import { parseAnswer, type AiClient } from '../embed/ai.js'
import type { SlackPoster } from '../embed/slack.js'
import { redactNote, redactSlackText } from '../privacy/redact.js'
import { followupMessage, startMessage, systemPrompt } from './prompt.js'
import { REPORT_SCHEMA, buildExtraTools, isRunReport, type RunReport } from './toolDefs.js'

/**
 * One agent run: start it, take the answer from the webhook (or from the thread history after the fallback
 * timeout), send a follow-up when the agent stopped before its summary, and finish the run. If the run ends
 * without its one summary, code posts "⚠️ agent run incomplete".
 */

export interface RunnerDeps {
  repo: Repo
  ai: AiClient | null
  slack: () => SlackPoster | null
  publicBaseUrl: string | undefined
  toolsSecret: string | undefined
  webhookSecret: string | undefined
  model: string
  maxToolCalls: number
  now?: () => Date
  /** setTimeout by default; tests pass their own. Returns a cancel function. */
  schedule?: (fn: () => void, ms: number) => () => void
  logger?: { info: (m: string) => void; warn: (m: string, e?: unknown) => void }
}

export interface StartOptions {
  /** The LAST day checked. */
  date: string
  /** The first day checked; omit for a one-day run. */
  startDate?: string | null
  period?: 'day' | 'week' | 'month'
  dryRun: boolean
  /** Fixture name for evals: analytics answer from fixtures/<name>.json; implies dry run. */
  fixture?: string | null
}

/** The webhook body viaSocket POSTs (https://viasocket.com/docs/ai/webhook.md). */
export interface AiWebhookBody {
  success?: boolean
  error?: string
  response?: { data?: { content?: unknown; message_id?: string; finish_reason?: string } }
}

export const WEBHOOK_SECRET_HEADER = 'x-webhook-secret'

export class RunnerError extends Error {}

function promptRun(run: AgentRunRow, maxToolCalls: number) {
  return { date: run.date, startDate: run.start_date, period: run.period, maxToolCalls, dryRun: run.dry_run === 1 }
}

/** Deep-redacts every string of the agent's report before it is stored. */
function redactDeep(value: unknown): unknown {
  if (typeof value === 'string') return redactNote(value, 2_000)
  if (Array.isArray(value)) return value.map(redactDeep)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)]))
  return value
}

export function createRunner(deps: RunnerDeps) {
  const { repo } = deps
  const now = deps.now ?? (() => new Date())
  const logger = deps.logger ?? { info: () => {}, warn: () => {} }
  const schedule =
    deps.schedule ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms)
      t.unref?.()
      return () => clearTimeout(t)
    })
  const timers = new Map<number, () => void>()
  const fallbackMs = LIMITS.webhookFallbackMinutes * 60_000

  function config() {
    if (!deps.ai) throw new RunnerError('viaSocket AI is not configured (VIASOCKET_EMBED_SECRET)')
    if (!deps.publicBaseUrl) throw new RunnerError('PUBLIC_BASE_URL is not set: viaSocket AI must reach /tools and the webhook')
    if (!deps.toolsSecret) throw new RunnerError('TOOLS_SHARED_SECRET is not set')
    if (!deps.webhookSecret) throw new RunnerError('AI_WEBHOOK_SECRET is not set')
    return { ai: deps.ai, base: deps.publicBaseUrl.replace(/\/+$/, ''), toolsSecret: deps.toolsSecret, webhookSecret: deps.webhookSecret }
  }

  async function send(run: AgentRunRow, message: string): Promise<string> {
    const c = config()
    const { messageId } = await c.ai.sendWebhook({
      message,
      threadId: run.thread_id,
      prompt: systemPrompt(promptRun(run, deps.maxToolCalls)),
      model: deps.model,
      jsonSchema: REPORT_SCHEMA as unknown as { name: string; schema: Record<string, unknown>; strict: boolean },
      tools: buildExtraTools({ publicBaseUrl: c.base, toolsSecret: c.toolsSecret, runId: run.id }),
      webhookUrl: `${c.base}/agent/webhook/${run.id}`,
      webhookHeaders: { [WEBHOOK_SECRET_HEADER]: c.webhookSecret },
    })
    repo.updateRun(run.id, { message_id: messageId })
    timers.get(run.id)?.()
    timers.set(run.id, schedule(() => void onTimeout(run.id), fallbackMs))
    return messageId
  }

  async function start(opts: StartOptions): Promise<AgentRunRow> {
    config()
    const running = repo.runningRun()
    if (running) throw new RunnerError(`Run ${running.id} is still running; one run at a time.`)
    const dryRun = opts.dryRun || Boolean(opts.fixture)
    const run = repo.createRun({
      date: opts.date,
      startedAt: now().toISOString(),
      dryRun,
      fixture: opts.fixture ?? null,
      period: opts.period ?? 'day',
      startDate: opts.startDate ?? null,
    })
    try {
      await send(run, startMessage(promptRun(run, deps.maxToolCalls)))
      logger.info(`Agent run ${run.id} started for ${run.date}${dryRun ? ' (dry run)' : ''}${opts.fixture ? ` on fixture ${opts.fixture}` : ''}`)
    } catch (error) {
      await finish(run.id, { status: 'failed', error: errorText(error) })
      throw error
    }
    return repo.getRun(run.id)!
  }

  /** The answer arrived (webhook or history). Follow up once or twice if the summary is missing, else finish. */
  async function handleAnswer(runId: number, content: unknown): Promise<void> {
    const run = repo.getRun(runId)
    if (!run || run.status !== 'running') return
    const report = parseAnswer(content)
    const callsLeft = Math.max(0, deps.maxToolCalls - run.tool_calls)
    if (!repo.hasSummary(run.id) && run.followups < LIMITS.maxFollowups) {
      repo.updateRun(run.id, { followups: run.followups + 1 })
      try {
        await send(run, followupMessage({ callsLeft }))
        logger.info(`Agent run ${run.id}: no summary yet, follow-up ${run.followups + 1} sent`)
        return
      } catch (error) {
        logger.warn(`Agent run ${run.id}: follow-up failed`, error)
      }
    }
    await finish(run.id, { report: isRunReport(report) ? report : null })
  }

  async function onWebhook(runId: number, body: AiWebhookBody): Promise<void> {
    const run = repo.getRun(runId)
    if (!run || run.status !== 'running') return
    if (!body || typeof body !== 'object' || !('success' in body)) return // the thread title: ignored
    if (body.success === false) {
      await finish(runId, { status: 'failed', error: `AI run failed: ${redactNote(String(body.error ?? 'unknown'), 300)}` })
      return
    }
    const data = body.response?.data
    if (data?.message_id && run.message_id && data.message_id !== run.message_id) return // an older message's answer
    await handleAnswer(runId, data?.content)
  }

  /** No webhook within the fallback window: read the thread history (never re-send), else finish incomplete. */
  async function onTimeout(runId: number): Promise<void> {
    const run = repo.getRun(runId)
    if (!run || run.status !== 'running') return
    try {
      const messages = await config().ai.history(run.thread_id)
      const answer = messages.find((m) => m.role === 'assistant' && m.messageId === run.message_id)
      if (answer) {
        await handleAnswer(runId, answer.content)
        return
      }
    } catch (error) {
      logger.warn(`Agent run ${runId}: could not read history`, error)
    }
    await finish(runId, { error: `no answer within ${LIMITS.webhookFallbackMinutes} minutes` })
  }

  async function finish(
    runId: number,
    o: { report?: RunReport | null; status?: 'failed'; error?: string },
  ): Promise<void> {
    timers.get(runId)?.()
    timers.delete(runId)
    const run = repo.getRun(runId)
    if (!run || run.status !== 'running') return
    const hasSummary = repo.hasSummary(runId)
    let guardError: string | null = null
    if (!hasSummary) {
      const reason = o.error ?? (o.report ? 'the agent finished without posting its summary' : 'no usable final report')
      guardError = await postGuard(run, reason).catch((e) => errorText(e))
    }
    const findings = o.report?.findings ?? []
    repo.updateRun(runId, {
      status: o.status ?? (hasSummary ? (o.report ? 'completed' : 'completed_no_report') : 'incomplete'),
      finished_at: now().toISOString(),
      red: findings.filter((f) => f.severity === 'red').length,
      orange: findings.filter((f) => f.severity === 'orange').length,
      white: findings.filter((f) => f.severity === 'white').length,
      final_json: o.report ? JSON.stringify(redactDeep(o.report)) : null,
      error: [o.error, guardError ? `guard post failed: ${guardError}` : null].filter(Boolean).join('; ') || null,
    })
    logger.info(`Agent run ${runId} finished: ${repo.getRun(runId)!.status}`)
  }

  /** The code-side "⚠️ agent run incomplete" post. Dry runs capture it instead of sending. */
  async function postGuard(run: AgentRunRow, reason: string): Promise<null> {
    const text = redactSlackText(`⚠️ agent run incomplete (run ${run.id}, ${run.date}): ${reason}.`)
    const at = now().toISOString()
    if (run.dry_run) {
      repo.saveSlackPost({ ts: `dry-${run.id}-guard`, run_id: run.id, kind: 'dry_run', intended_kind: 'guard', thread_ts: null, text_redacted: text, at })
      return null
    }
    const slack = deps.slack()
    if (!slack) throw new Error('Slack is not connected')
    const { ts } = await slack.post(text)
    repo.saveSlackPost({ ts, run_id: run.id, kind: 'guard', intended_kind: 'guard', thread_ts: null, text_redacted: text, at })
    return null
  }

  /** After a restart: runs still marked running get their fallback check scheduled again. */
  function resumeRunning(): void {
    const run = repo.runningRun()
    if (!run) return
    const age = now().getTime() - new Date(run.started_at).getTime()
    timers.set(run.id, schedule(() => void onTimeout(run.id), Math.max(0, fallbackMs - age)))
  }

  return { start, onWebhook, onTimeout, finish, resumeRunning, handleAnswer }
}

export type Runner = ReturnType<typeof createRunner>

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
