# Plug Health Agent (viaSocket)

An AI agent that keeps viaSocket's live plugs healthy. On the schedule the team picks on the dashboard (daily,
weekly or monthly, at a time of day in IST; 09:00 daily until changed) it wakes up, looks at the whole
fleet, decides which plugs look abnormal against what is normal for each one, investigates them with read-only
tools (error codes, redacted failed-run samples, the plug's code, web search for changelogs and status pages),
alerts Slack only when the team must act, posts one daily summary, and keeps notes in its memory for next time.

The AI runs on **viaSocket AI** and Slack goes through **viaSocket embed**: no model key, no Slack app.

```
 cron 09:00 IST ─┐                        viaSocket AI (one run, webhook delivery)
 npm run agent ──┴─> runner ──POST───────>  goal prompt + 12 tools + web search
                       ▲                         │ calls tools  ▲
      final report ────┘◄── POST /agent/webhook ─┘              │
                                                  /tools/* ─────┘ (shared secret, run id, budget 80, trace)
                                                     │
                      read-only GET client ──────────┤──> Developer Hub analytics (agent token)
                      SQLite: memory, runs, trace ───┤
                      Slack Send_Message via embed ──┘──> #plug-health
```

## What the agent can do (its tools)

| Tool | What it does |
| --- | --- |
| `get_fleet_overview(day)` | Each live plug: runs/failed/error % for the day and the 7 days before, sorted by failed. Every run starts here. |
| `list_live_plugs(days)` | Live plugs by runs, with tier and owner Slack id. |
| `get_plug_analytics(plugin_id, start, end)` | Per-version runs/errors of one plug; a one-day call is also stored for history. |
| `get_plug_history(plugin_id, days ≤ 30)` | Stored daily per-version numbers. |
| `get_error_codes(version_id, type)` | Failures by HTTP status, number of customer orgs, biggest org's share (no org ids). |
| `get_failed_log_samples(version_id, status, type)` | ≤ 3 redacted samples (error fields only). |
| `get_action_code(action_id, version)` | The code of that version and of the current one (secrets masked). |
| `read_memory`, `write_memory`, `list_memory_keys` | Its notes between runs. |
| `post_slack_message(text, kind)` | `alert` when action is needed; `summary` exactly once per run. |
| `reply_in_thread(ts, text)` | Only into threads of its own alerts. |

## Guardrails (in code, not in the prompt)

- **Read-only viaSocket.** Every analytics call goes through `src/viasocket/viasocketClient.ts`: GET only, six
  allowed paths for this org, 3 at a time, retries on 429/5xx (3 tries), 20 s timeout. Anything else throws.
- **Budget**: 80 tool calls per run (`AGENT_MAX_TOOL_CALLS`). Then every tool refuses and tells the agent to wrap
  up; its one summary is still allowed.
- **One summary**: a second is refused; a run that ends without one gets `⚠️ agent run incomplete` from the service.
- **Customer data**: failed-run logs are reduced to redacted error fields before the AI sees them; every Slack text
  and memory note is redacted before it is sent or stored; org ids never leave the tools.
- **Dry run** (`--dry-run`, and every eval run): Slack is never called; posts are stored as `dry_run` with a fake ts;
  memory writes are kept for that run only.
- **Trace**: every tool call (name, redacted args, duration, result size, outcome) is in `tool_calls` and on the
  run's dashboard page.
- One run at a time; tool calls need `TOOLS_SHARED_SECRET` and a running run id; the webhook needs `AI_WEBHOOK_SECRET`.

## Setup

### 1. Environment variables

Copy `.env.example` to `.env` and fill it. **Never commit `.env`** (it is in `.gitignore`).

| Variable | What it is |
| --- | --- |
| `VIASOCKET_API_BASE` | `https://flow-api.viasocket.com` |
| `VIASOCKET_ORG_ID`, `VIASOCKET_PROJECT_ID` | Your workspace (4160) and embed project (`proj64ddsUmr`). |
| `VIASOCKET_EMBED_SECRET` | Embed signing secret: AI and Slack only. |
| `VIASOCKET_AGENT_TOKEN` | Your token from https://flow.viasocket.com/agent-access: read-only analytics only, sent as `Authorization: <token>`. |
| `PLUG_HEALTH_USER_ID` | The embed user whose connected Slack posts (`plug-health-team`). |
| `SLACK_CHANNEL` | Default channel name for the picker (`plug-health`). |
| `PUBLIC_BASE_URL` | **https** address where viaSocket reaches this service (`/tools/*`, `/agent/webhook/*`). |
| `TOOLS_SHARED_SECRET` | Random secret viaSocket AI sends to `/tools/*`: `openssl rand -hex 32`. |
| `AI_WEBHOOK_SECRET` | Random secret viaSocket sends with the answer webhook: `openssl rand -hex 32`. |
| `AGENT_MODEL` | viaSocket AI model tag, default `gtwy:agent`. |
| `AGENT_MAX_TOOL_CALLS` | Tool budget per run, default 80. |
| `DASHBOARD_PORT` | Port, default 8080. |
| `DASHBOARD_PASSWORD` | Basic-auth password for the dashboard (any user name). Needed for `/connect-slack` and the admin API from another machine. |
| `TOP_PLUGS_LIMIT` | Plugs listed per overview, ≤ 200 (the API's cap). |
| `DB_PATH` | SQLite file, default `./data/plug-health.sqlite`. |
| `TZ` | `Asia/Kolkata`. |

Getting the viaSocket keys: on your own computer, in this folder, run `npx -y viasocket-apps setup --no-open`, open
the link it prints, pick the workspace and click **Allow**: it writes the embed keys and your agent token to `.env`
without printing them.

### 2. Run locally

```bash
npm ci
npm run startup-check      # the agent token must belong to VIASOCKET_ORG_ID
npm run dev                # dashboard on http://localhost:8080
```

viaSocket AI must reach `PUBLIC_BASE_URL` over https, so for a local run put a tunnel in front of port 8080 and set
`PUBLIC_BASE_URL` to the tunnel's https address.

### 3. Deploy with Docker

```bash
docker compose up -d --build
docker compose logs -f plug-health      # look for "Startup check passed"
```

- Secrets come from the host's `.env` (`env_file`), or from your host's secret settings as environment variables.
- The SQLite file lives on the `plug-health-data` volume.
- Put an https reverse proxy (Caddy, nginx, a load balancer) in front of the port and set `PUBLIC_BASE_URL` to it.
- Then connect Slack: `docs/slack-setup.md`.

Commands inside the container use the compiled CLIs:

```bash
docker compose exec plug-health node dist/cli/startupCheck.js
docker compose exec plug-health node dist/cli/agent.js --dry-run --wait
docker compose exec plug-health node dist/cli/eval.js --fixture=airtable-2026-12
docker compose exec plug-health node dist/cli/liveTest.js
```

### 4. Or host it on Embarko (no Docker)

The app runs as-is on [Embarko](https://embarko.ai): it listens on `PORT` (0.0.0.0), keeps SQLite under `DATA_DIR`,
and `embarko.json` declares a 15-minute schedule check (`GET /tasks/tick`, checked with Embarko's `CRON_SECRET`); the run
schedule itself is chosen on the dashboard's Schedule page. With `CRON_SECRET` set, no in-process timer runs.

- Deploy: pack the folder without `node_modules`, `.git`, `.env*`, `dist`, `data` and the Docker files, and POST it to
  `https://ship.embarko.ai/apps` with your Embarko key (see https://embarko.ai/docs/quickstart.md).
- Secrets: in the Embarko dashboard, the app's **App setup** page (or the env-vars API). Set `PUBLIC_BASE_URL` to
  `https://<app>.embarko.app`. Do not set `PORT`, `DATA_DIR` or `CRON_SECRET`: Embarko sets them.
- Do **not** turn on Embarko's App Lock: a locked app refuses viaSocket's calls to `/tools/*` and the webhook. Use
  `DASHBOARD_PASSWORD` instead.
- Without `VIASOCKET_AGENT_TOKEN` the service starts in setup mode: the dashboard says what is missing and no run
  starts. With a token that fails the org check it refuses to start.

## Commands

| Command | What it does |
| --- | --- |
| `npm run agent [-- --date=YYYY-MM-DD] [--dry-run] [--wait]` | Starts one agent run in the running service (default: yesterday IST). Weekly/monthly runs: `POST /admin/agent-run` with `{"period":"week"}` or `"month"`. |
| `npm run eval [-- --fixture=airtable-2026-12]` | Runs the real agent on recorded data (dry) and checks the outcome. |
| `npm run startup-check` | The `/oauth/v1/me` org check alone. |
| `npm run live-test [-- --ai-basic] [--ai-tool] [--slack]` | Real calls: AI JSON answer, AI calling one of our tools, one Slack post. |
| `npm test`, `npm run lint`, `npm run typecheck` | Checks. |

## Dashboard

- `/`: last run (status, 🔴/🟠/⚪ counts, tool calls), its findings (sortable), recent runs.
- `/runs/:id`: the run's findings, its Slack posts as sent (redacted), and the full **tool-call trace**: how it reasoned.
- `/memory`: the agent's notes.
- `/plug/:id`: daily error rate per version over 30 days, and the agent's notes on that plug.
- `/schedule`: choose off / daily / weekly / monthly and the time (IST), see the next run, or run now (dry run or real).
  Saving takes effect at once, with no redeploy. A run checks complete days only: daily = yesterday, weekly = the 7 days
  ending yesterday, monthly = from the same day last month to yesterday. The host calls `GET /tasks/tick` every
  15 minutes (`embarko.json`); the tick starts a run only when the saved schedule says one is due, once per firing.
- `/connect-slack`: connect Slack, pick the channel, send a test.

## Rotating secrets

| Secret | How |
| --- | --- |
| `VIASOCKET_AGENT_TOKEN` | https://flow.viasocket.com/agent-access → **Regenerate**; put the new one in the host's `.env` / secret settings; `docker compose up -d` (restart). The old one stops working at once. |
| `VIASOCKET_EMBED_SECRET` | viaSocket → the embed project's **Settings → Signing secret → Replace**; update the host; restart. The Slack connection stays. |
| `TOOLS_SHARED_SECRET`, `AI_WEBHOOK_SECRET` | `openssl rand -hex 32`; update; restart. Do it between runs (a run in progress would lose its tools/webhook). |
| `DASHBOARD_PASSWORD` | Change it; restart. |

If a secret ever lands in a chat, log, commit or screenshot, rotate it.

## Plugs: owners, exclusions, and growing to all ~3,000

- The fleet comes from the analytics API's "top plugs by runs", which returns at most **200 plugs per window**. The
  agent sees those; `TOP_PLUGS_LIMIT` lowers it.
- Owner mentions: `UPDATE plugs SET owner_slack_id = 'U0123ABC' WHERE plugin_id = 'rowk7lb9w';` (the agent pings
  the owner on 🔴 alerts). The daily refresh never overwrites it.
- Exclude a plug: `UPDATE plugs SET enabled = 0 WHERE plugin_id = '…';`.
- The agent can already check **any** plug id with `get_plug_analytics`, even outside the top 200 (for example, ones
  its memory flags).
- **To cover all ~3,000:** the fleet overview needs a source beyond the top-200 endpoint. Options, in order:
  1. Ask for (or find) a paged plug-list analytics endpoint; add its path to `ALLOWED_PATH_PATTERNS` in
     `viasocketClient.ts` (GET only; add a test), and page through it in `get_fleet_overview`.
  2. Rotate: keep a list of all plug ids in `plugs`, and have the overview add a slice of the tail each day (for
     example 200 per day → every plug about every two weeks) by calling the per-plug endpoint, within the budget.
  Raise `AGENT_MAX_TOOL_CALLS` only together with the overview's coverage, and watch run time on `/runs`.

## Evals

`fixtures/airtable-2026-12.json` is a recorded world: Airtable's real response shapes and ids from 8–14 Dec with the
brief's numbers (trigger "Record Created Or Updated" failing only on old versions V6/V8/V9/V10; current V11 unused;
401s from 4 orgs, 400s from one), plus healthy decoys. `npm run eval` runs the real agent on it and checks that it
reports Airtable as **old versions + customer auth**, not as a broken plug, with no red alert, one summary and no
customer data in Slack. Add a fixture per incident you want the agent never to get wrong.

## Project layout

```
src/viasocket/   read-only client (the only viaSocket API route) + analytics parsers
src/tools/       /tools/* router (guardrails) + the 12 handlers
src/agent/       prompt (goal), tool definitions, report schema, runner, eval checks
src/embed/       viaSocket embed: AI (webhook send, history) and Slack (connect, post, reply)
src/privacy/     redaction
src/db/          SQLite schema and repository
src/web/         dashboard, Slack connect page, webhook endpoint
src/cli/         agent, eval, startup-check, live-test
fixtures/        recorded worlds for evals
```
