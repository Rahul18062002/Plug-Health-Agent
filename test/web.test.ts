import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { readEnv } from '../src/config/env.js'
import { createRepo, openDb } from '../src/db/db.js'
import { createFixtureApi, loadFixture } from '../src/fixtures/fixtureApi.js'
import type { Runner } from '../src/agent/runner.js'
import { createApp } from '../src/web/app.js'

const fixture = loadFixture('airtable-2026-12')

function setup(over: Record<string, string> = {}, extra: { setupNotice?: string; noRunner?: boolean; slack?: unknown; analytics?: unknown } = {}) {
  const env = readEnv({
    VIASOCKET_ORG_ID: '4160',
    VIASOCKET_PROJECT_ID: 'proj64ddsUmr',
    TOOLS_SHARED_SECRET: 'tools-secret',
    AI_WEBHOOK_SECRET: 'hook-secret',
    ...over,
  })
  const repo = createRepo(openDb(':memory:'))
  const runner = {
    start: vi.fn(async (o: { date: string; dryRun: boolean; fixture?: string | null }) =>
      repo.createRun({ date: o.date, startedAt: 'now', dryRun: o.dryRun, fixture: o.fixture ?? null }),
    ),
    onWebhook: vi.fn(async () => {}),
  } as unknown as Runner
  const app = createApp({
    env,
    repo,
    runner: extra.noRunner ? null : runner,
    setupNotice: extra.setupNotice ?? null,
    slack: (extra.slack ?? null) as never,
    analytics: extra.analytics as never,
    tools: { repo, analyticsFor: () => createFixtureApi(fixture), slack: () => null, sharedSecret: 'tools-secret', maxToolCalls: 80, topPlugsLimit: 200 },
    now: () => new Date('2026-12-15T04:00:00Z'),
  })
  return { app, repo, runner }
}

describe('webhook endpoint', () => {
  it('needs the webhook secret', async () => {
    const { app, runner } = setup()
    expect((await request(app).post('/agent/webhook/1').send({ success: true })).status).toBe(401)
    expect(runner.onWebhook).not.toHaveBeenCalled()
  })

  it('answers 200 and hands the body to the runner (text/plain bodies too)', async () => {
    const { app, runner } = setup()
    const res = await request(app)
      .post('/agent/webhook/7')
      .set('x-webhook-secret', 'hook-secret')
      .set('content-type', 'text/plain')
      .send(JSON.stringify({ response: { data: { display_name: 'title' } } }))
    expect(res.status).toBe(200)
    await vi.waitFor(() => expect(runner.onWebhook).toHaveBeenCalledWith(7, { response: { data: { display_name: 'title' } } }))
  })
})

describe('dashboard and admin', () => {
  it('basic auth protects the dashboard when DASHBOARD_PASSWORD is set, but not /tools, the webhook or /healthz', async () => {
    const { app } = setup({ DASHBOARD_PASSWORD: 'pw-123456' })
    expect((await request(app).get('/')).status).toBe(401)
    expect((await request(app).get('/').auth('admin', 'pw-123456')).status).toBe(200)
    expect((await request(app).get('/healthz')).status).toBe(200)
    expect((await request(app).post('/agent/webhook/1').set('x-webhook-secret', 'hook-secret').send({})).status).toBe(200)
    expect((await request(app).post('/tools/read_memory').send({})).status).toBe(401) // its own secret
  })

  it('starts a run from the admin endpoint (yesterday IST by default)', async () => {
    const { app, runner } = setup()
    const res = await request(app).post('/admin/agent-run').send({ dryRun: true })
    expect(res.body.run).toMatchObject({ date: '2026-12-14', dry_run: true })
    expect(runner.start).toHaveBeenCalledWith({ date: '2026-12-14', dryRun: true, fixture: null })
    expect((await request(app).post('/admin/agent-run').send({ date: '14/12/2026' })).status).toBe(400)
    expect((await request(app).post('/admin/agent-run').send({ fixture: '../etc/passwd' })).status).toBe(400)
  })

  it('shows the last run, its findings, the tool-call trace, Slack posts and memory, with no customer data', async () => {
    const { app, repo } = setup()
    const run = repo.createRun({ date: '2026-12-14', startedAt: '2026-12-15T03:30:00Z', dryRun: false, fixture: null })
    repo.logToolCall({ run_id: run.id, seq: 1, name: 'get_fleet_overview', args_json: '{"day":"2026-12-14"}', duration_ms: 420, result_bytes: 3100, ok: 1, error: null, at: '2026-12-15T03:30:05Z' })
    repo.saveSlackPost({ ts: '1765700000.000100', run_id: run.id, kind: 'summary', intended_kind: 'summary', thread_ts: null, text_redacted: '🟠 Airtable old versions <script>x</script>', at: 'now' })
    repo.writeMemory('plug:rowk7lb9w:normal', 'About 80% errors, all on old versions', run.id, '2026-12-15T03:31:00Z')
    repo.updateRun(run.id, {
      status: 'completed',
      finished_at: '2026-12-15T03:40:00Z',
      orange: 1,
      final_json: JSON.stringify({ summary_posted: true, checked_plugs: [], notes: '', findings: [{ plugin_id: 'rowk7lb9w', plugin_name: 'Airtable', item_name: 'Record Created Or Updated', version_label: 'V10', category: 'old_version', severity: 'orange', alerted: false, evidence: '648/648' }] }),
    })
    const home = (await request(app).get('/')).text
    expect(home).toContain('completed')
    expect(home).toContain('old_version')
    const detail = (await request(app).get(`/runs/${run.id}`)).text
    expect(detail).toContain('get_fleet_overview')
    expect(detail).toContain('420 ms')
    expect(detail).not.toContain('<script>x</script>') // escaped
    expect(detail).toContain('&lt;script&gt;')
    expect((await request(app).get('/memory')).text).toContain('plug:rowk7lb9w:normal')
  })

  it('draws the plug chart from version_daily', async () => {
    const { app, repo } = setup()
    repo.upsertVersionDaily([
      { date: '2026-12-13', plugin_id: 'rowk7lb9w', item_type: 'trigger', item_name: 'Record Created Or Updated', action_id: 'a', version_id: 'v10', version_label: 'V10', is_current: 0, runs: 600, errors: 600, error_rate: 1 },
      { date: '2026-12-14', plugin_id: 'rowk7lb9w', item_type: 'trigger', item_name: 'Record Created Or Updated', action_id: 'a', version_id: 'v10', version_label: 'V10', is_current: 0, runs: 648, errors: 648, error_rate: 1 },
    ])
    const res = await request(app).get('/plug/rowk7lb9w')
    expect(res.text).toContain('<svg')
    expect(res.text).toContain('V10 · Record Created Or Updated')
    expect(res.text).toContain('Table view')
    expect((await request(app).get('/plug/..%2Fx')).status).toBe(404)
  })

  it('connect-slack says when embed is not configured', async () => {
    const { app } = setup()
    expect((await request(app).get('/connect-slack')).text).toContain('not configured')
    expect((await request(app).get('/connect-slack/token')).status).toBe(503)
  })
})

describe('hosting (Embarko)', () => {
  it('reads PORT over DASHBOARD_PORT and puts the database under DATA_DIR', () => {
    const env = readEnv({ VIASOCKET_ORG_ID: '4160', VIASOCKET_PROJECT_ID: 'p', PORT: '3000', DASHBOARD_PORT: '8080', DATA_DIR: '/data' })
    expect(env.LISTEN_PORT).toBe(3000)
    expect(env.DB_PATH).toBe('/data/plug-health.sqlite')
    const local = readEnv({ VIASOCKET_ORG_ID: '4160', VIASOCKET_PROJECT_ID: 'p' })
    expect(local).toMatchObject({ LISTEN_PORT: 8080, DB_PATH: './data/plug-health.sqlite' })
  })

  it('the daily task needs Bearer CRON_SECRET and starts one run for yesterday', async () => {
    const { app, runner } = setup({ CRON_SECRET: 'cron-secret-123' })
    expect((await request(app).get('/tasks/daily-agent-run')).status).toBe(401)
    expect((await request(app).get('/tasks/daily-agent-run').set('authorization', 'Bearer wrong')).status).toBe(401)
    const ok = await request(app).get('/tasks/daily-agent-run').set('authorization', 'Bearer cron-secret-123')
    expect(ok.status).toBe(202)
    expect(ok.text).toMatch(/Started agent run \d+ for 2026-12-14/)
    expect(runner.start).toHaveBeenCalledWith({ date: '2026-12-14', dryRun: false })
  })

  it('the daily task is refused when the host set no CRON_SECRET', async () => {
    const { app } = setup()
    expect((await request(app).get('/tasks/daily-agent-run').set('authorization', 'Bearer ')).status).toBe(401)
  })

  it('in setup mode the dashboard says what is missing and the daily task answers 503', async () => {
    const { app } = setup({ CRON_SECRET: 'c' }, { setupNotice: 'VIASOCKET_AGENT_TOKEN is not set', noRunner: true })
    expect((await request(app).get('/')).text).toContain('VIASOCKET_AGENT_TOKEN is not set')
    expect((await request(app).get('/tasks/daily-agent-run').set('authorization', 'Bearer c')).status).toBe(503)
  })

  it('a request relayed by a proxy is never treated as local for admin pages', async () => {
    const { app } = setup()
    expect((await request(app).post('/admin/agent-run').send({})).status).toBe(200)
    expect((await request(app).post('/admin/agent-run').set('x-forwarded-for', '203.0.113.9').send({})).status).toBe(403)
    expect((await request(app).get('/connect-slack').set('x-forwarded-for', '203.0.113.9')).status).toBe(403)
  })
})

describe('admin eval endpoint', () => {
  it('starts the fixture run in dry mode and needs the dashboard password', async () => {
    const { app, runner } = setup({ DASHBOARD_PASSWORD: 'pw-123456' })
    expect((await request(app).post('/admin/eval').send({})).status).toBe(401)
    const res = await request(app).post('/admin/eval').auth('admin', 'pw-123456').send({})
    expect(res.status).toBe(202)
    expect(res.body.run).toMatchObject({ fixture: 'airtable-2026-12' })
    expect(runner.start).toHaveBeenCalledWith({ date: fixture.day, dryRun: true, fixture: 'airtable-2026-12' })
  })

  it('rejects a bad fixture name', async () => {
    const { app } = setup({ DASHBOARD_PASSWORD: 'pw-123456' })
    expect((await request(app).post('/admin/eval').auth('admin', 'pw-123456').send({ fixture: '../x' })).status).toBe(400)
  })

  it('answers 202 while running and a verdict with checks once finished', async () => {
    const { app, repo } = setup({ DASHBOARD_PASSWORD: 'pw-123456' })
    const run = repo.createRun({ date: fixture.day, startedAt: 'now', dryRun: true, fixture: 'airtable-2026-12' })
    const running = await request(app).get(`/admin/eval/${run.id}`).auth('admin', 'pw-123456')
    expect(running.status).toBe(202)
    repo.updateRun(run.id, { status: 'incomplete', finished_at: 'later' })
    const done = await request(app).get(`/admin/eval/${run.id}`).auth('admin', 'pw-123456')
    expect(done.status).toBe(200)
    expect(done.body.verdict).toBe('EVAL FAILED') // no report, no summary
    expect(done.body.checks.length).toBeGreaterThan(5)
  })

  it('404 for an unknown run, 400 for a run without a fixture', async () => {
    const { app, repo } = setup({ DASHBOARD_PASSWORD: 'pw-123456' })
    expect((await request(app).get('/admin/eval/99').auth('admin', 'pw-123456')).status).toBe(404)
    const live = repo.createRun({ date: '2026-12-14', startedAt: 'now', dryRun: true, fixture: null })
    expect((await request(app).get(`/admin/eval/${live.id}`).auth('admin', 'pw-123456')).status).toBe(400)
  })
})

describe('Slack test message', () => {
  it('sends once per click: a repeat while sending or just after is refused', async () => {
    let release!: () => void
    const post = vi.fn(() => new Promise<{ ts: string }>((r) => (release = () => r({ ts: '1.1' }))))
    const { app } = setup({ DASHBOARD_PASSWORD: 'pw-123456' }, { slack: { poster: { post } } })
    const first = request(app).post('/connect-slack/test').auth('admin', 'pw-123456').then((r) => r)
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1))
    expect((await request(app).post('/connect-slack/test').auth('admin', 'pw-123456')).status).toBe(429)
    release()
    expect((await first).status).toBe(200)
    expect((await request(app).post('/connect-slack/test').auth('admin', 'pw-123456')).status).toBe(429)
    expect(post).toHaveBeenCalledTimes(1)
  })
})

describe('admin probe', () => {
  it('reports totals per window, needs the password', async () => {
    const topPlugsRaw = vi.fn(async (s: string, e: string) => [
      { rowid: 'rowbu58rc', name: 'Slack', status: 'published', total_count: s === e ? 0 : 100, failed_count: 0 },
    ])
    const { app } = setup({ DASHBOARD_PASSWORD: 'pw-123456' }, { analytics: { topPlugsRaw } })
    expect((await request(app).get('/admin/probe')).status).toBe(401)
    const res = await request(app).get('/admin/probe?day=2026-12-14').auth('admin', 'pw-123456')
    expect(res.status).toBe(200)
    expect(res.body.windows[0]).toMatchObject({ startTime: '2026-12-14', endTime: '2026-12-14', slack_runs: 0 })
    expect(res.body.windows[2]).toMatchObject({ startTime: '2026-12-14', endTime: '2026-12-15', slack_runs: 100 })
    expect((await request(app).get('/admin/probe?day=nope').auth('admin', 'pw-123456')).status).toBe(400)
  })
})
