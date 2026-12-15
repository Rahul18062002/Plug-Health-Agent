import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { AnalyticsSource } from '../tools/handlers.js'
import {
  parseActionVersions,
  parseErrorCodes,
  parsePluginDetails,
  parseTopPlugs,
  type CodesType,
} from '../viasocket/analytics.js'

/**
 * Fixture mode, for agent evals: the analytics tools answer from a recorded JSON file instead of the API, through
 * the same parsers. Lookups try the exact key, then "*". A missing entry answers like the API does when there is
 * nothing (empty), so the agent sees a realistic world.
 */

export interface FixtureExpectation {
  plugin_id: string
  item: string
  old_versions: string[]
  allowed_categories: string[]
  forbidden_categories: string[]
}

export interface FixtureFile {
  _note?: string
  day: string
  expect?: FixtureExpectation
  topPlugs: Record<string, unknown>
  pluginDetails: Record<string, Record<string, unknown>>
  errorCodes: Record<string, Record<string, unknown>>
  logs: Record<string, Record<string, unknown>>
  actionVersions: Record<string, unknown>
}

export const FIXTURE_NAME = /^[a-z0-9][a-z0-9-]{0,60}$/

export function fixturePath(name: string, dir = 'fixtures'): string {
  if (!FIXTURE_NAME.test(name)) throw new Error('Invalid fixture name')
  return resolve(dir, `${name}.json`)
}

export function loadFixture(name: string, dir = 'fixtures'): FixtureFile {
  return JSON.parse(readFileSync(fixturePath(name, dir), 'utf8')) as FixtureFile
}

function pick<T>(map: Record<string, T> | undefined, key: string): T | undefined {
  if (!map) return undefined
  return map[key] ?? map['*']
}

const EMPTY = { data: { data: [] } }

export function createFixtureApi(fixture: FixtureFile): AnalyticsSource {
  return {
    async topPlugs(start, end) {
      return parseTopPlugs(pick(fixture.topPlugs, `${start}..${end}`) ?? EMPTY)
    },
    async pluginDetails(pluginId, start, end) {
      const answer = pick(pick(fixture.pluginDetails, pluginId), `${start}..${end}`)
      return parsePluginDetails(answer ?? { data: { data: { action: [], trigger: [] } } })
    },
    async errorCodes(versionId, type: CodesType) {
      return parseErrorCodes(pick(pick(fixture.errorCodes, versionId), type) ?? EMPTY)
    },
    async failedLogsRaw(versionId, status) {
      const answer = pick(pick(fixture.logs, versionId), String(status)) as { data?: { data?: unknown } } | undefined
      const rows = answer?.data?.data
      return Array.isArray(rows) ? rows : []
    },
    async actionVersions(actionId) {
      return parseActionVersions(pick(fixture.actionVersions, actionId) ?? EMPTY)
    },
  }
}
