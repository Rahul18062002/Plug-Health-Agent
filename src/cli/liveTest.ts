import { loadDotEnv, readEnv } from '../config/env.js'
import { TOOL_DEFS } from '../agent/toolDefs.js'
import { yesterdayIST } from '../lib/dates.js'
import { buildService } from '../service.js'
import { RUN_HEADER, TOOLS_SECRET_HEADER } from '../tools/router.js'
import { hasFlag } from './common.js'

/**
 * npm run live-test [-- --ai-basic] [--ai-tool] [--slack]   (no flag: all three)
 * Real calls on real connections, each printed as PASS/FAIL:
 *  --ai-basic  one viaSocket AI call with a json_schema answer (no tools)
 *  --ai-tool   one viaSocket AI call that must call this service's get_fleet_overview tool (fixture data);
 *              needs the service running at PUBLIC_BASE_URL
 *  --slack     one real Slack post through the embed connection to the picked channel
 */
async function main() {
  loadDotEnv()
  const env = readEnv()
  const svc = buildService(env)
  const all = !hasFlag('ai-basic') && !hasFlag('ai-tool') && !hasFlag('slack')
  let failed = 0
  const report = (name: string, ok: boolean, detail: string) => {
    if (!ok) failed++
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}`)
  }
  if (!svc.vs) throw new Error('VIASOCKET_EMBED_SECRET is not set')
  const user = svc.vs.user(env.PLUG_HEALTH_USER_ID)

  if (all || hasFlag('ai-basic')) {
    try {
      const r = await user.ai.send({
        message: 'Plug "Acme" failed 648 of 648 runs on version V10; its current version V11 had no runs. Classify it.',
        prompt: 'You classify failing integration versions. Answer only in the JSON format asked for.',
        model: 'gtwy:classification:fast',
        responseType: 'json_schema',
        jsonSchema: {
          name: 'live_test',
          strict: true,
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['category'],
            properties: { category: { type: 'string', enum: ['old_version', 'plug_bug', 'app_outage', 'customer_auth'] } },
          },
        },
      } as Parameters<typeof user.ai.send>[0])
      const content = r.content as unknown as { category?: string }
      report('AI json_schema (no tools)', typeof content === 'object' && typeof content?.category === 'string', `category=${content?.category} thread=${r.threadId}`)
    } catch (e) {
      report('AI json_schema (no tools)', false, e instanceof Error ? e.message : String(e))
    }
  }

  if (all || hasFlag('ai-tool')) {
    const name = 'AI with one tool (get_fleet_overview, fixture data)'
    if (!env.PUBLIC_BASE_URL || !env.TOOLS_SHARED_SECRET) report(name, false, 'PUBLIC_BASE_URL and TOOLS_SHARED_SECRET must be set')
    else if (svc.repo.runningRun()) report(name, false, 'an agent run is in progress; try again when it ends')
    else {
      // A short-lived dry-run "run" on the fixture, so the tool endpoint accepts the call and logs it.
      const run = svc.repo.createRun({ date: '2026-12-14', startedAt: new Date().toISOString(), dryRun: true, fixture: 'airtable-2026-12' })
      try {
        const def = TOOL_DEFS.get_fleet_overview
        const r = await user.ai.send({
          threadId: `livetest-${run.id}`,
          message: 'Call get_fleet_overview for day 2026-12-14, then tell me which plug had the most failed runs that day.',
          prompt: 'Use the get_fleet_overview tool; answer from its data only, in the JSON format asked for.',
          model: env.AGENT_MODEL,
          responseType: 'json_schema',
          jsonSchema: {
            name: 'live_tool_test',
            strict: true,
            schema: { type: 'object', additionalProperties: false, required: ['plug_name'], properties: { plug_name: { type: 'string' } } },
          },
          tools: [
            {
              name: 'get_fleet_overview',
              description: def.description,
              url: `${env.PUBLIC_BASE_URL.replace(/\/+$/, '')}/tools/get_fleet_overview`,
              method: 'POST',
              headers: { [TOOLS_SECRET_HEADER]: env.TOOLS_SHARED_SECRET, [RUN_HEADER]: String(run.id) },
              fields: def.fields,
              requiredParams: def.required,
              toolAndVariablePath: {},
            },
          ],
        } as Parameters<typeof user.ai.send>[0])
        const calls = svc.repo.toolCalls(run.id)
        const content = r.content as unknown as { plug_name?: string }
        report(
          name,
          calls.some((c) => c.name === 'get_fleet_overview' && c.ok === 1) && /slack/i.test(content?.plug_name ?? ''),
          `tool calls logged: ${calls.length}; answer: ${content?.plug_name ?? '(none)'} (expected Slack)`,
        )
      } catch (e) {
        report(name, false, e instanceof Error ? e.message : String(e))
      } finally {
        svc.repo.updateRun(run.id, { status: 'completed', finished_at: new Date().toISOString(), error: 'live test' })
      }
    }
  }

  if (all || hasFlag('slack')) {
    try {
      if (!svc.slack) throw new Error('Slack is not configured')
      const text = `🧪 Plug Health live test (${yesterdayIST()}): Slack posting through viaSocket works.`
      const { ts } = await svc.slack.poster.post(text)
      svc.repo.saveSlackPost({ ts, run_id: null, kind: 'guard', intended_kind: 'test', thread_ts: null, text_redacted: text, at: new Date().toISOString() })
      report('Slack post through embed', true, `ts=${ts}`)
    } catch (e) {
      report('Slack post through embed', false, e instanceof Error ? e.message : String(e))
    }
  }

  process.exit(failed ? 1 : 0)
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e))
  process.exit(1)
})
