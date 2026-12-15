import { loadDotEnv, readEnv } from '../config/env.js'
import { createRepo, openDb } from '../db/db.js'
import { evaluateRun } from '../agent/eval.js'
import { isRunReport } from '../agent/toolDefs.js'
import { loadFixture } from '../fixtures/fixtureApi.js'
import { admin, argValue, waitForRun } from './common.js'

/**
 * npm run eval [-- --fixture=airtable-2026-12]
 * Runs the REAL agent (viaSocket AI) against a recorded fixture: analytics come from fixtures/<name>.json, Slack is
 * captured (dry run), memory is not saved. Then checks the outcome. Needs the service running and reachable by
 * viaSocket at PUBLIC_BASE_URL.
 */
async function main() {
  loadDotEnv()
  const env = readEnv()
  const name = argValue('fixture') ?? 'airtable-2026-12'
  const fixture = loadFixture(name)
  if (!fixture.expect) throw new Error(`Fixture ${name} has no "expect" block`)

  const { run } = await admin<{ run: { id: number } }>(env, 'POST', '/admin/agent-run', { date: fixture.day, fixture: name, dryRun: true })
  console.log(`Eval run ${run.id} on fixture ${name} (day ${fixture.day}). Waiting for the agent…`)
  await waitForRun(env, run.id)

  const repo = createRepo(openDb(env.DB_PATH))
  const row = repo.getRun(run.id)!
  const report = row.final_json ? JSON.parse(row.final_json) : null
  const decoys = Object.keys(fixture.pluginDetails).filter((id) => id !== fixture.expect!.plugin_id)
  const result = evaluateRun({
    report: isRunReport(report) ? report : null,
    slackPosts: repo.slackPosts(run.id),
    toolCalls: repo.toolCalls(run.id),
    expect: fixture.expect,
    decoyPluginIds: decoys,
  })
  console.log(`\nRun ${run.id}: ${row.status}, ${row.tool_calls} tool calls`)
  for (const c of result.checks) console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}  (${c.detail})`)
  console.log(`\n${result.pass ? 'EVAL PASSED' : 'EVAL FAILED'}  · trace: http://localhost:${env.DASHBOARD_PORT}/runs/${run.id}`)
  process.exit(result.pass ? 0 : 1)
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e))
  process.exit(1)
})
