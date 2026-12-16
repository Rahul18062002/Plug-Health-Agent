import type { ExtraTool } from '../embed/ai.js'
import type { ToolName } from '../tools/handlers.js'
import { RUN_HEADER, TOOLS_SECRET_HEADER } from '../tools/router.js'

type Field = { type: string; description: string; enum?: string[] }
type Def = { description: string; fields: Record<string, Field>; required: string[] }

const DATE = (what: string): Field => ({ type: 'string', description: `${what}, YYYY-MM-DD` })
const TYPE: Field = {
  type: 'string',
  description: 'action, or trigger (tries scheduled then instant), or the exact sheduleTrigger / instantTrigger',
  enum: ['action', 'trigger', 'sheduleTrigger', 'instantTrigger'],
}

/** What the model sees for each tool. Names match the /tools/:name handlers. */
export const TOOL_DEFS: Record<ToolName, Def> = {
  get_fleet_overview: {
    description:
      "Start every run with this. Per live plug: runs, failed and error % for the window and for the window before it (a single day is compared with the 7 days before it), sorted by failed runs. Give `day` for one day, or `start` and `end` (≤ 31 days). Read-only.",
    fields: {
      day: DATE('One day to check (for a one-day run)'),
      start: DATE('First day of the window (weekly and monthly runs)'),
      end: DATE('Last day of the window'),
      limit: { type: 'number', description: 'Rows to return, default 60, max 200' },
    },
    required: [],
  },
  list_live_plugs: {
    description: 'Live plugs by runs over the last N days, with tier and the owner Slack id. Read-only.',
    fields: { days: { type: 'number', description: '1–31, default 7' }, limit: { type: 'number', description: 'default 50, max 200' } },
    required: [],
  },
  get_plug_analytics: {
    description:
      "One plug's published actions/triggers with per-version runs, errors and which version is current, for a date range (≤ 31 days). Call with start = end for one day: that day is also stored for get_plug_history. Read-only.",
    fields: { plugin_id: { type: 'string', description: 'Plug id from the fleet overview' }, start: DATE('First day'), end: DATE('Last day') },
    required: ['plugin_id', 'start', 'end'],
  },
  get_plug_history: {
    description: "Stored daily per-version runs/errors of one plug (days you fetched with get_plug_analytics start = end). Read-only.",
    fields: { plugin_id: { type: 'string', description: 'Plug id' }, days: { type: 'number', description: '1–30, default 14' } },
    required: ['plugin_id'],
  },
  get_error_codes: {
    description:
      'Failures of one version by HTTP status: failed runs, number of customer orgs, and the share of the biggest org (1 = one org only). Read-only.',
    fields: { version_id: { type: 'string', description: 'The version id (row…) from get_plug_analytics' }, type: TYPE },
    required: ['version_id', 'type'],
  },
  get_failed_log_samples: {
    description: 'Up to 3 redacted failed-run samples (error message, status, error body) of one version and status. Read-only.',
    fields: { version_id: { type: 'string', description: 'The version id' }, status: { type: 'number', description: 'HTTP status, e.g. 401' }, type: TYPE },
    required: ['version_id', 'status', 'type'],
  },
  get_action_code: {
    description: "The code of one version of an action/trigger and of its current version, to compare. Read-only.",
    fields: { action_id: { type: 'string', description: 'action_id from get_plug_analytics' }, version: { type: 'string', description: 'Version label, e.g. V10' } },
    required: ['action_id', 'version'],
  },
  read_memory: {
    description: 'Read your notes: one by exact key, or search keys and text with query.',
    fields: { key: { type: 'string', description: 'Exact key' }, query: { type: 'string', description: 'Search text' } },
    required: [],
  },
  write_memory: {
    description: 'Save or replace a note under a key (letters, digits, : . _ / -). Writes your memory for next runs.',
    fields: { key: { type: 'string', description: 'e.g. plug:rowk7lb9w:normal' }, note: { type: 'string', description: 'Short note, ≤ 2000 chars, no customer data' } },
    required: ['key', 'note'],
  },
  list_memory_keys: {
    description: 'List your memory keys (and when each was updated), optionally by prefix. Max 200.',
    fields: { prefix: { type: 'string', description: 'e.g. issue:' } },
    required: [],
  },
  post_slack_message: {
    description:
      'WRITES to the team Slack channel. kind "alert" only when action is needed now; kind "summary" exactly once per run, at the end. Returns the message ts. Text is redacted.',
    fields: {
      text: { type: 'string', description: 'Slack markdown. No customer data.' },
      kind: { type: 'string', description: 'alert or summary', enum: ['alert', 'summary'] },
    },
    required: ['text', 'kind'],
  },
  reply_in_thread: {
    description: 'WRITES a reply in the thread of an alert this service posted (its ts from memory): got worse, or recovered.',
    fields: { ts: { type: 'string', description: 'The alert ts' }, text: { type: 'string', description: 'Slack markdown. No customer data.' } },
    required: ['ts', 'text'],
  },
}

export function buildExtraTools(o: { publicBaseUrl: string; toolsSecret: string; runId: number }): ExtraTool[] {
  const base = o.publicBaseUrl.replace(/\/+$/, '')
  return (Object.entries(TOOL_DEFS) as Array<[ToolName, Def]>).map(([name, d]) => ({
    name,
    description: d.description,
    url: `${base}/tools/${name}`,
    method: 'POST',
    headers: { [TOOLS_SECRET_HEADER]: o.toolsSecret, [RUN_HEADER]: String(o.runId) },
    fields: d.fields,
    required_params: d.required,
    tool_and_variable_path: {},
  }))
}

export const CATEGORIES = [
  'plug_bug',
  'app_api_change',
  'app_outage',
  'old_version',
  'customer_auth',
  'customer_specific',
  'rate_limit',
  'other',
] as const

/** The agent's final report (json_schema). No numeric limits: Anthropic models refuse them. */
export const REPORT_SCHEMA = {
  name: 'plug_health_run_report',
  strict: true,
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['summary_posted', 'checked_plugs', 'findings', 'notes'],
    properties: {
      summary_posted: { type: 'boolean', description: 'Whether you posted the run summary' },
      checked_plugs: { type: 'array', items: { type: 'string' }, description: 'plugin_ids you investigated beyond the overview' },
      findings: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['plugin_id', 'plugin_name', 'item_name', 'version_label', 'category', 'severity', 'alerted', 'evidence'],
          properties: {
            plugin_id: { type: 'string' },
            plugin_name: { type: 'string' },
            item_name: { type: 'string' },
            version_label: { type: 'string', description: 'e.g. V10, or "all" when it is not about one version' },
            category: { type: 'string', enum: [...CATEGORIES] },
            severity: { type: 'string', enum: ['red', 'orange', 'white'], description: 'red act now, orange watch, white customer-side' },
            alerted: { type: 'boolean' },
            evidence: { type: 'string', description: 'Numbers, status codes and URLs you relied on. No customer data.' },
          },
        },
      },
      notes: { type: 'string', description: 'Anything the team should know about this run' },
    },
  },
} as const

export interface RunReport {
  summary_posted: boolean
  checked_plugs: string[]
  findings: Array<{
    plugin_id: string
    plugin_name: string
    item_name: string
    version_label: string
    category: (typeof CATEGORIES)[number]
    severity: 'red' | 'orange' | 'white'
    alerted: boolean
    evidence: string
  }>
  notes: string
}

export function isRunReport(value: unknown): value is RunReport {
  const v = value as RunReport
  return Boolean(v) && typeof v === 'object' && Array.isArray(v.findings) && typeof v.summary_posted === 'boolean'
}
