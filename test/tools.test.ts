import express from 'express'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { createRepo, openDb, type Repo } from '../src/db/db.js'
import { createFixtureApi, loadFixture } from '../src/fixtures/fixtureApi.js'
import { createToolsRouter, RUN_HEADER, TOOLS_SECRET_HEADER } from '../src/tools/router.js'
import { TOOL_NAMES } from '../src/tools/handlers.js'

const SECRET = 'tools-secret-for-tests-0123456789'
const fixture = loadFixture('airtable-2026-12')

function setup(opts: { max?: number; dryRun?: boolean; slackConnected?: boolean } = {}) {
  const repo: Repo = createRepo(openDb(':memory:'))
  let n = 0
  const poster = {
    post: vi.fn(async (_text: string) => ({ ts: `1765700000.00010${++n}` })),
    reply: vi.fn(async (_ts: string, _text: string) => ({ ts: `1765700001.00020${++n}` })),
  }
  const app = express()
  app.use(
    createToolsRouter({
      repo,
      analyticsFor: () => createFixtureApi(fixture),
      slack: () => (opts.slackConnected === false ? null : poster),
      sharedSecret: SECRET,
      maxToolCalls: opts.max ?? 80,
      topPlugsLimit: 200,
      now: () => new Date('2026-12-15T03:30:00Z'),
    }),
  )
  const run = repo.createRun({ date: '2026-12-14', startedAt: '2026-12-15T03:30:00Z', dryRun: opts.dryRun ?? false, fixture: 'airtable-2026-12' })
  const call = (name: string, body: Record<string, unknown> = {}, runId = run.id, secret = SECRET) =>
    request(app).post(`/tools/${name}`).set(TOOLS_SECRET_HEADER, secret).set(RUN_HEADER, String(runId)).send(body)
  return { repo, app, run, call, poster }
}

describe('/tools auth and run checks', () => {
  it('has 12 tools (≤ 20)', () => {
    expect(TOOL_NAMES).toHaveLength(12)
  })

  it('rejects calls without the shared secret', async () => {
    const { app, run } = setup()
    const res = await request(app).post('/tools/read_memory').set(RUN_HEADER, String(run.id)).send({ key: 'x' })
    expect(res.status).toBe(401)
  })

  it('rejects a wrong secret', async () => {
    const { call } = setup()
    expect((await call('read_memory', { key: 'x' }, undefined, 'wrong-secret')).status).toBe(401)
  })

  it('refuses everything when no secret is configured', async () => {
    const repo = createRepo(openDb(':memory:'))
    const app = express().use(
      createToolsRouter({ repo, analyticsFor: () => createFixtureApi(fixture), slack: () => null, sharedSecret: undefined, maxToolCalls: 80, topPlugsLimit: 200 }),
    )
    expect((await request(app).post('/tools/read_memory').set(TOOLS_SECRET_HEADER, '').send({})).status).toBe(503)
  })

  it('rejects unknown runs, finished runs and unknown tools', async () => {
    const { call, repo, run } = setup()
    expect((await call('read_memory', { key: 'x' }, 999)).status).toBe(403)
    expect((await call('delete_everything')).status).toBe(404)
    repo.updateRun(run.id, { status: 'completed' })
    expect((await call('read_memory', { key: 'x' })).status).toBe(409)
  })
})

describe('budget and trace', () => {
  it('refuses after the budget and tells the agent to wrap up; the summary is still allowed once', async () => {
    const { call, repo, run, poster } = setup({ max: 3 })
    for (let i = 0; i < 3; i++) expect((await call('read_memory', { key: `k${i}` })).body.calls_left).toBe(2 - i)
    const refused = await call('read_memory', { key: 'k4' })
    expect(refused.body.error).toMatch(/budget used.*summary/i)
    const summary = await call('post_slack_message', { kind: 'summary', text: 'Daily summary: all quiet.' })
    expect(summary.body.result.ts).toBeTruthy()
    expect(poster.post).toHaveBeenCalledTimes(1)
    const second = await call('post_slack_message', { kind: 'summary', text: 'again' })
    expect(second.body.error).toMatch(/budget/i)
    const trace = repo.toolCalls(run.id)
    expect(trace.map((t) => [t.name, t.ok, t.error])).toEqual([
      ['read_memory', 1, null],
      ['read_memory', 1, null],
      ['read_memory', 1, null],
      ['read_memory', 0, 'budget'],
      ['post_slack_message', 1, null],
      ['post_slack_message', 0, 'budget'],
    ])
  })

  it('logs every call with name, redacted args, duration and result size', async () => {
    const { call, repo, run } = setup()
    await call('read_memory', { query: 'owner jane@acme.com' })
    const [row] = repo.toolCalls(run.id)
    expect(row).toMatchObject({ name: 'read_memory', seq: 1, ok: 1 })
    expect(row!.args_json).not.toContain('jane@acme.com')
    expect(row!.result_bytes).toBeGreaterThan(0)
    expect(row!.duration_ms).toBeGreaterThanOrEqual(0)
  })

  it('caps the result size', async () => {
    const { call, repo } = setup()
    for (let i = 0; i < 200; i++) repo.writeMemory(`plug:row${String(i).padStart(4, '0')}:normal-baseline-for-a-long-key-name`, 'x', null, '2026-12-14T00:00:00Z')
    const res = await call('list_memory_keys', {})
    expect(Buffer.byteLength(JSON.stringify(res.body))).toBeLessThanOrEqual(12_000)
    expect(res.body.truncated).toBe(true)
  })

  it('answers bad arguments with a readable error, not a crash', async () => {
    const { call } = setup()
    const res = await call('get_plug_analytics', { plugin_id: 'rowk7lb9w', start: '14-12-2026', end: '2026-12-14' })
    expect(res.status).toBe(200)
    expect(res.body.error).toMatch(/Invalid arguments: start/)
  })
})

describe('Slack tools', () => {
  it('exactly one summary per run', async () => {
    const { call } = setup()
    expect((await call('post_slack_message', { kind: 'summary', text: 'one' })).body.result).toBeTruthy()
    expect((await call('post_slack_message', { kind: 'summary', text: 'two' })).body.error).toMatch(/already posted its summary/)
  })

  it('redacts Slack text before it is sent, keeping mentions', async () => {
    const { call, poster, repo } = setup()
    await call('post_slack_message', { kind: 'alert', text: '<@U0OWNER1> Airtable V10 fails for buyer@example.org, +91 98765 43210, token Bearer abcdefghijklmnop1234' })
    const sent = poster.post.mock.calls[0]![0]
    expect(sent).toContain('<@U0OWNER1>')
    expect(sent).not.toMatch(/buyer@example\.org|98765|abcdefghijklmnop1234/)
    expect(repo.slackPosts(1)[0]).toMatchObject({ kind: 'alert', text_redacted: sent })
  })

  it('replies only in threads this service posted', async () => {
    const { call, poster } = setup()
    expect((await call('reply_in_thread', { ts: '1111111111.000001', text: 'hi' })).body.error).toMatch(/not a message this service posted/)
    const alert = await call('post_slack_message', { kind: 'alert', text: 'alert' })
    const ts = alert.body.result.ts
    const reply = await call('reply_in_thread', { ts, text: '✅ Recovered' })
    expect(reply.body.result.thread_ts).toBe(ts)
    expect(poster.reply).toHaveBeenCalledWith(ts, '✅ Recovered')
    // a reply to a reply goes to the same thread
    await call('reply_in_thread', { ts: reply.body.result.ts, text: 'more' })
    expect(poster.reply.mock.calls[1]![0]).toBe(ts)
  })

  it('dry run never calls Slack: captures text with kind dry_run and a fake ts', async () => {
    const { call, poster, repo, run } = setup({ dryRun: true })
    const alert = await call('post_slack_message', { kind: 'alert', text: 'alert for jane@acme.com' })
    expect(alert.body.result).toMatchObject({ dry_run: true, ts: expect.stringMatching(/^dry-/) })
    await call('reply_in_thread', { ts: alert.body.result.ts, text: 'reply' })
    await call('post_slack_message', { kind: 'summary', text: 'summary' })
    expect(poster.post).not.toHaveBeenCalled()
    expect(poster.reply).not.toHaveBeenCalled()
    const posts = repo.slackPosts(run.id)
    expect(posts.map((p) => [p.kind, p.intended_kind])).toEqual([
      ['dry_run', 'alert'],
      ['dry_run', 'reply'],
      ['dry_run', 'summary'],
    ])
    expect(posts[0]!.text_redacted).not.toContain('jane@acme.com')
    expect(repo.hasSummary(run.id)).toBe(true)
  })

  it('a real run cannot reply to a dry-run post', async () => {
    const { call, repo } = setup()
    repo.saveSlackPost({ ts: 'dry-1-1', run_id: 1, kind: 'dry_run', intended_kind: 'alert', thread_ts: null, text_redacted: 'x', at: 'now' })
    expect((await call('reply_in_thread', { ts: 'dry-1-1', text: 'x' })).body.error).toMatch(/dry run/)
  })

  it('says so when Slack is not connected', async () => {
    const { call } = setup({ slackConnected: false })
    expect((await call('post_slack_message', { kind: 'alert', text: 'x' })).body.error).toMatch(/not connected/)
  })
})

describe('memory tools', () => {
  it('writes redacted notes and reads them back by key and query', async () => {
    const { call, repo } = setup()
    await call('write_memory', { key: 'issue:rowk7lb9w:V10', note: 'old version; alert ts 1765700000.000101; customer bob@x.io' })
    expect(repo.readMemory('issue:rowk7lb9w:V10')!.note).toContain('1765700000.000101')
    expect(repo.readMemory('issue:rowk7lb9w:V10')!.note).not.toContain('bob@x.io')
    expect((await call('read_memory', { key: 'issue:rowk7lb9w:V10' })).body.result.note).toContain('old version')
    expect((await call('read_memory', { query: 'rowk7lb9w' })).body.result.notes).toHaveLength(1)
    expect((await call('list_memory_keys', { prefix: 'issue:' })).body.result.keys).toEqual([
      { key: 'issue:rowk7lb9w:V10', updated_at: '2026-12-15T03:30:00.000Z' },
    ])
  })

  it('rejects odd keys', async () => {
    const { call } = setup()
    expect((await call('write_memory', { key: 'a b; drop', note: 'x' })).body.error).toMatch(/Invalid arguments/)
  })

  it('dry-run writes are readable in the run but never saved', async () => {
    const { call, repo } = setup({ dryRun: true })
    await call('write_memory', { key: 'plug:rowk7lb9w:normal', note: '80% errors is normal (old versions)' })
    expect(repo.readMemory('plug:rowk7lb9w:normal')).toBeUndefined()
    expect((await call('read_memory', { key: 'plug:rowk7lb9w:normal' })).body.result).toMatchObject({ dry_run_write: true })
    expect((await call('list_memory_keys', {})).body.result.keys).toHaveLength(1)
  })
})

describe('analytics tools on the Airtable fixture', () => {
  it('get_fleet_overview compares the day with the 7 days before, sorted by failed, published only', async () => {
    const { call, repo } = setup()
    const { result } = (await call('get_fleet_overview', { day: '2026-12-14' })).body
    expect(result.window).toEqual({ start: '2026-12-14', end: '2026-12-14', days: 1 })
    expect(result.previous_window).toEqual({ start: '2026-12-07', end: '2026-12-13', days: 7 })
    expect(result.columns).toEqual(['plugin_id', 'name', 'runs', 'failed', 'error_pct', 'prev_runs', 'prev_failed', 'prev_error_pct'])
    expect(result.rows.map((r: unknown[]) => r[1])).toEqual(['Slack', 'Gmail', 'Airtable', 'Google Sheets'])
    const airtable = result.rows.find((r: unknown[]) => r[0] === 'rowk7lb9w')
    expect(airtable).toEqual(['rowk7lb9w', 'Airtable', 1944, 1548, 79.63, 13608, 10836, 79.63])
    expect(repo.getPlug('rowk7lb9w')).toMatchObject({ tier: 1 })
  })

  it('get_fleet_overview defaults to the run window and compares a week with the 7 days before it', async () => {
    const { call, repo } = setup()
    repo.db.prepare(`UPDATE agent_runs SET start_date = '2026-12-08', period = 'week'`).run() // the run now checks 12-08..12-14
    const { result } = (await call('get_fleet_overview', {})).body
    expect(result.window).toEqual({ start: '2026-12-08', end: '2026-12-14', days: 7 })
    expect(result.previous_window).toEqual({ start: '2026-12-01', end: '2026-12-07', days: 7 })
    const explicit = (await call('get_fleet_overview', { start: '2026-12-01', end: '2026-12-14' })).body.result
    expect(explicit.window.days).toBe(14)
    expect(explicit.previous_window).toEqual({ start: '2026-11-17', end: '2026-11-30', days: 14 })
  })

  it('get_fleet_overview refuses a backwards window, one longer than 31 days and days after the run', async () => {
    const { call } = setup()
    expect((await call('get_fleet_overview', { start: '2026-12-10', end: '2026-12-09' })).body.error).toMatch(/must not be after/)
    expect((await call('get_fleet_overview', { start: '2026-10-01', end: '2026-12-14' })).body.error).toMatch(/At most 31 days/)
    expect((await call('get_fleet_overview', { start: '2026-12-10', end: '2026-12-15' })).body.error).toMatch(/no data yet/)
  })

  it('get_fleet_overview leaves out disabled plugs and refuses future days', async () => {
    const { call, repo } = setup()
    await call('get_fleet_overview', { day: '2026-12-14' })
    repo.db.prepare(`UPDATE plugs SET enabled = 0 WHERE plugin_id = 'rowbu58rc'`).run()
    const { result } = (await call('get_fleet_overview', { day: '2026-12-14' })).body
    expect(result.rows.some((r: unknown[]) => r[0] === 'rowbu58rc')).toBe(false)
    expect((await call('get_fleet_overview', { day: '2026-12-15' })).body.error).toMatch(/no data yet/)
  })

  it('get_plug_analytics (single day) fills version_daily, and get_plug_history reads it', async () => {
    const { call } = setup()
    const a = (await call('get_plug_analytics', { plugin_id: 'rowk7lb9w', start: '2026-12-14', end: '2026-12-14' })).body.result
    const trigger = a.items.find((i: { name: string }) => i.name === 'Record Created Or Updated')
    expect(trigger.current_version).toBe('V11')
    expect(trigger.versions).toContainEqual(['V10', 'rowwbhe8g8n9', 648, 648, 100, false, 10])
    expect(trigger.versions).toContainEqual(['V11', 'rowwwnxztpx5', 0, 0, 0, true, 2])
    const h = (await call('get_plug_history', { plugin_id: 'rowk7lb9w', days: 7 })).body.result
    expect(h.rows).toContainEqual(['2026-12-14', 'Record Created Or Updated', 'trigger', 'V10', 'rowwbhe8g8n9', false, 648, 648, 100])
    expect((await call('get_plug_history', { plugin_id: 'rowk7lb9w', days: 31 })).body.error).toMatch(/Invalid arguments/)
  })

  it('get_plug_analytics refuses ranges over 31 days', async () => {
    const { call } = setup()
    expect((await call('get_plug_analytics', { plugin_id: 'rowk7lb9w', start: '2026-11-01', end: '2026-12-14' })).body.error).toMatch(/31 days/)
  })

  it('get_error_codes: per status, failures, org count and top-org share; no org ids', async () => {
    const { call } = setup()
    const r = (await call('get_error_codes', { version_id: 'rowwbhe8g8n9', type: 'trigger' })).body.result
    expect(r.type_used).toBe('sheduleTrigger')
    expect(r.statuses).toEqual([
      { status: 401, failed: 432, orgs: 4, top_org_share: 0.25 },
      { status: 400, failed: 216, orgs: 1, top_org_share: 1 },
    ])
    expect(r.orgs_affected).toBe(5)
    expect(JSON.stringify(r)).not.toMatch(/69643|77504/)
  })

  it('get_failed_log_samples: at most 3 redacted samples, never inputs or headers', async () => {
    const { call } = setup()
    const r = (await call('get_failed_log_samples', { version_id: 'rowwbhe8g8n9', status: 401, type: 'trigger' })).body.result
    expect(r.samples).toHaveLength(3)
    expect(r.samples[0]).toMatchObject({ status: 401, message: 'Authentication required' })
    const text = JSON.stringify(r)
    expect(text).not.toMatch(/customer-shop|patFAKE|appQ7xYzK2mN4pL8s|Orders/)
    const r400 = (await call('get_failed_log_samples', { version_id: 'rowwbhe8g8n9', status: 400, type: 'trigger' })).body.result
    expect(JSON.stringify(r400)).toContain('INVALID_PERMISSIONS_OR_MODEL_NOT_FOUND')
    expect(JSON.stringify(r400)).not.toMatch(/98765|buyer@example\.org|appDeletedBase/)
  })

  it('get_action_code: the version asked for and the current one', async () => {
    const { call } = setup()
    await call('get_plug_analytics', { plugin_id: 'rowk7lb9w', start: '2026-12-14', end: '2026-12-14' })
    const r = (await call('get_action_code', { action_id: 'rowrk0go1i82', version: 'v10' })).body.result
    expect(r.requested.version).toBe('V10')
    expect(r.current.version).toBe('V11')
    expect(r.current.code).toContain('offset')
    expect((await call('get_action_code', { action_id: 'rowrk0go1i82', version: 'V99' })).body.error).toMatch(/No version V99/)
  })
})

describe('tool budget slots', () => {
  it('gives one extra slot past the budget for the summary', () => {
    const repo = createRepo(openDb(':memory:'))
    const run = repo.createRun({ date: '2026-12-14', startedAt: 'now', dryRun: true, fixture: null })
    expect(repo.takeToolSlot(run.id, 1)).toBe(1)
    expect(repo.takeToolSlot(run.id, 1)).toBeNull()
    expect(repo.takeSummarySlot(run.id)).toBe(2)
  })
})
