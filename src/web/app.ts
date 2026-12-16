import express, { type NextFunction, type Request, type Response } from 'express'
import type { Env } from '../config/env.js'
import type { Repo } from '../db/db.js'
import { SLACK_ACTION_ID, type Slack } from '../embed/slack.js'
import { EvalRunError, evaluateStoredRun } from '../agent/evalRun.js'
import { saveSchedule, scheduleStatus, scheduleTick } from '../agent/scheduler.js'
import { describeSchedule, validateSchedule, WEEKDAYS, windowEndingOn, type Period } from '../lib/schedule.js'
import type { AnalyticsApi } from '../viasocket/analytics.js'
import { WEBHOOK_SECRET_HEADER, type AiWebhookBody, type Runner } from '../agent/runner.js'
import type { RunReport } from '../agent/toolDefs.js'
import { FIXTURE_NAME, loadFixture } from '../fixtures/fixtureApi.js'
import { addDays, isDate, todayIST, yesterdayIST } from '../lib/dates.js'
import { log } from '../log.js'
import { createToolsRouter, secretsMatch, type ToolsDeps } from '../tools/router.js'
import { buildSeries, CHART_SCRIPT, errorRateChart } from './chart.js'
import { html, page, sevBadge, type Html } from './html.js'

export interface AppDeps {
  env: Env
  repo: Repo
  runner: Runner | null
  slack: Slack | null
  tools: ToolsDeps
  now?: () => Date
  /** Shown on the dashboard when the startup check has not passed yet (for example, no agent token). */
  setupNotice?: string | null
  /** Read-only analytics, for GET /admin/probe. */
  analytics?: Pick<AnalyticsApi, 'topPlugsRaw'>
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

/** A request from this machine itself, not relayed by a proxy (behind a proxy every visitor arrives from loopback). */
export function isLocalRequest(req: Request): boolean {
  if (req.get('x-forwarded-for') || req.get('forwarded') || req.get('x-real-ip')) return false
  return LOOPBACK.has(req.socket.remoteAddress ?? '')
}

export function createApp(deps: AppDeps): express.Express {
  const { env, repo } = deps
  const now = deps.now ?? (() => new Date())
  const app = express()
  app.disable('x-powered-by')
  app.set('trust proxy', false)

  // Machine endpoints: their own secrets, no basic auth.
  app.get('/healthz', (_req, res) => {
    res.json({ ok: true })
  })
  app.use(createToolsRouter(deps.tools))
  app.post('/agent/webhook/:runId', express.json({ type: () => true, limit: '2mb' }), (req, res) => {
    if (!secretsMatch(req.get(WEBHOOK_SECRET_HEADER), env.AI_WEBHOOK_SECRET)) return res.sendStatus(401)
    res.sendStatus(200) // first: viaSocket waits for this
    const runId = Number(req.params.runId)
    if (!deps.runner || !Number.isInteger(runId)) return
    deps.runner.onWebhook(runId, req.body as AiWebhookBody).catch((e) => log.error(`Webhook for run ${runId} failed`, e))
  })

  // The wake-up when the host runs schedules (Embarko calls it every 15 minutes with Bearer CRON_SECRET). It starts a
  // run only when the schedule saved on the dashboard says one is due. The old path stays so a deploy that still
  // lists it keeps working.
  const tick = async (req: Request, res: Response) => {
    if (!env.CRON_SECRET || !secretsMatch(req.get('authorization'), `Bearer ${env.CRON_SECRET}`)) return res.sendStatus(401)
    try {
      const out = await scheduleTick({ repo, runner: deps.runner, now })
      res.status(out.started ? 202 : 200).send(out.started ? `Started agent run ${out.runId} (${out.window?.period}, ${out.window?.start} to ${out.window?.end})` : `No run: ${out.reason}`)
    } catch (e) {
      res.status(deps.runner ? 500 : 503).send(e instanceof Error ? e.message : String(e))
    }
  }
  app.get('/tasks/tick', tick)
  app.get('/tasks/daily-agent-run', tick)

  // Basic auth for everything else when DASHBOARD_PASSWORD is set.
  app.use((req, res, next) => {
    if (!env.DASHBOARD_PASSWORD) return next()
    const header = req.get('authorization') ?? ''
    const [scheme, encoded] = header.split(' ')
    const password = scheme === 'Basic' && encoded ? Buffer.from(encoded, 'base64').toString().split(':').slice(1).join(':') : ''
    if (secretsMatch(password, env.DASHBOARD_PASSWORD)) return next()
    res.set('WWW-Authenticate', 'Basic realm="Plug Health"').sendStatus(401)
  })

  /** Admin actions (start runs, Slack connect): need the dashboard password, or a local request. */
  const adminOnly = (req: Request, res: Response, next: NextFunction) => {
    if (env.DASHBOARD_PASSWORD || isLocalRequest(req)) return next()
    res.status(403).send('Set DASHBOARD_PASSWORD to use this page from another machine.')
  }

  app.post('/admin/agent-run', adminOnly, express.json(), async (req, res) => {
    if (!deps.runner) return res.status(503).json({ error: 'The agent is not configured' })
    const date = typeof req.body?.date === 'string' ? req.body.date : yesterdayIST(now())
    const fixture = typeof req.body?.fixture === 'string' ? req.body.fixture : null
    const period = req.body?.period === undefined ? 'day' : req.body.period
    if (!isDate(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD (the last day to check)' })
    if (period !== 'day' && period !== 'week' && period !== 'month') return res.status(400).json({ error: 'period must be day, week or month' })
    if (fixture && !FIXTURE_NAME.test(fixture)) return res.status(400).json({ error: 'bad fixture name' })
    if (fixture && period !== 'day') return res.status(400).json({ error: 'fixture runs are one-day runs' })
    try {
      const window = windowEndingOn(period as Period, date)
      const run = await deps.runner.start({ date: window.end, startDate: window.start, period: window.period, dryRun: Boolean(req.body?.dryRun), fixture })
      res.json({ run: { id: run.id, date: run.date, start_date: run.start_date, period: run.period, dry_run: run.dry_run === 1, fixture: run.fixture, status: run.status } })
    } catch (e) {
      res.status(409).json({ error: e instanceof Error ? e.message : String(e) })
    }
  })

  // ---- schedule (what the dashboard's Schedule page reads and saves) ----
  app.get('/admin/schedule', adminOnly, (_req, res) => {
    const st = scheduleStatus(repo, now())
    res.json({ ...st, description: describeSchedule(st.schedule) })
  })

  app.post('/admin/schedule', adminOnly, express.json(), (req, res) => {
    const v = validateSchedule(req.body)
    if (!v.ok) return res.status(400).json({ error: v.error })
    saveSchedule(repo, v.value, now())
    const st = scheduleStatus(repo, now())
    res.json({ ok: true, ...st, description: describeSchedule(st.schedule) })
  })

  app.get('/schedule', adminOnly, (_req, res) => {
    const st = scheduleStatus(repo, now())
    const s = st.schedule
    const sel = (v: unknown, cur: unknown) => (String(v) === String(cur) ? 'selected' : '')
    const next = st.next ? `${st.next.date} at ${st.next.time} IST` : 'none'
    res.send(
      page(
        'Schedule',
        html`<h1>Schedule</h1>
        <p class="muted">When the agent runs by itself. Times are India time (IST). Saving takes effect at once: no redeploy.</p>
        <div class="card">
          <p id="desc"><b>${describeSchedule(s)}</b></p>
          <p class="muted">Next run: <span id="next">${next}</span> · Last scheduled run: <span id="last">${st.lastFired ?? 'never'}</span></p>
        </div>
        <h2>Change it</h2>
        <p><label>Repeat <select id="frequency">
          <option value="off" ${sel('off', s.frequency)}>Off</option>
          <option value="daily" ${sel('daily', s.frequency)}>Daily</option>
          <option value="weekly" ${sel('weekly', s.frequency)}>Weekly</option>
          <option value="monthly" ${sel('monthly', s.frequency)}>Monthly</option></select></label>
        <label id="wd-wrap"> on <select id="weekday">${WEEKDAYS.map((d, i) => html`<option value="${i}" ${sel(i, s.weekday)}>${d}</option>`)}</select></label>
        <label id="md-wrap"> on day <select id="monthday">${Array.from({ length: 28 }, (_, i) => html`<option value="${i + 1}" ${sel(i + 1, s.monthday)}>${i + 1}</option>`)}</select> of the month</label>
        <label> at <input id="time" type="time" step="900" value="${s.time}"></label>
        <button class="primary" id="save">Save</button> <span id="msg" class="muted"></span></p>
        <p class="muted">Daily checks yesterday. Weekly checks the last 7 days. Monthly checks since the same day last month. Today is never checked, because its data is not complete. The host looks every 15 minutes, so a run starts within 15 minutes of the chosen time.</p>
        <h2>Run now</h2>
        <p><label>Check <select id="rperiod"><option value="day">yesterday</option><option value="week">the last 7 days</option><option value="month">the last month</option></select></label>
        <label><input id="rdry" type="checkbox" checked> dry run (nothing is posted to Slack)</label>
        <button id="run">Run now</button> <span id="rmsg" class="muted"></span></p>`,
        scheduleScript(),
      ),
    )
  })

  /**
   * Agent eval for hosts without a shell (Embarko). POST starts a real agent run on a recorded fixture (Slack captured,
   * memory kept for the run only); GET checks the finished run and answers PASS/FAIL per check.
   */
  app.post('/admin/eval', adminOnly, express.json(), async (req, res) => {
    if (!deps.runner) return res.status(503).json({ error: 'The agent is not configured' })
    const name = typeof req.body?.fixture === 'string' ? req.body.fixture : 'airtable-2026-12'
    if (!FIXTURE_NAME.test(name)) return res.status(400).json({ error: 'bad fixture name' })
    try {
      const fixture = loadFixture(name)
      if (!fixture.expect) return res.status(400).json({ error: `Fixture ${name} has no "expect" block` })
      const run = await deps.runner.start({ date: fixture.day, dryRun: true, fixture: name })
      res.status(202).json({ run: { id: run.id, fixture: name, date: run.date }, result_url: `/admin/eval/${run.id}` })
    } catch (e) {
      res.status(409).json({ error: e instanceof Error ? e.message : String(e) })
    }
  })

  app.get('/admin/eval/:id', adminOnly, (req, res) => {
    try {
      const result = evaluateStoredRun(repo, Number(req.params.id))
      if (!result) return res.status(202).json({ status: 'running', note: 'The agent is still working; ask again in a few minutes.' })
      res.json({ verdict: result.pass ? 'EVAL PASSED' : 'EVAL FAILED', ...result, trace: `/runs/${result.run.id}` })
    } catch (e) {
      if (e instanceof EvalRunError) return res.status(e.status).json({ error: e.message })
      res.status(400).json({ error: e instanceof Error ? e.message : String(e) })
    }
  })

  /**
   * Shows how the analytics API reads its date window: totals for a few start/end pairs around `day`, sent exactly as
   * given. Counts only, no customer data. Example: /admin/probe?day=2026-12-14
   */
  app.get('/admin/probe', adminOnly, async (req, res) => {
    if (!deps.analytics) return res.status(503).json({ error: 'analytics not configured' })
    // ?grid=1&from=2026-12-12&to=2026-12-16: every start/end pair between two dates (at most 7 days), to read the
    // API's window rule off real numbers.
    if (req.query.grid) {
      const from = typeof req.query.from === 'string' ? req.query.from : addDays(todayIST(now()), -4)
      const to = typeof req.query.to === 'string' ? req.query.to : todayIST(now())
      if (!isDate(from) || !isDate(to) || from > to || addDays(from, 6) < to) return res.status(400).json({ error: 'from and to must be dates at most 7 days apart' })
      try {
        const dates: string[] = []
        for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d)
        const cells = []
        for (const startTime of dates) {
          for (const endTime of dates) {
            if (endTime < startTime) continue
            const rows = await deps.analytics.topPlugsRaw(startTime, endTime)
            cells.push({ startTime, endTime, plugs: rows.length, total_runs: rows.reduce((n, r) => n + r.total_count, 0), slack_runs: rows.find((r) => r.rowid === 'rowbu58rc')?.total_count ?? null })
          }
        }
        return res.json({ now: now().toISOString(), cells })
      } catch (e) {
        return res.status(502).json({ error: e instanceof Error ? e.message : String(e) })
      }
    }
    const day = typeof req.query.day === 'string' ? req.query.day : yesterdayIST(now())
    if (!isDate(day)) return res.status(400).json({ error: 'day must be YYYY-MM-DD' })
    const windows: Array<[string, string]> = [
      [day, day],
      [addDays(day, -1), day],
      [day, addDays(day, 1)],
      [addDays(day, -1), addDays(day, 1)],
      [todayIST(now()), addDays(todayIST(now()), 1)],
    ]
    try {
      const out = []
      for (const [startTime, endTime] of windows) {
        const rows = await deps.analytics.topPlugsRaw(startTime, endTime)
        const slack = rows.find((r) => r.rowid === 'rowbu58rc')
        out.push({
          startTime,
          endTime,
          plugs: rows.length,
          total_runs: rows.reduce((n, r) => n + r.total_count, 0),
          slack_runs: slack?.total_count ?? null,
        })
      }
      res.json({ day, today: todayIST(now()), windows: out })
    } catch (e) {
      res.status(502).json({ error: e instanceof Error ? e.message : String(e) })
    }
  })

  app.get('/admin/runs/:id', adminOnly, (req, res) => {
    const run = repo.getRun(Number(req.params.id))
    if (!run) return res.sendStatus(404)
    res.json({
      run: { ...run, final_json: undefined },
      report: run.final_json ? JSON.parse(run.final_json) : null,
      slack_posts: repo.slackPosts(run.id),
      tool_calls: repo.toolCalls(run.id).length,
    })
  })

  // ---- dashboard ----
  app.get('/', (_req, res) => {
    const runs = repo.recentRuns(8)
    const last = repo.lastFinishedRun()
    const report = last?.final_json ? (JSON.parse(last.final_json) as RunReport) : null
    const tiles = last
      ? html`<div class="tiles">
          <div class="card tile"><div class="n status ${last.status}">${last.status}</div><div class="l">Last run · ${windowLabel(last)}${last.dry_run ? ' · dry run' : ''}</div></div>
          <div class="card tile"><div class="n">${last.red}</div><div class="l">🔴 Act now</div></div>
          <div class="card tile"><div class="n">${last.orange}</div><div class="l">🟠 Watch</div></div>
          <div class="card tile"><div class="n">${last.white}</div><div class="l">⚪ Customer-side</div></div>
          <div class="card tile"><div class="n">${last.tool_calls}</div><div class="l">Tool calls (max ${env.AGENT_MAX_TOOL_CALLS})</div></div>
        </div>`
      : html`<div class="card">No finished run yet. The agent runs daily at 09:00 IST, or start one with <code>npm run agent</code>.</div>`
    res.send(
      page(
        'Overview',
        html`<h1>Plug health</h1><p class="muted">What the agent found on its last finished run. It decides what to check; open a run to see how it reasoned.</p>
        ${deps.setupNotice ? html`<div class="card" style="border-color: var(--orange); margin-bottom: 12px"><b>Setup not finished.</b> ${deps.setupNotice}</div>` : ''}
        ${tiles}
        <h2>Findings of the last run</h2>${findingsTable(report)}
        <h2>Recent runs</h2>${runsTable(runs)}`,
      ),
    )
  })

  app.get('/runs', (_req, res) => {
    res.send(page('Runs', html`<h1>Agent runs</h1>${runsTable(repo.recentRuns(100))}`))
  })

  app.get('/runs/:id', (req, res) => {
    const run = repo.getRun(Number(req.params.id))
    if (!run) return res.sendStatus(404)
    const report = run.final_json ? (JSON.parse(run.final_json) as RunReport) : null
    const calls = repo.toolCalls(run.id)
    const posts = repo.slackPosts(run.id)
    const trace = calls.map(
      (c) => html`<tr><td class="num">${c.seq}</td><td><code>${c.name}</code></td><td><code>${c.args_json.length > 220 ? `${c.args_json.slice(0, 220)}…` : c.args_json}</code></td>
        <td class="num" data-v="${c.duration_ms}">${c.duration_ms} ms</td><td class="num" data-v="${c.result_bytes}">${(c.result_bytes / 1024).toFixed(1)} KB</td>
        <td>${c.ok ? 'ok' : html`<span class="status failed">${c.error ?? 'error'}</span>`}</td><td class="muted">${c.at.slice(11, 19)}</td></tr>`,
    )
    const postRows = posts.map(
      (p) => html`<tr><td>${p.kind}${p.kind === 'dry_run' ? html` <span class="muted">(${p.intended_kind})</span>` : ''}</td><td class="mono">${p.thread_ts ?? ''}</td><td><pre>${p.text_redacted}</pre></td></tr>`,
    )
    res.send(
      page(
        `Run ${run.id}`,
        html`<h1>Run ${run.id} · ${windowLabel(run)}</h1>
        <p class="muted"><span class="status ${run.status}">${run.status}</span>${run.dry_run ? ' · dry run' : ''}${run.fixture ? ` · fixture ${run.fixture}` : ''} · started ${run.started_at}${run.finished_at ? ` · finished ${run.finished_at}` : ''} · ${run.tool_calls} tool calls · ${run.followups} follow-ups${run.error ? ` · ${run.error}` : ''}</p>
        <h2>Findings</h2>${findingsTable(report)}
        ${report?.notes ? html`<h2>Agent notes</h2><div class="card"><pre>${report.notes}</pre></div>` : ''}
        <h2>Slack</h2>${posts.length ? html`<table><thead><tr><th>Kind</th><th>Thread</th><th>Text (as sent, redacted)</th></tr></thead><tbody>${postRows}</tbody></table>` : html`<p class="muted">Nothing posted.</p>`}
        <h2>Tool-call trace</h2>
        ${calls.length ? html`<table data-sortable><thead><tr><th data-sort="num" class="num">#</th><th data-sort="text">Tool</th><th>Arguments (redacted)</th><th data-sort="num" class="num">Time</th><th data-sort="num" class="num">Result</th><th data-sort="text">Outcome</th><th>At (UTC)</th></tr></thead><tbody>${trace}</tbody></table>` : html`<p class="muted">No tool calls.</p>`}`,
      ),
    )
  })

  app.get('/memory', (_req, res) => {
    const rows = repo.allMemory().map(
      (m) => html`<tr><td><code>${m.key}</code></td><td><pre>${m.note}</pre></td><td class="muted">${m.updated_at.slice(0, 16).replace('T', ' ')}</td><td>${m.run_id ? html`<a href="/runs/${m.run_id}">${m.run_id}</a>` : ''}</td></tr>`,
    )
    res.send(
      page(
        'Memory',
        html`<h1>Agent memory</h1><p class="muted">The notes the agent keeps between runs: what is normal per plug, open issues with their Slack threads, what it already reported.</p>
        ${rows.length ? html`<table data-sortable><thead><tr><th data-sort="text">Key</th><th>Note</th><th data-sort="text">Updated (UTC)</th><th>Run</th></tr></thead><tbody>${rows}</tbody></table>` : html`<div class="card">Empty: the agent has not written any notes yet.</div>`}`,
      ),
    )
  })

  app.get('/plug/:id', (req, res) => {
    const id = String(req.params.id)
    if (!/^[A-Za-z0-9_-]{3,40}$/.test(id)) return res.sendStatus(404)
    const plug = repo.getPlug(id)
    const end = repo.lastFinishedRun()?.date ?? yesterdayIST(now())
    const dates = Array.from({ length: 30 }, (_, i) => addDays(end, i - 29))
    const rows = repo.plugHistory(id, dates[0]!)
    const notes = repo.searchMemory(id, 20)
    res.send(
      page(
        plug?.name ?? id,
        html`<h1>${plug?.name ?? id}</h1><p class="muted"><code>${id}</code>${plug ? ` · tier ${plug.tier}${plug.owner_slack_id ? ` · owner ${plug.owner_slack_id}` : ''}${plug.enabled ? '' : ' · disabled'}` : ''}</p>
        <h2>Daily error rate per version, last 30 days</h2>${errorRateChart(buildSeries(rows, dates), dates)}
        <h2>Agent notes about this plug</h2>
        ${notes.length ? html`<table><tbody>${notes.map((m) => html`<tr><td><code>${m.key}</code></td><td><pre>${m.note}</pre></td></tr>`)}</tbody></table>` : html`<p class="muted">None.</p>`}`,
        CHART_SCRIPT,
      ),
    )
  })

  // ---- Slack connection (admin) ----
  app.get('/connect-slack', adminOnly, async (_req, res) => {
    let status: Html
    if (!deps.slack) status = html`<div class="card">viaSocket embed is not configured (VIASOCKET_EMBED_SECRET).</div>`
    else {
      try {
        const s = await deps.slack.status()
        status = html`<div class="tiles">
          <div class="card tile"><div class="n status ${s.connected && !s.expired ? 'completed' : 'failed'}">${s.connected ? (s.expired ? 'expired' : 'connected') : 'not connected'}</div><div class="l">Slack account</div></div>
          <div class="card tile"><div class="n">${s.channelLabel ?? '—'}</div><div class="l">Channel</div></div></div>`
      } catch (e) {
        status = html`<div class="card">Could not read the connection: ${e instanceof Error ? e.message : String(e)}</div>`
      }
    }
    res.send(
      page(
        'Slack',
        html`<h1>Slack connection</h1>
        <p class="muted">Messages are posted by the Slack account connected here, through viaSocket. Connect once, pick the channel, then send a test message. Steps: docs/slack-setup.md.</p>
        ${status}
        <h2>1. Connect</h2><p><button class="primary" id="connect">Connect Slack</button> <span id="cmsg" class="muted"></span></p>
        <h2>2. Channel</h2><p><select id="channel"><option>Connect first…</option></select> <button id="save">Save channel</button> <span id="chmsg" class="muted"></span></p>
        <h2>3. Test</h2><p><button id="test">Send a test message</button> <span id="tmsg" class="muted"></span></p>`,
        connectScript(env.SLACK_CHANNEL),
      ).replace('</head>', '<script src="https://flow.viasocket.com/connect.js"></script></head>'),
    )
  })

  app.get('/connect-slack/token', adminOnly, async (_req, res) => {
    if (!deps.slack) return res.status(503).json({ error: 'not configured' })
    try {
      res.json(await deps.slack.connectParams())
    } catch (e) {
      res.status(502).json({ error: e instanceof Error ? e.message : String(e) })
    }
  })

  app.post('/connect-slack/connected', adminOnly, express.json(), async (req, res) => {
    if (!deps.slack) return res.status(503).json({ error: 'not configured' })
    const authId = String(req.body?.authId ?? '')
    if (!/^[A-Za-z0-9_-]{3,80}$/.test(authId)) return res.status(400).json({ error: 'bad authId' })
    try {
      await deps.slack.saveConnection(authId)
      res.json({ ok: true })
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : String(e) })
    }
  })

  app.get('/connect-slack/channels', adminOnly, async (req, res) => {
    if (!deps.slack) return res.status(503).json({ error: 'not configured' })
    try {
      const search = typeof req.query.search === 'string' ? req.query.search : undefined
      res.json({ options: await deps.slack.channelOptions(search), current: repo.getSetting('slack_channel_id') ?? null })
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : String(e) })
    }
  })

  app.post('/connect-slack/channel', adminOnly, express.json(), async (req, res) => {
    if (!deps.slack) return res.status(503).json({ error: 'not configured' })
    const id = String(req.body?.id ?? '')
    try {
      const option = (await deps.slack.channelOptions()).find((o) => o.value === id)
      if (!option) return res.status(400).json({ error: 'Pick a channel from the list' })
      deps.slack.setChannel(option.value, option.label)
      res.json({ ok: true, label: option.label })
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : String(e) })
    }
  })

  let testInFlight = false
  let lastTestAt = 0
  app.post('/connect-slack/test', adminOnly, async (_req, res) => {
    if (!deps.slack) return res.status(503).json({ error: 'not configured' })
    // One test message per click: refuse a repeat while one is sending or within 10 s of the last.
    if (testInFlight || Date.now() - lastTestAt < 10_000) return res.status(429).json({ error: 'A test message was just sent. Wait a few seconds.' })
    testInFlight = true
    try {
      const text = '👋 Plug Health is connected. Daily summaries and alerts will appear in this channel.'
      const { ts } = await deps.slack.poster.post(text)
      repo.saveSlackPost({ ts, run_id: null, kind: 'guard', intended_kind: 'test', thread_ts: null, text_redacted: text, at: now().toISOString() })
      lastTestAt = Date.now()
      res.json({ ok: true, ts })
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : String(e) })
    } finally {
      testInFlight = false
    }
  })

  return app
}

/** The days a run checked: one date, or "start to end" for a week or a month. */
function windowLabel(r: { date: string; start_date: string | null }): string {
  return r.start_date && r.start_date !== r.date ? `${r.start_date} to ${r.date}` : r.date
}

function findingsTable(report: RunReport | null): Html {
  if (!report) return html`<p class="muted">No report.</p>`
  if (report.findings.length === 0) return html`<p class="muted">No findings: nothing looked abnormal.</p>`
  const order = { red: 0, orange: 1, white: 2 } as const
  const rows = [...report.findings]
    .sort((a, b) => order[a.severity] - order[b.severity])
    .map(
      (f) => html`<tr><td data-v="${order[f.severity]}">${sevBadge(f.severity)}</td><td><a href="/plug/${f.plugin_id}">${f.plugin_name}</a></td><td>${f.item_name}</td><td>${f.version_label}</td><td><code>${f.category}</code></td><td>${f.alerted ? 'yes' : ''}</td><td>${f.evidence}</td></tr>`,
    )
  return html`<table data-sortable><thead><tr><th data-sort="num">Severity</th><th data-sort="text">Plug</th><th data-sort="text">Item</th><th data-sort="text">Version</th><th data-sort="text">Cause</th><th data-sort="text">Alerted</th><th>Evidence</th></tr></thead><tbody>${rows}</tbody></table>`
}

function runsTable(runs: ReturnType<Repo['recentRuns']>): Html {
  if (runs.length === 0) return html`<p class="muted">No runs yet.</p>`
  return html`<table data-sortable><thead><tr><th data-sort="num" class="num">Run</th><th data-sort="text">Day checked</th><th data-sort="text">Status</th><th data-sort="num" class="num">Tool calls</th><th class="num">🔴</th><th class="num">🟠</th><th class="num">⚪</th><th>Mode</th><th>Started (UTC)</th></tr></thead><tbody>
  ${runs.map(
    (r) => html`<tr><td class="num"><a href="/runs/${r.id}">${r.id}</a></td><td>${windowLabel(r)}</td><td><span class="status ${r.status}">${r.status}</span></td><td class="num">${r.tool_calls}</td><td class="num">${r.red}</td><td class="num">${r.orange}</td><td class="num">${r.white}</td><td>${r.fixture ? `fixture ${r.fixture}` : r.dry_run ? 'dry run' : 'live'}</td><td class="muted">${r.started_at.slice(0, 16).replace('T', ' ')}</td></tr>`,
  )}</tbody></table>`
}

function connectScript(defaultChannel: string): string {
  return `
(function () {
  var params = null;
  var $ = function (id) { return document.getElementById(id); };
  var say = function (id, t) { $(id).textContent = t; };
  fetch('/connect-slack/token').then(function (r) { return r.json(); }).then(function (p) { params = p; if (p.error) say('cmsg', p.error); });
  function loadChannels() {
    fetch('/connect-slack/channels').then(function (r) { return r.json(); }).then(function (d) {
      if (d.error) { say('chmsg', d.error); return; }
      var sel = $('channel'); sel.innerHTML = '';
      d.options.forEach(function (o) {
        var opt = document.createElement('option'); opt.value = o.value; opt.textContent = o.label;
        var name = o.label.replace(/^#/, '');
        if (d.current ? o.value === d.current : name === ${JSON.stringify(defaultChannel)}) opt.selected = true;
        sel.appendChild(opt);
      });
    });
  }
  loadChannels();
  $('connect').onclick = function () {
    if (!params || !params.token) { say('cmsg', 'Not ready yet'); return; }
    var opts = { filteredActions: [${JSON.stringify(SLACK_ACTION_ID)}], skipActionSelection: true,
      onSuccess: function (r) {
        fetch('/connect-slack/connected', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ authId: r.data.id }) })
          .then(function (x) { return x.json(); }).then(function (d) { say('cmsg', d.ok ? 'Connected.' : d.error); loadChannels(); });
      },
      onError: function (e) { say('cmsg', (e && e.error && e.error.message) || 'Connection failed'); } };
    if (params.authId) opts.authId = params.authId;
    openViasocketConnection(params.token, params.serviceId, opts);
  };
  $('save').onclick = function () {
    fetch('/connect-slack/channel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: $('channel').value }) })
      .then(function (r) { return r.json(); }).then(function (d) { say('chmsg', d.ok ? 'Saved: ' + d.label : d.error); });
  };
  $('test').onclick = function () {
    var btn = $('test'); if (btn.disabled) return;
    btn.disabled = true; say('tmsg', 'Sending…');
    fetch('/connect-slack/test', { method: 'POST' }).then(function (r) { return r.json(); })
      .then(function (d) { say('tmsg', d.ok ? 'Sent.' : d.error); })
      .catch(function () { say('tmsg', 'Request failed'); })
      .then(function () { setTimeout(function () { btn.disabled = false; }, 10000); });
  };
})();`
}

function scheduleScript(): string {
  return `
(function () {
  var $ = function (id) { return document.getElementById(id); };
  function toggle() {
    var f = $('frequency').value;
    $('wd-wrap').style.display = f === 'weekly' ? '' : 'none';
    $('md-wrap').style.display = f === 'monthly' ? '' : 'none';
    $('time').disabled = f === 'off';
  }
  $('frequency').onchange = toggle; toggle();
  function show(d) {
    $('desc').innerHTML = ''; var b = document.createElement('b'); b.textContent = d.description; $('desc').appendChild(b);
    $('next').textContent = d.next ? d.next.date + ' at ' + d.next.time + ' IST' : 'none';
    $('last').textContent = d.lastFired || 'never';
  }
  $('save').onclick = function () {
    var btn = $('save'); if (btn.disabled) return; btn.disabled = true; $('msg').textContent = 'Saving…';
    fetch('/admin/schedule', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ frequency: $('frequency').value, time: $('time').value || '09:00', weekday: Number($('weekday').value), monthday: Number($('monthday').value) }) })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (x) { if (x.ok) { show(x.d); $('msg').textContent = 'Saved.'; } else { $('msg').textContent = x.d.error || 'Could not save'; } })
      .catch(function () { $('msg').textContent = 'Request failed'; })
      .then(function () { btn.disabled = false; });
  };
  $('run').onclick = function () {
    var btn = $('run'); if (btn.disabled) return; btn.disabled = true; $('rmsg').textContent = 'Starting…';
    fetch('/admin/agent-run', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ period: $('rperiod').value, dryRun: $('rdry').checked }) })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (x) {
        if (x.ok) { $('rmsg').textContent = ''; var a = document.createElement('a'); a.href = '/runs/' + x.d.run.id; a.textContent = 'Run ' + x.d.run.id + ' started: open it'; $('rmsg').appendChild(a); }
        else { $('rmsg').textContent = x.d.error || 'Could not start'; }
      })
      .catch(function () { $('rmsg').textContent = 'Request failed'; })
      .then(function () { setTimeout(function () { btn.disabled = false; }, 5000); });
  };
})();`
}
