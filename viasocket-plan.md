# Plug Health Agent: plan v2 (agentic)

Status: **v2 built** (2026-12-15; see the run report in the chat). Approved with four additions: `get_fleet_overview`, `get_plug_history` + kept
`version_daily`, dry run enforced in code, `list_memory_keys`. 12 tools in all. v1 (fixed pipeline + rule classifier) was approved, then replaced by this
design on request. Kept from v1: the read-only client, analytics parsers and redaction (committed). Dropped: the
uncommitted pipeline, classifier and issues code (never committed).

Skill: `viasocket-integrations` `2026-12-14.1` (SDK format), viasocket-apps **0.21.4**. Pages read for v2 in
addition to v1's: ai/webhook (sdk), ai and ai/tools (http, for field names).

## 1. What changes

| | v1 | v2 |
|---|---|---|
| Who decides | Fixed pipeline + rule classifier | One viaSocket AI agent run per day; code only wakes it and enforces guardrails |
| Trigger | 09:00 check, 19:00 digest | **09:00 IST cron** starts one run; `npm run agent` starts one by hand |
| Classification | `classify()` rules | The agent, guided by the goal prompt and its memory |
| State | `issues` table | `memory` table the agent reads and writes |
| Slack | Code builds Block Kit | The agent writes the text; code redacts and posts |
| Tests | Classifier unit tests | Guardrail and tool tests here + an **agent eval** on recorded fixtures |

## 2. Where the skill/docs and the request meet (decisions)

| # | Topic | Decision |
|---|---|---|
| 1 | Delivery | **`webhook`**. It answers `202` at once and POSTs the final answer to `PUBLIC_BASE_URL/agent/webhook/:runId` however long the tools take; sync could time out on an 80-call run. `ai.send` (0.21.4) does not support webhook, so this one call is plain HTTP to `POST https://flow-api.viasocket.com/embed/ai/message`, signed with `user.token()` from the package. The POST is sent once with no retry, so if it does not arrive within 30 min, code reads the answer from the thread history by `message_id` (as the docs say) and never re-sends. |
| 2 | Tool-loop length | The docs give **no** per-message limit on tool iterations. If an answer arrives with the summary not yet posted and budget left, code sends **one** follow-up on the same thread ("continue; N calls left; finish with the summary"), at most 2 follow-ups. Then the incomplete guard (§4) applies. Real limits are learned on the host. |
| 3 | Field names over HTTP | `extra_tools`, `required_params`, `tool_and_variable_path`, `thread_id`, `response_type`, `json_schema` (http docs). |
| 4 | Model | One tag: `gtwy:agent` ("tools, many steps"), overridable with `AGENT_MODEL`. Sent on every message, follow-ups included. |
| 5 | Summary vs alerts | `post_slack_message(text, kind)` where `kind` is `alert` or `summary`. Code allows **exactly one** `summary` per run (a second is refused). Alerts are top-level posts whose `ts` the agent keeps in memory. |
| 6 | Threads | `reply_in_thread(ts, text)` only accepts a `ts` this service posted (in `slack_posts`), so the agent cannot reply anywhere else. |
| 7 | Slack action | **`Send_Message` `v110`** replaces Block Kit, because the agent writes markdown text and the same action posts to the channel or replies in a thread. |
| 8 | Built-in browser | Not needed (web search and page reading work everywhere); the prompt says not to browse. |

## 3. Embed calls: who supplies each value

### 3a. viaSocket AI, one agent run (`POST /embed/ai/message`, signed for `PLUG_HEALTH_USER_ID`)

| input | who gives it | when |
|---|---|---|
| `message` | my code: "Run for <date> (yesterday = <date-1>). Tool budget: 80. Dry run: yes/no." | per run, and per follow-up |
| `thread_id` | my code: `run-<date>-<runId>` (memory carries across runs, not the thread) | per run |
| `prompt` | my code: your goal text verbatim + tool guide + memory key conventions + output rules | every message |
| `model` | my code: `gtwy:agent` (env `AGENT_MODEL`) | every message |
| `response_type`, `json_schema` | my code: final report `{ summary_posted, findings[{plugin_id, plugin_name, item_name, version_label, category, severity, alerted, evidence}], notes }`, with `category` one of `plug_bug, app_api_change, app_outage, old_version, customer_auth, rate_limit, customer_specific, other` | every message |
| `extra_tools` | my code: the 12 tools below (url, `POST`, headers `X-Tools-Secret` + `X-Agent-Run`) | every message |
| tool `fields` | **the AI**, per call | per tool call |
| `delivery`, `webhook` | my code: `"webhook"`, `{ url: PUBLIC_BASE_URL/agent/webhook/<runId>, headers: { x-webhook-secret } }` | every message |

Tools (all `POST /tools/<name>`, shared secret, run id required, counted, logged):

| tool | fields (AI fills) | does | limits |
|---|---|---|---|
| `get_fleet_overview` | `day` | endpoint (a) twice: `day` alone and the 7 days before it → per plug `plugin_id, name, runs/failed/error_rate` for both windows, sorted by failed runs. **The prompt says: start every run with this; spend the budget only on plugs that look abnormal.** | published, enabled plugs |
| `list_live_plugs` | `days?` | endpoint (a), published only, top `TOP_PLUGS_LIMIT`, plus tier / owner Slack id / enabled from `plugs` | disabled plugs left out |
| `get_plug_analytics` | `plugin_id, start, end` | endpoint (b), compacted: published items, versions with runs, current flag, error rate | dates ≤ 31 days |
| `get_plug_history` | `plugin_id, days` | reads `version_daily` (filled by single-day `get_plug_analytics` answers): per day and version runs/errors/rate | `days` ≤ 30 |
| `get_error_codes` | `version_id, type` | endpoint (c): `{status: count}` and org **count** (no org ids) | trigger type tries `sheduleTrigger` then `instantTrigger` |
| `get_failed_log_samples` | `version_id, status, type` | endpoint (d) page 1 → ≤ 3 **redacted** samples (error fields only) | raw logs never leave the function |
| `get_action_code` | `action_id, version` | endpoint (e): `perform` of that version and of the current one, secrets masked | ≤ 6 000 chars each |
| `read_memory` | `key?` or `query?` | exact key, or search by key/text | ≤ 20 notes |
| `write_memory` | `key, note` | upsert; note redacted, ≤ 2 000 chars | dry run: not saved |
| `list_memory_keys` | `prefix?` | keys + `updated_at` | ≤ 200 |
| `post_slack_message` | `text, kind` | redact → Send_Message to the picked channel → `{ ts }`. **Dry run (code-enforced): never calls Slack; stores the text in `slack_posts` with kind `dry_run` and returns a fake ts.** | one `summary` per run |
| `reply_in_thread` | `ts, text` | redact → Send_Message thread reply. Dry run: same capture as above. | only to this service's own `ts` |

Plus the built-in web search (always on).

### 3b. Slack: `Send_Message` `v110` on `slack`, through the enabled app

| input | who gives it | when |
|---|---|---|
| `destination.channel_id` | **you**, picked from your channels on `/connect-slack` (pre-selected `SLACK_CHANNEL`) | once, after Connect |
| `destination.messageto` | my code: `"channel"` (post) or `"thread"` (reply) | per post |
| `destination.thread_channel_id` | my code: the picked channel | replies |
| `destination.thread_ts` | **the AI** (`reply_in_thread.ts`), checked by code against `slack_posts` | replies |
| `markdown_content` | **the AI** (tool `text`), redacted by code | per post |
| `destination.reply_broadcast` | my code: `false` | replies |
| `bot_details` | my code: `{ bot_name: "Plug Health" }` | per post |
| `preview` | my code: `{ unfurl_links: false, unfurl_media: false }` | per post |
| `userId`, `tagged_users`, `buttons`, `schedule_type`, `post_at`, `delay_value` | left out on purpose | n/a |

Connect flow unchanged from v1: `/connect-slack` → `user.token()` + `serviceIdFor('slack')` → `connect()` with
action `row1jrbor` → `auth_id` checked in `listConnections()` → `findEnabled ?? enable` once → channel picker via
`listOptions('slack','Send_Message',{fieldKey:'destination.channel_id'})`.

## 4. Guardrails (code, not prompt)

- Every viaSocket analytics call goes through the read-only client (GET only, path allowlist, 3 at a time, retries, 20 s).
- **Max 80 tool calls per run.** After that every tool answers `{ error: "budget used: post the summary now" }`,
  except `post_slack_message(kind: summary)`, which stays allowed once so the run can finish.
- **Exactly one summary.** When the run ends (final webhook, or the 30-min fallback), no summary posted means code
  posts `⚠️ agent run incomplete (run <id>: <reason>)`.
- **All Slack text** goes through `redactText` (Slack mentions `<@U…>`, `<#C…>` and links are kept).
- **Tool trace:** every call goes to `tool_calls(run_id, seq, name, args_json (redacted), duration_ms, result_bytes, ok, error, at)`.
- Tool endpoints need `X-Tools-Secret` (constant-time compare) and a known, running `X-Agent-Run`; unknown or finished runs are refused.
- Webhook endpoint needs `x-webhook-secret` (`AI_WEBHOOK_SECRET`, new env) and answers 2xx immediately.
- One run at a time (a second start is refused while one is running).
- Every tool result is capped at 12 KB, so tool results cannot flood the model.

## 5. Data model (SQLite)

- `plugs(plugin_id PK, name, tier, owner_slack_id, enabled, last_seen_runs)`: refreshed by `list_live_plugs`; owner and enabled are yours (never overwritten).
- `memory(key PK, note, updated_at, run_id)`: the agent's notes. Suggested keys in the prompt:
  `plug:<id>:normal`, `issue:<plug>:<version>` (with Slack `ts`), `reported:<date>`.
- `agent_runs(id, date, started_at, finished_at, status[running|completed|completed_no_report|incomplete|failed], dry_run, thread_id, message_id, followups, tool_calls, summary_ts, red, orange, white, final_json, error)`.
- `tool_calls(...)` as in §4.
- `slack_posts(ts PK, run_id, kind[alert|summary|reply|guard|dry_run], intended_kind, thread_ts, text_redacted, at)`.
- `version_daily(date, plugin_id, item_type, item_name, action_id, version_id, version_label, is_current, runs, errors, error_rate)`: **kept.** Filled from `get_plug_analytics` single-day answers (counts only); read by `get_plug_history` and the `/plug/:id` chart.
- `settings`: Slack `auth_id`, `script_id` (credential, never shown), `channel_id`.
- Removed: `issues`, `runs` (replaced by `agent_runs`).

## 6. Code layout

```
src/config/        env (adds AI_WEBHOOK_SECRET, AGENT_MODEL, AGENT_MAX_TOOL_CALLS=80), limits
src/viasocket/     viasocketClient (kept), analytics (kept)
src/privacy/       redact (kept; + slack-safe variant)
src/db/            schema + repo for the tables above
src/agent/         prompt.ts (goal + tool guide), tools.ts (definitions sent to the AI),
                   runner.ts (start, webhook, follow-ups, fallback, incomplete guard), report schema
src/tools/         /tools/* router: auth, budget, trace, size caps; handlers per tool
src/embed/         viasocket.ts (package client), ai.ts (HTTP webhook send + history read), slack.ts
src/fixtures/      fixture mode: analytics tools answer from recorded JSON (for the eval)
src/web/           dashboard: /, /runs/:id (tool-call trace), /memory, /plug/:id, /connect-slack; basic auth
src/cli/           agent.ts (asks the running service to start a run), startupCheck.ts, eval.ts
src/index.ts       startup check → server + cron 09:00 Asia/Kolkata
```

## 7. Tests and the agent eval

Here (vitest, no network):
- read-only guard, redaction (kept, + Slack-safe variant)
- `/tools/*`: 401 without the secret, unknown run refused, budget refusal after 80 with summary still allowed once,
  one-summary rule, `reply_in_thread` only to own `ts`, Slack text redacted before the post, every call in `tool_calls`,
  result size cap, log samples never contain the raw log
- runner: incomplete guard posts `⚠️ agent run incomplete` when no summary; follow-up sent when the answer stops early;
  webhook secret checked; fallback reads history and never re-sends
- fixture mode serves the recorded Airtable data through the real tool handlers

**Agent eval** (`npm run eval -- --fixtures=airtable-2026-12`), which needs the real viaSocket AI, so it runs on the host:
starts a real agent run in fixture mode (analytics answered from the recorded Airtable 8–14 Dec data; Slack captured,
not posted; memory in a scratch copy) and checks the final report and Slack text:
- Airtable "Record Created Or Updated" V6/V8/V9/V10 reported as `old_version` and the 401s as `customer_auth`
- no finding for Airtable with category `plug_bug`, `app_api_change` or `app_outage`, and no `red` alert for it
- exactly one summary; no email/phone/token patterns in any Slack text
In this container the eval is **UNTESTED** (viaSocket cannot reach the tools here); its harness is unit-tested with a scripted fake agent.

## 8. Still true from v1

- This cloud container can't test: the AI with tools, Slack Connect, the webhook, or the eval. These run on the host, using the commands I'll give you.
- Secrets only in env; nothing printed. Docker + compose, README, `docs/slack-setup.md`, `.env.example`.
- Progress notes to viaSocket: on (you said yes).
