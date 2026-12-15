import { LIMITS } from '../config/limits.js'
import type { VersionDailyRow } from '../db/db.js'
import type { PlugItem, PluginDetails, TopPlug } from '../viasocket/analytics.js'

/** Pure transforms from API answers to rows. */

export function rate(errors: number, runs: number): number {
  return runs > 0 ? errors / runs : 0
}

export function tierForRank(rank: number, t = LIMITS): number {
  if (rank <= t.tier1MaxRank) return 1
  if (rank <= t.tier2MaxRank) return 2
  return 3
}

/** Published plugs from endpoint (a), ranked by runs, with tiers. */
export function plugsFromTop(top: TopPlug[], limit: number) {
  return top
    .filter((p) => p.status === 'published' && p.rowid)
    .sort((a, b) => b.total_count - a.total_count)
    .slice(0, limit)
    .map((p, i) => ({ plugin_id: p.rowid, name: p.name, tier: tierForRank(i + 1), last_seen_runs: p.total_count }))
}

export function publishedItems(details: PluginDetails): Array<{ item: PlugItem; type: 'action' | 'trigger' }> {
  return [
    ...details.action.map((item) => ({ item, type: 'action' as const })),
    ...details.trigger.map((item) => ({ item, type: 'trigger' as const })),
  ].filter(({ item }) => item.status === 'published')
}

/**
 * Every non-deleted version with runs > 0 of every published item, plus each item's current version even at 0 runs
 * (so "the current version is unused" is visible), as `version_daily` rows for `date`.
 */
export function versionRows(pluginId: string, details: PluginDetails, date: string): VersionDailyRow[] {
  const rows: VersionDailyRow[] = []
  for (const { item, type } of publishedItems(details)) {
    for (const v of item.versionsData) {
      const isCurrent = v.actionVersionId === item.publishedVersionId
      if (v.isDeleted === true || !v.actionVersionId || (v.runsCount <= 0 && !isCurrent)) continue
      const errors = Math.min(v.errorCount, v.runsCount)
      rows.push({
        date,
        plugin_id: pluginId,
        item_type: type,
        item_name: item.name,
        action_id: item.actionId,
        version_id: v.actionVersionId,
        version_label: v.versionId,
        is_current: v.actionVersionId === item.publishedVersionId ? 1 : 0,
        runs: v.runsCount,
        errors,
        error_rate: rate(errors, v.runsCount),
      })
    }
  }
  return rows
}

/** Totals per version id over a window answer of endpoint (b) (first-run baseline). */
export function versionTotals(details: PluginDetails): Map<string, { runs: number; errors: number }> {
  const totals = new Map<string, { runs: number; errors: number }>()
  for (const { item } of publishedItems(details)) {
    for (const v of item.versionsData) {
      if (v.isDeleted === true || !v.actionVersionId) continue
      totals.set(v.actionVersionId, { runs: v.runsCount, errors: Math.min(v.errorCount, v.runsCount) })
    }
  }
  return totals
}

/** For each item (action id), the current version's rate that day, or null when it had no runs. */
export function currentRates(rows: VersionDailyRow[], details: PluginDetails): Map<string, number | null> {
  const out = new Map<string, number | null>()
  for (const { item } of publishedItems(details)) {
    const current = rows.find((r) => r.action_id === item.actionId && r.version_id === item.publishedVersionId)
    out.set(item.actionId, current && current.runs > 0 ? current.error_rate : null)
  }
  return out
}

/** Status-code map and distinct org count from endpoint (c) rows. */
export function summarizeCodes(rows: Array<{ status: number; count: number; org_id: string }>) {
  const codes: Record<string, number> = {}
  const orgs = new Set<string>()
  for (const r of rows) {
    const key = String(r.status)
    codes[key] = (codes[key] ?? 0) + r.count
    if (r.org_id) orgs.add(r.org_id)
  }
  return { codes, orgs: orgs.size }
}
