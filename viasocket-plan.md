# Plug Health Agent: plan

Status: **waiting for approval.** No code yet. Skill read: `viasocket-integrations`, version `2026-12-14.1`
(SDK format), plus ai, ai/tools, ai/models, app-integrations, actions-and-events, connect, test-connection,
setup, agent-access and working. `viasocket-apps` checked at **0.21.4**.

## 1. Where the skill and the brief disagree (I follow the brief unless marked)

| # | Topic | Brief | Skill / docs | What I'll do |
|---|---|---|---|---|
| 1 | Sign-in | Run `npx -y viasocket-apps setup --no-open` if the embed secret is missing | Run it only on the developer's own computer, **never in a cloud sandbox**: its browser sign-in returns to the machine that runs it | This session is a cloud container. **You** run the setup command on your machine (command below). Here, I can get the embed secret with the viaSocket connector's `get_viasocket_embed_secret` (writes it to `.env`, encrypted end to end, never shown) so the AI calls can be tested in this session. |
| 2 | Slack channel | `SLACK_CHANNEL=plug-health` in env | A channel is an id the user **picks from a list** (`listOptions`), never typed | `/connect-slack` shows a channel picker after Connect, pre-selected to the channel named `SLACK_CHANNEL`. The picked id is saved in the DB. `SLACK_CHANNEL` stays as the default. |
| 3 | AI delivery | `webhook` only if the docs require it for tools/web | Tools and web search/read work on sync. Only the built-in **browser** needs webhook/rtlayer | Sync. The prompt tells the AI to search and read pages, not to drive the browser. |
| 4 | Max 8 tool calls | Per issue | No API option for this | Enforced by my `/tools/*` endpoints. Each call carries an `X-Investigation-Id` header, and after 8 calls the endpoint answers "budget used, answer now". The prompt states the limit too. |
| 5 | `askAi` | Name used in the brief | SDK method is `viasocket.user(id).ai.send(...)` | A thin `askAi()` wrapper around `ai.send`. |
| 6 | Thread id | `thread_id = issue_key` | `threadId` allows only `[A-Za-z0-9_-]`, ≤100 chars; `issue_key` contains `:` | `inv-<plugin_id>-<version_id>-<category>`: same issue, same thread, just a legal spelling. |
| 7 | Secrets storage | Secrets only in env | The Slack enabled-app `script_id` is a credential, and the docs say to keep it in the product's DB | Stored in the SQLite `settings` table and never logged or shown. The DB file is gitignored and lives on a volume. |

## 2. Embed actions: who supplies each value

### 2a. viaSocket AI: `user.ai.send` (investigator and digest)

User: `PLUG_HEALTH_USER_ID` (`plug-health-team`), one fixed id because no person is present.

| input | investigator (🔴 only) | digest summary line | who gives it |
|---|---|---|---|
| `message` | the issue's facts: plug, item, version, rates, codes, orgs (no customer data) | today's counts | my code, per run |
| `threadId` | `inv-<plugin>-<version>-<category>` | `digest-<date>` | my code |
| `prompt` | the system prompt from brief §8 + tool rules + "no customer data" | "one-line summary" | my code |
| `model` | `gtwy:reasoning` (judgement across evidence) | `gtwy:summarization:fast` | my code (in config) |
| `service` | left out: the tag picks the model (0.21.4 allows a tag alone) | same | n/a |
| `responseType` / `jsonSchema` | `json_schema` with `likely_cause, is_plug_bug, evidence[], suggested_fix, confidence` (no min/max keywords: Anthropic refuses them) | `text` | my code |
| `tools[]` | 4 tools: url = `PUBLIC_BASE_URL/tools/...`, headers = `X-Tools-Secret: TOOLS_SHARED_SECRET` + `X-Investigation-Id` | none | my code. **The AI fills each tool's `fields` per call.** |
| built-in web search | always on | n/a | viaSocket |
| `delivery` | sync | sync | my code |

Tools (POST, JSON body, all read-only; each wraps `viasocketClient` or the DB):

| tool | fields the AI fills | returns |
|---|---|---|
| `get_error_codes` | `version_id`, `type` | `{status: count}` + org count (org ids hashed) |
| `get_failed_log_samples` | `version_id`, `status`, `type` | at most 3 **redacted** samples: message, status, error body |
| `get_version_history` | `plugin_id`, `version_id` | daily runs/errors/rate from `version_daily` |
| `get_action_code` | `action_id`, `version_label` | `perform` code of that version and of the current one (secrets in code literals masked) |

### 2b. Slack: `Send_Block_Kit_Message` `v5` on `slack`, run through the enabled app

One action does everything: the 🔴 alert, the digest, and the thread replies (`isReplyMessage` + `thread_ts`).
`Send_Message` v110 is the fallback if Block Kit rendering misbehaves on the real run.

| input | who gives it | when |
|---|---|---|
| `channel_id` | **you**, picked from your Slack channels on `/connect-slack` (pre-selected: `SLACK_CHANNEL`) | once, right after Connect |
| `messageto` | my code: `"channel"` | per run |
| `notification_type` | my code: `"none"` (owner gets an `<@U…>` mention in the text) | per run |
| `content` | my code: Block Kit JSON built from DB data; the cause/fix text comes from the investigator AI | per run |
| `isScheduledMessage` | my code: `"no"` | per run |
| `isReplyMessage`, `thread_ts`, `reply_broadcast` | my code: from the issue's stored `slack_ts`, `false` | per run (replies only) |
| `bot_details` | my code: `{ bot_name: "Plug Health" }` | per run |
| `unfurl_links`, `unfurl_media` | my code: `false` | per run |
| `userId`, `tagged_users`, `post_at`, `buttons` | left out on purpose | n/a |

Setup calls: `user.serviceIdFor('slack')` (catalog: `rowbu58rc`), `user.token()` for the Connect popup (browser
gets the token, never the secret), `connect()` from `viasocket-apps/browser` with action `row5emwonzmu`, check the
returned `auth_id` against `user.listConnections()`, then `findEnabled('slack') ?? enable('slack', authId)` once and
`listOptions('slack','Send_Block_Kit_Message',{fieldKey:'channel_id'})` for the picker. The post's `ts` (for threads)
is read from the real `runAction` response, not the docs sample.

## 3. Folders and modules

```
src/
  config/env.ts            zod-validated env; secrets never logged
  config/thresholds.ts     every number of the classifier and candidates in one place
  viasocket/viasocketClient.ts   THE read-only client: GET only, path allowlist, 3 concurrent, retry 429/5xx x3, 20 s timeout
  viasocket/analytics.ts         typed wrappers for endpoints a–e + /oauth/v1/me
  embed/viasocket.ts       ViaSocket instance (embed keys only)
  embed/ai.ts              askAi() wrapper
  embed/slack.ts           connect state, channel, post / reply
  privacy/redact.ts        masks emails, phones, tokens/keys/JWTs, long ids; snippet builder
  db/schema.sql, db.ts     better-sqlite3, plain SQL (Postgres-friendly types), repositories
  pipeline/                plugList, collect, baseline, candidates, codes, classify (pure),
                           issues (pure dedupe/escalate/recover decisions), run, report
  investigator/            prompt, schema, tool budget, investigate()
  tools/router.ts          /tools/* (shared-secret check, budget, read-only)
  slack/blocks.ts          alert, digest, recovery, escalation Block Kit builders
  web/                     express app: /, /plug/:id, /connect-slack, basic auth, server-side SVG charts
  cli/check.ts             npm run check [-- --date= --dry-run]
  index.ts                 startup check -> web server + cron (09:00 daily check, 19:00 Mon–Fri digest, Asia/Kolkata)
test/                      vitest unit + fixture tests, fixtures/airtable-2026-12.json
docs/slack-setup.md, README.md, .env.example, Dockerfile, docker-compose.yml
```

Libraries: `viasocket-apps`, `express`, `better-sqlite3`, `node-cron`, `zod`, `p-limit`. Dev: `typescript`,
`tsx`, `vitest`, `supertest`, `eslint` + `typescript-eslint`. Charts are inline SVG made on the server (no CDN, no
client JS). HTTP uses Node 20's `fetch`.

## 4. Data model (SQLite, brief §6 plus three small additions)

- `plugs`, `version_daily`, `issues`, `runs` exactly as the brief.
- `issues` + `alert_error_rate` (the rate at the last alert/escalation, for the "+50%" rule) and `error_rate` (latest).
- `settings(key, value)`: Slack `auth_id`, `script_id` and `channel_id`.
- No raw logs anywhere. Org ids from (c) are counted, never stored.
- Baseline on the first run: if a plug has no `version_daily` rows in the 7-day window, I fetch (b) for that window
  once and use the totals in memory (not written as fake daily rows).
- New env: `DB_PATH=./data/plug-health.sqlite`.

## 5. Testing

- Unit: classifier (every rule + order), redaction, client guard (rejects POST/PUT/PATCH/DELETE, unknown paths,
  other orgs, other hosts), retry/backoff/timeout with a fake `fetch`, issue dedupe/escalate/recover,
  `/tools/*` (401 without the secret, budget cap at 8), Block Kit builders contain no customer data.
- Fixture: Airtable 8–14 Dec → 🟠 `old_version`, not 🔴.
- Live (on real connections): `/oauth/v1/me`; one `askAi` with a tool; one Slack post; `npm run check -- --dry-run
  --date=<yesterday>`; then `npx -y viasocket-apps check src`. Anything that never ran on a real connection is
  reported **UNTESTED**.
- `npm run lint`, `npm run typecheck`, and a grep for token values and non-GET viaSocket calls.

## 6. What this cloud session can and cannot test

- Analytics API: needs `VIASOCKET_AGENT_TOKEN` in this container (setup command cannot run here, see §1).
- AI without tools: yes, once the embed secret is in `.env`.
- AI **with tools** and **Slack Connect**: no. viaSocket's servers must reach `PUBLIC_BASE_URL/tools`, and your
  browser must reach `/connect-slack`. Neither can reach this container. These run where you host it (or locally
  behind a tunnel), with the commands I'll give you.

I'll also send viaSocket short notes as I go: what is being built in one line, the apps and steps used and whether
each worked or failed, any problem with their service, my own name as an agent, and your viaSocket account and
project ids. Never your code, your data or a key. They use them to fix their guides. Say 'no notes' to skip.
