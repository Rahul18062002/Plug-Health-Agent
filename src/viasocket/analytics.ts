import { addDays } from '../lib/dates.js'
import type { ViasocketClient } from './viasocketClient.js'

/**
 * Typed wrappers for the read-only analytics endpoints (brief §5 a–e) and the startup check.
 * Shapes were checked against the live API on 2026-12-15 (logs excepted: see getFailedLogs).
 */

export type ItemType = 'action' | 'trigger'
/** The `type` query value of endpoints c and d. `sheduleTrigger` is the API's real spelling. */
export type CodesType = 'action' | 'sheduleTrigger' | 'instantTrigger'

export interface TopPlug {
  rowid: string
  name: string
  status: string
  total_count: number
  failed_count: number
}

export interface VersionData {
  versionId: string
  actionVersionId: string
  runsCount: number
  errorCount: number
  flowCount: number
  verificationstatus: string | null
  isDeleted: boolean | null
}

export interface PlugItem {
  name: string
  actionId: string
  status: string
  publishedVersionId: string | null
  publishedVersion: string | null
  totalRuns: number
  totalErrors: number
  versionsData: VersionData[]
}

export interface PluginDetails {
  action: PlugItem[]
  trigger: PlugItem[]
}

export interface ErrorCodeRow {
  id: string
  status: number
  count: number
  org_id: string
}

export interface ActionVersionRow {
  rowid: string
  versionid: string
  status: string | null
  verificationstatus: string | null
  perform: string | null
}

export interface Me {
  userId: string
  orgId: string
  orgName: string
}

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : 0
}
const str = (v: unknown): string => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v))
const strOrNull = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v))

/** Unwraps viaSocket's `{ success, message, data: { data } }` envelope. */
function inner(body: unknown): unknown {
  const outer = (body as { data?: unknown } | undefined)?.data
  // Some endpoints answer `{ data: { data: … } }`, others (topPluginsByRunCount) `{ data: [ … ] }`.
  if (outer && typeof outer === 'object' && !Array.isArray(outer) && 'data' in outer) return (outer as { data?: unknown }).data
  return outer
}

/** Key names and value types only (never values), to the given depth: safe to put in an error message. */
export function describeShape(v: unknown, depth = 3): string {
  if (Array.isArray(v)) return v.length === 0 ? 'array(0)' : `array(${v.length})<${depth > 0 ? describeShape(v[0], depth - 1) : '…'}>`
  if (v === null) return 'null'
  if (typeof v !== 'object') return typeof v
  if (depth <= 0) return 'object'
  return `{${Object.entries(v as Record<string, unknown>)
    .slice(0, 12)
    .map(([k, x]) => `${k}: ${describeShape(x, depth - 1)}`)
    .join(', ')}}`
}

/** The list of rows in an envelope: the documented `data.data` first, then any array of objects up to 4 levels down. */
function findRows(body: unknown, depth = 4): Record<string, unknown>[] | null {
  const documented = inner(body)
  if (Array.isArray(documented)) return documented as Record<string, unknown>[]
  const walk = (v: unknown, d: number): Record<string, unknown>[] | null => {
    if (Array.isArray(v)) return v.every((x) => x && typeof x === 'object') ? (v as Record<string, unknown>[]) : null
    if (!v || typeof v !== 'object' || d <= 0) return null
    for (const x of Object.values(v as Record<string, unknown>)) {
      const hit = walk(x, d - 1)
      if (hit) return hit
    }
    return null
  }
  return walk(body, depth)
}

export function parseTopPlugs(body: unknown): TopPlug[] {
  const rows = findRows(body)
  if (!rows) throw new Error(`topPluginsByRunCount: unexpected response shape ${describeShape(body)}`)
  return rows.map((r: Record<string, unknown>) => ({
    rowid: str(r.rowid),
    name: str(r.name),
    status: str(r.status),
    total_count: num(r.total_count),
    failed_count: num(r.failed_count),
  }))
}

function parseItem(r: Record<string, unknown>): PlugItem {
  const versions = Array.isArray(r.versionsData) ? (r.versionsData as Record<string, unknown>[]) : []
  return {
    name: str(r.name),
    actionId: str(r.actionId),
    status: str(r.status),
    publishedVersionId: strOrNull(r.publishedVersionId),
    publishedVersion: strOrNull(r.publishedVersion),
    totalRuns: num(r.totalRuns),
    totalErrors: num(r.totalErrors),
    versionsData: versions.map((v) => ({
      versionId: str(v.versionId),
      actionVersionId: str(v.actionVersionId),
      runsCount: num(v.runsCount),
      errorCount: num(v.errorCount),
      flowCount: num(v.flowCount),
      verificationstatus: strOrNull(v.verificationstatus),
      isDeleted: v.isDeleted === true ? true : v.isDeleted === false ? false : null,
    })),
  }
}

export function parsePluginDetails(body: unknown): PluginDetails {
  const data = inner(body) as { action?: unknown; trigger?: unknown } | undefined
  if (!data || typeof data !== 'object') throw new Error('analytics/plugins: unexpected response shape')
  const list = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]).map(parseItem) : [])
  return { action: list(data.action), trigger: list(data.trigger) }
}

export function parseErrorCodes(body: unknown): ErrorCodeRow[] {
  const rows = inner(body)
  if (!Array.isArray(rows)) return []
  return rows.map((r: Record<string, unknown>) => ({
    id: str(r.id),
    status: num(r.status),
    count: num(r.count),
    org_id: str(r.org_id),
  }))
}

export function parseActionVersions(body: unknown): ActionVersionRow[] {
  const rows = inner(body)
  if (!Array.isArray(rows)) return []
  return (rows as Record<string, unknown>[])
    .filter((r) => r.isdeleted !== true)
    .map((r) => ({
      rowid: str(r.rowid),
      versionid: str(r.versionid),
      status: strOrNull(r.status),
      verificationstatus: strOrNull(r.verificationstatus),
      perform:
        r.perform === null || r.perform === undefined
          ? null
          : typeof r.perform === 'string'
            ? r.perform
            : JSON.stringify(r.perform),
    }))
}

export function parseMe(body: unknown): Me {
  const data = (body as { data?: { user?: { id?: unknown }; org?: { id?: unknown; name?: unknown } } } | undefined)?.data
  return { userId: str(data?.user?.id), orgId: str(data?.org?.id), orgName: str(data?.org?.name) }
}

/**
 * The analytics API reads its window as (startTime, endTime]: the start date is EXCLUSIVE and the end date inclusive
 * (confirmed on the live API with GET /admin/probe: 12-13..12-14 is the day 12-14, and 12-14..12-14 is empty).
 * Callers of this module use inclusive dates (a day is start = end), so the start is moved back one day here.
 */
export const apiStart = (inclusiveStart: string): string => addDays(inclusiveStart, -1)

export function createAnalyticsApi(client: ViasocketClient) {
  const org = client.orgId
  const topPlugsRaw = async (startTime: string, endTime: string): Promise<TopPlug[]> => {
    const body = await client.get(`/developers/${org}/topPluginsByRunCount`, {
      startTime,
      endTime,
      'fields[]': ['name', 'status', 'rowid'],
    })
    return parseTopPlugs(body)
  }
  return {
    async me(): Promise<Me> {
      return parseMe(await client.get('/oauth/v1/me'))
    },

    /** (a) Live plugs by usage, sorted by runs (max 200). */
    async topPlugs(startTime: string, endTime: string): Promise<TopPlug[]> {
      return topPlugsRaw(apiStart(startTime), endTime)
    },

    /** The same call with the dates exactly as the API takes them (no end adjustment): for GET /admin/probe. */
    topPlugsRaw,

    /** (b) Per-plug actions and triggers with per-version runs and errors. */
    async pluginDetails(pluginId: string, startTime: string, endTime: string): Promise<PluginDetails> {
      const body = await client.get(`/developers/${org}/analytics/plugins`, {
        identifier: pluginId,
        filter: 'getPluginDetails',
        startTime: apiStart(startTime),
        endTime,
      })
      return parsePluginDetails(body)
    },

    /** (c) Failures of one version by status code, one row per status per customer org. */
    async errorCodes(versionId: string, type: CodesType): Promise<ErrorCodeRow[]> {
      const body = await client.get(`/developers/${org}/analytics/error-codes/action_version`, {
        identifier: versionId,
        filter: 'getActionVersions',
        type,
      })
      return parseErrorCodes(body)
    },

    /**
     * (d) Failed run logs, page 1. CONTAINS END-USER DATA: the caller must redact before any use, and must never
     * store or forward the raw result. The item shape is not documented, so this returns raw items.
     */
    async failedLogsRaw(versionId: string, status: number, type: CodesType): Promise<unknown[]> {
      const body = await client.get(`/developers/${org}/analytics/logs/action_version`, {
        identifier: versionId,
        filter: 'getActionVersions',
        status,
        page: 1,
        type,
      })
      const data = (body as { data?: unknown })?.data
      const rows = (data as { data?: unknown })?.data ?? data
      if (Array.isArray(rows)) return rows
      const nested = (rows as { logs?: unknown; rows?: unknown } | undefined)?.logs ?? (rows as { rows?: unknown })?.rows
      return Array.isArray(nested) ? nested : []
    },

    /** (e) The versions of one action, with their `perform` code. Deleted rows are dropped. */
    async actionVersions(actionId: string): Promise<ActionVersionRow[]> {
      const body = await client.get(`/developers/${org}/get/action_version`, {
        identifier: actionId,
        filter: 'getActionVersions',
        fields: 'rowid,versionid,status,verificationstatus,perform',
      })
      return parseActionVersions(body)
    },
  }
}

export type AnalyticsApi = ReturnType<typeof createAnalyticsApi>

/** Error codes for an item: actions use `action`; triggers try `sheduleTrigger`, then `instantTrigger`. */
export async function errorCodesFor(
  api: Pick<AnalyticsApi, 'errorCodes'>,
  versionId: string,
  itemType: ItemType,
): Promise<{ rows: ErrorCodeRow[]; type: CodesType }> {
  if (itemType === 'action') return { rows: await api.errorCodes(versionId, 'action'), type: 'action' }
  const scheduled = await api.errorCodes(versionId, 'sheduleTrigger')
  if (scheduled.length > 0) return { rows: scheduled, type: 'sheduleTrigger' }
  return { rows: await api.errorCodes(versionId, 'instantTrigger'), type: 'instantTrigger' }
}
