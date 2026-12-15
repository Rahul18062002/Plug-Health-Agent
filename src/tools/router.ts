import { timingSafeEqual } from 'node:crypto'
import express, { type Request, type Response } from 'express'
import { ZodError } from 'zod'
import { LIMITS } from '../config/limits.js'
import type { AgentRunRow, Repo } from '../db/db.js'
import type { SlackPoster } from '../embed/slack.js'
import { redactText } from '../privacy/redact.js'
import { TOOL_HANDLERS, ToolRefusal, type AnalyticsSource, type ToolName } from './handlers.js'

/**
 * `/tools/*`: the endpoints viaSocket AI calls during an agent run. Every call needs the shared secret and the id
 * of a running run, takes one slot of the run's budget, and is logged to `tool_calls`.
 */

export interface ToolsDeps {
  repo: Repo
  /** The read-only analytics source for a run: the live API, or a fixture for eval runs. */
  analyticsFor: (run: AgentRunRow) => AnalyticsSource
  slack: () => SlackPoster | null
  sharedSecret: string | undefined
  maxToolCalls: number
  topPlugsLimit: number
  now?: () => Date
}

export const TOOLS_SECRET_HEADER = 'x-tools-secret'
export const RUN_HEADER = 'x-agent-run'

export function secretsMatch(given: string | undefined, expected: string | undefined): boolean {
  if (!given || !expected) return false
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function budgetMessage(max: number): string {
  return `Tool budget used (${max} calls). Post the run's one summary now with post_slack_message(kind: "summary"), then give your final report.`
}

export function createToolsRouter(deps: ToolsDeps): express.Router {
  const router = express.Router()
  const now = deps.now ?? (() => new Date())
  const dryMemories = new Map<number, Map<string, { note: string; updated_at: string }>>()

  router.post('/tools/:name', express.json({ limit: '64kb' }), async (req: Request, res: Response) => {
    if (!deps.sharedSecret) return res.status(503).json({ error: 'Tools are not configured' })
    if (!secretsMatch(req.get(TOOLS_SECRET_HEADER), deps.sharedSecret)) return res.status(401).json({ error: 'unauthorized' })

    const name = String(req.params.name) as ToolName
    const handler = TOOL_HANDLERS[name]
    if (!handler) return res.status(404).json({ error: `Unknown tool ${name}` })

    const runId = Number(req.get(RUN_HEADER))
    const run = Number.isInteger(runId) ? deps.repo.getRun(runId) : undefined
    if (!run) return res.status(403).json({ error: 'Unknown run' })
    if (run.status !== 'running') return res.status(409).json({ error: 'This run has finished; no more tool calls.' })

    const args: Record<string, unknown> = req.body && typeof req.body === 'object' ? req.body : {}
    const started = Date.now()
    const at = now().toISOString()
    const argsJson = redactText(JSON.stringify(args), 1_000)

    // Budget: one slot per call. After the budget, only the run's single summary may still go out.
    let seq = deps.repo.takeToolSlot(run.id, deps.maxToolCalls)
    if (seq === null) {
      const summaryStillAllowed =
        name === 'post_slack_message' && args.kind === 'summary' && !deps.repo.hasSummary(run.id)
      if (!summaryStillAllowed) {
        const used = deps.repo.getRun(run.id)!.tool_calls
        deps.repo.logToolCall({ run_id: run.id, seq: used + 1, name, args_json: argsJson, duration_ms: 0, result_bytes: 0, ok: 0, error: 'budget', at })
        return res.json({ error: budgetMessage(deps.maxToolCalls), calls_used: used, calls_left: 0 })
      }
      seq = deps.repo.takeSummarySlot(run.id)
    }

    // One run at a time: scratch memory of any earlier run is no longer needed.
    for (const id of dryMemories.keys()) if (id !== run.id) dryMemories.delete(id)
    const dryMemory = dryMemories.get(run.id) ?? new Map()
    dryMemories.set(run.id, dryMemory)

    let payload: Record<string, unknown>
    let ok = 1
    let error: string | null = null
    try {
      const result = await handler(args, {
        run,
        seq,
        repo: deps.repo,
        analytics: deps.analyticsFor(run),
        slack: deps.slack(),
        topPlugsLimit: deps.topPlugsLimit,
        now,
        dryMemory,
      })
      payload = { result }
    } catch (e) {
      ok = 0
      if (e instanceof ToolRefusal) error = e.message
      else if (e instanceof ZodError) error = `Invalid arguments: ${e.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`
      else error = `Tool failed: ${redactText(e instanceof Error ? e.message : String(e), 300)}`
      payload = { error }
    }

    const callsUsed = seq
    payload.calls_used = callsUsed
    payload.calls_left = Math.max(0, deps.maxToolCalls - callsUsed)
    let body = JSON.stringify(payload)
    if (Buffer.byteLength(body) > LIMITS.maxToolResultBytes) {
      const full = body
      let keep = LIMITS.maxToolResultBytes - 300
      const wrap = (n: number) =>
        JSON.stringify({
          truncated: true,
          partial: full.slice(0, n),
          calls_used: callsUsed,
          calls_left: payload.calls_left,
          note: 'Result cut to fit. Ask for less (a shorter range, a smaller limit).',
        })
      body = wrap(keep)
      while (Buffer.byteLength(body) > LIMITS.maxToolResultBytes && keep > 0) {
        keep = Math.floor(keep * 0.9)
        body = wrap(keep)
      }
    }

    deps.repo.logToolCall({
      run_id: run.id,
      seq,
      name,
      args_json: argsJson,
      duration_ms: Date.now() - started,
      result_bytes: Buffer.byteLength(body),
      ok,
      error,
      at,
    })
    res.type('application/json').send(body)
  })

  return router
}
