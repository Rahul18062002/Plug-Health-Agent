import { loadDotEnv, readEnv } from '../config/env.js'
import { isDate, yesterdayIST } from '../lib/dates.js'
import { admin, argValue, hasFlag, waitForRun } from './common.js'

/**
 * npm run agent [-- --date=YYYY-MM-DD] [--dry-run] [--fixture=<name>] [--wait]
 * Asks the running service to start one agent run (the same as the 09:00 wake-up).
 */
async function main() {
  loadDotEnv()
  const env = readEnv()
  const date = argValue('date') ?? yesterdayIST()
  if (!isDate(date)) throw new Error('--date must be YYYY-MM-DD')
  const fixture = argValue('fixture') ?? null
  const { run } = await admin<{ run: { id: number; date: string; dry_run: boolean } }>(env, 'POST', '/admin/agent-run', {
    date,
    dryRun: hasFlag('dry-run'),
    fixture,
  })
  console.log(`Started agent run ${run.id} for ${run.date}${run.dry_run ? ' (dry run: nothing goes to Slack)' : ''}.`)
  console.log(`Trace: http://localhost:${env.DASHBOARD_PORT}/runs/${run.id}`)
  if (!hasFlag('wait')) return
  const final = await waitForRun(env, run.id)
  console.log(`Run ${run.id}: ${final.run.status}${final.run.error ? ` (${final.run.error})` : ''}, ${final.tool_calls} tool calls.`)
  for (const p of final.slack_posts) console.log(`\n[${p.kind === 'dry_run' ? `dry run ${p.intended_kind}` : p.kind}]\n${p.text_redacted}`)
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e))
  process.exit(1)
})
