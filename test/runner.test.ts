import { describe, expect, it, vi } from 'vitest'
import { createRepo, openDb } from '../src/db/db.js'
import type { AiClient, WebhookAsk } from '../src/embed/ai.js'
import { createRunner } from '../src/agent/runner.js'
import { GOAL } from '../src/agent/prompt.js'

const report = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    summary_posted: true,
    checked_plugs: ['rowk7lb9w'],
    findings: [
      { plugin_id: 'rowk7lb9w', plugin_name: 'Airtable', item_name: 'Record Created Or Updated', version_label: 'V10', category: 'old_version', severity: 'orange', alerted: false, evidence: '648/648 failed; owner jane@acme.com' },
      { plugin_id: 'rowk7lb9w', plugin_name: 'Airtable', item_name: 'Record Created Or Updated', version_label: 'V10', category: 'customer_auth', severity: 'white', alerted: false, evidence: '401 from 4 orgs' },
    ],
    notes: '',
    ...over,
  })

function setup(o: { dryRun?: boolean } = {}) {
  const repo = createRepo(openDb(':memory:'))
  const sent: WebhookAsk[] = []
  let n = 0
  const ai = {
    sendWebhook: vi.fn(async (ask: WebhookAsk) => {
      sent.push(ask)
      return { threadId: ask.threadId, messageId: `msg-${++n}` }
    }),
    history: vi.fn(async () => [] as Array<{ role: string; content: string; messageId: string }>),
  } satisfies AiClient
  const slack = { post: vi.fn(async (_text: string) => ({ ts: '1765700099.000001' })), reply: vi.fn(async (_ts: string, _text: string) => ({ ts: 'x' })) }
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = []
  const runner = createRunner({
    repo,
    ai,
    slack: () => slack,
    publicBaseUrl: 'https://plug-health.example.com/',
    toolsSecret: 'tools-secret',
    webhookSecret: 'hook-secret',
    model: 'gtwy:agent',
    maxToolCalls: 80,
    now: () => new Date('2026-12-15T03:30:00Z'),
    schedule: (fn, ms) => {
      const t = { fn, ms, cancelled: false }
      timers.push(t)
      return () => (t.cancelled = true)
    },
  })
  const summarize = (runId: number) =>
    repo.saveSlackPost({ ts: `sum-${runId}`, run_id: runId, kind: o.dryRun ? 'dry_run' : 'summary', intended_kind: 'summary', thread_ts: null, text_redacted: 'summary', at: 'now' })
  return { repo, ai, sent, slack, timers, runner, summarize }
}

describe('agent runner', () => {
  it('starts one run with webhook delivery, the 12 tools, the goal prompt, the model and the report schema', async () => {
    const { runner, sent, repo } = setup()
    const run = await runner.start({ date: '2026-12-14', dryRun: false })
    expect(run).toMatchObject({ status: 'running', thread_id: `run-2026-12-14-${run.id}`, message_id: 'msg-1' })
    const ask = sent[0]!
    expect(ask.webhookUrl).toBe(`https://plug-health.example.com/agent/webhook/${run.id}`)
    expect(ask.webhookHeaders).toEqual({ 'x-webhook-secret': 'hook-secret' })
    expect(ask.model).toBe('gtwy:agent')
    expect(ask.prompt.startsWith(GOAL)).toBe(true)
    expect(ask.prompt).toContain('get_fleet_overview(day: "2026-12-14")')
    expect(ask.jsonSchema.name).toBe('plug_health_run_report')
    expect(ask.tools).toHaveLength(12)
    expect(ask.tools.every((t) => t.url.startsWith('https://plug-health.example.com/tools/') && t.headers['x-agent-run'] === String(run.id))).toBe(true)
    expect(repo.runningRun()!.id).toBe(run.id)
  })

  it('allows one run at a time', async () => {
    const { runner } = setup()
    await runner.start({ date: '2026-12-14', dryRun: false })
    await expect(runner.start({ date: '2026-12-14', dryRun: false })).rejects.toThrow(/one run at a time/)
  })

  it('refuses to start without PUBLIC_BASE_URL', async () => {
    const repo = createRepo(openDb(':memory:'))
    const runner = createRunner({ repo, ai: { sendWebhook: vi.fn(), history: vi.fn() }, slack: () => null, publicBaseUrl: undefined, toolsSecret: 'a', webhookSecret: 'b', model: 'm', maxToolCalls: 80 })
    await expect(runner.start({ date: '2026-12-14', dryRun: false })).rejects.toThrow(/PUBLIC_BASE_URL/)
    expect(repo.recentRuns()).toHaveLength(0)
  })

  it('completes when the summary was posted; stores counts and a redacted report', async () => {
    const { runner, repo, summarize, slack } = setup()
    const run = await runner.start({ date: '2026-12-14', dryRun: false })
    summarize(run.id)
    await runner.onWebhook(run.id, { success: true, response: { data: { content: report(), message_id: 'msg-1' } } })
    const done = repo.getRun(run.id)!
    expect(done).toMatchObject({ status: 'completed', red: 0, orange: 1, white: 1 })
    expect(done.final_json).not.toContain('jane@acme.com')
    expect(JSON.parse(done.final_json!).findings[0].category).toBe('old_version')
    expect(slack.post).not.toHaveBeenCalled()
  })

  it('follows up (max 2) when the agent stops before the summary, then posts "⚠️ agent run incomplete"', async () => {
    const { runner, repo, ai, slack, sent } = setup()
    const run = await runner.start({ date: '2026-12-14', dryRun: false })
    await runner.onWebhook(run.id, { success: true, response: { data: { content: report({ summary_posted: false }), message_id: 'msg-1' } } })
    expect(ai.sendWebhook).toHaveBeenCalledTimes(2)
    expect(sent[1]!.message).toMatch(/stopped before posting the run's summary/)
    expect(sent[1]!.threadId).toBe(run.thread_id)
    // an answer to the old message is ignored
    await runner.onWebhook(run.id, { success: true, response: { data: { content: 'x', message_id: 'msg-1' } } })
    expect(ai.sendWebhook).toHaveBeenCalledTimes(2)
    await runner.onWebhook(run.id, { success: true, response: { data: { content: 'x', message_id: 'msg-2' } } })
    expect(ai.sendWebhook).toHaveBeenCalledTimes(3)
    await runner.onWebhook(run.id, { success: true, response: { data: { content: 'x', message_id: 'msg-3' } } })
    expect(ai.sendWebhook).toHaveBeenCalledTimes(3)
    expect(slack.post).toHaveBeenCalledTimes(1)
    expect(slack.post.mock.calls[0]![0]).toMatch(/^⚠️ agent run incomplete \(run \d+, 2026-12-14\)/)
    expect(repo.getRun(run.id)).toMatchObject({ status: 'incomplete', followups: 2 })
    expect(repo.slackPosts(run.id).map((p) => p.kind)).toEqual(['guard'])
  })

  it('a failed AI run is marked failed and still gets the incomplete notice', async () => {
    const { runner, repo, slack } = setup()
    const run = await runner.start({ date: '2026-12-14', dryRun: false })
    await runner.onWebhook(run.id, { success: false, error: 'error occurs from openai api: overloaded' })
    expect(repo.getRun(run.id)).toMatchObject({ status: 'failed' })
    expect(slack.post).toHaveBeenCalledTimes(1)
  })

  it('ignores the thread-title POST', async () => {
    const { runner, repo } = setup()
    const run = await runner.start({ date: '2026-12-14', dryRun: false })
    await runner.onWebhook(run.id, { response: { data: {} } } as never)
    expect(repo.getRun(run.id)!.status).toBe('running')
  })

  it('after the fallback timeout reads the answer from history and never re-sends the message', async () => {
    const { runner, repo, ai, timers, summarize } = setup()
    const run = await runner.start({ date: '2026-12-14', dryRun: false })
    expect(timers[0]!.ms).toBe(30 * 60_000)
    summarize(run.id)
    ai.history.mockResolvedValueOnce([{ role: 'assistant', content: report(), messageId: 'msg-1' }])
    timers[0]!.fn()
    await vi.waitFor(() => expect(repo.getRun(run.id)!.status).toBe('completed'))
    expect(ai.sendWebhook).toHaveBeenCalledTimes(1)
  })

  it('times out with nothing in history → incomplete + notice', async () => {
    const { runner, repo, timers, slack } = setup()
    const run = await runner.start({ date: '2026-12-14', dryRun: false })
    await runner.onTimeout(run.id)
    expect(repo.getRun(run.id)).toMatchObject({ status: 'incomplete', error: expect.stringMatching(/no answer within 30 minutes/) })
    expect(slack.post).toHaveBeenCalledTimes(1)
    expect(timers[0]!.cancelled).toBe(true)
  })

  it('times out with nothing in history but the summary already posted → completed_no_report, no notice', async () => {
    const { runner, repo, ai, slack, summarize } = setup()
    const run = await runner.start({ date: '2026-12-14', dryRun: false })
    summarize(run.id)
    await runner.onTimeout(run.id)
    expect(ai.history).toHaveBeenCalledTimes(1)
    expect(ai.sendWebhook).toHaveBeenCalledTimes(1) // never re-sent
    expect(repo.getRun(run.id)).toMatchObject({ status: 'completed_no_report', final_json: null, error: expect.stringMatching(/no answer within 30 minutes/) })
    expect(slack.post).not.toHaveBeenCalled()
    expect(repo.slackPosts(run.id).map((p) => p.kind)).toEqual(['summary'])
  })

  it('a summary plus an unreadable final answer is also completed_no_report', async () => {
    const { runner, repo, slack, summarize } = setup()
    const run = await runner.start({ date: '2026-12-14', dryRun: false })
    summarize(run.id)
    await runner.onWebhook(run.id, { success: true, response: { data: { content: 'not json at all', message_id: 'msg-1' } } })
    expect(repo.getRun(run.id)!.status).toBe('completed_no_report')
    expect(slack.post).not.toHaveBeenCalled()
  })

  it('in a dry run the incomplete notice is captured, never sent', async () => {
    const { runner, repo, slack } = setup({ dryRun: true })
    const run = await runner.start({ date: '2026-12-14', dryRun: true })
    await runner.onTimeout(run.id)
    expect(slack.post).not.toHaveBeenCalled()
    expect(repo.slackPosts(run.id)).toEqual([expect.objectContaining({ kind: 'dry_run', intended_kind: 'guard' })])
  })

  it('a fixture run is always a dry run', async () => {
    const { runner } = setup()
    const run = await runner.start({ date: '2026-12-14', dryRun: false, fixture: 'airtable-2026-12' })
    expect(run).toMatchObject({ dry_run: 1, fixture: 'airtable-2026-12' })
  })

  it('marks the run failed when the start message is refused', async () => {
    const { runner, repo, ai } = setup()
    ai.sendWebhook.mockRejectedValueOnce(new Error('AI message refused (402): Plan credits are exhausted'))
    await expect(runner.start({ date: '2026-12-14', dryRun: false })).rejects.toThrow(/402/)
    expect(repo.recentRuns()[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('402') })
  })
})

describe('weekly and monthly runs', () => {
  it('a weekly run tells the agent the window, how to call the overview, and starts with a weekly message', async () => {
    const { runner, sent, repo } = setup()
    const run = await runner.start({ date: '2026-12-13', startDate: '2026-12-07', period: 'week', dryRun: false })
    expect(run).toMatchObject({ period: 'week', start_date: '2026-12-07', date: '2026-12-13' })
    const ask = sent[0]!
    expect(ask.prompt).toContain('The window to check is 2026-12-07 to 2026-12-13 (7 days, a weekly run')
    expect(ask.prompt).toContain('get_fleet_overview(start: "2026-12-07", end: "2026-12-13")')
    expect(ask.prompt).not.toContain('get_fleet_overview(day:')
    expect(ask.prompt).toContain('at most 31 days per call')
    expect(ask.message).toMatch(/^Weekly run for 2026-12-07 to 2026-12-13\./)
    expect(repo.getRun(run.id)!.thread_id).toBe(`run-2026-12-13-${run.id}`)
  })

  it('a monthly run says monthly and a daily run keeps the one-day wording', async () => {
    const { runner, sent } = setup()
    await runner.start({ date: '2026-12-14', startDate: '2026-11-15', period: 'month', dryRun: false })
    expect(sent[0]!.prompt).toContain('(30 days, a monthly run')
    expect(sent[0]!.message).toMatch(/^Monthly run for 2026-11-15 to 2026-12-14\./)
  })
})
