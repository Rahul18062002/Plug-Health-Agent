import type { Repo } from '../db/db.js'
import { loadFixture } from '../fixtures/fixtureApi.js'
import { evaluateRun } from './eval.js'
import { isRunReport } from './toolDefs.js'

/**
 * Checks a finished fixture run stored in the database against its fixture's expectations. Shared by
 * `npm run eval` and the admin endpoint (Embarko has no shell). Returns null while the run is still running.
 */
export function evaluateStoredRun(repo: Repo, runId: number) {
  const row = repo.getRun(runId)
  if (!row) throw new EvalRunError('Unknown run', 404)
  if (!row.fixture) throw new EvalRunError('This run did not use a fixture, so there is nothing to check it against', 400)
  if (row.status === 'running') return null
  const fixture = loadFixture(row.fixture)
  if (!fixture.expect) throw new EvalRunError(`Fixture ${row.fixture} has no "expect" block`, 400)
  const report = row.final_json ? JSON.parse(row.final_json) : null
  const decoys = Object.keys(fixture.pluginDetails).filter((id) => id !== fixture.expect!.plugin_id)
  const result = evaluateRun({
    report: isRunReport(report) ? report : null,
    slackPosts: repo.slackPosts(runId),
    toolCalls: repo.toolCalls(runId),
    expect: fixture.expect,
    decoyPluginIds: decoys,
  })
  return { run: { id: row.id, status: row.status, tool_calls: row.tool_calls, error: row.error, fixture: row.fixture }, ...result }
}

export class EvalRunError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}
