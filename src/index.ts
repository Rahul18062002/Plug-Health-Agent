import cron from 'node-cron'
import { loadDotEnv, readEnv } from './config/env.js'
import { initSchedule, scheduleTick } from './agent/scheduler.js'
import { TIME_ZONE } from './lib/dates.js'
import { log } from './log.js'
import { buildService, startupCheck } from './service.js'
import { createApp } from './web/app.js'

/**
 * The service: startup check, then the web server (dashboard, /tools, webhook, /tasks) and the daily wake-up.
 *
 * Startup check (brief §4): with an agent token, GET /oauth/v1/me must answer VIASOCKET_ORG_ID, or the service
 * refuses to start. With no token at all it starts in setup mode: the dashboard says what is missing and no agent
 * run can start, so a host can show the app before the token is added.
 */
async function main() {
  loadDotEnv()
  const env = readEnv()
  const svc = buildService(env)
  if (initSchedule(svc.repo, new Date())) log.info('No schedule was saved yet: saved the default (daily at 09:00 IST)')

  let setupNotice: string | null = null
  if (!process.env.VIASOCKET_AGENT_TOKEN?.trim()) {
    setupNotice = 'VIASOCKET_AGENT_TOKEN is not set, so the agent cannot read analytics and no run will start. Add it in the host\'s secret settings and restart.'
    log.warn(`Setup mode: ${setupNotice}`)
  } else {
    try {
      const { orgName } = await startupCheck(svc.analytics, env)
      log.info(`Startup check passed: agent token belongs to org ${env.VIASOCKET_ORG_ID} (${orgName})`)
    } catch (e) {
      log.error(`Refusing to start: ${e instanceof Error ? e.message : String(e)}`)
      process.exit(1)
    }
  }

  const runner = setupNotice ? null : svc.runner
  if (!svc.runner) log.warn('viaSocket AI is not configured (VIASOCKET_EMBED_SECRET): the agent cannot run')
  if (!env.PUBLIC_BASE_URL) log.warn('PUBLIC_BASE_URL is not set: viaSocket AI cannot reach /tools or the webhook')

  const app = createApp({ env, repo: svc.repo, runner, slack: svc.slack, tools: svc.tools, setupNotice, analytics: svc.analytics })
  app.listen(env.LISTEN_PORT, '0.0.0.0', () => log.info(`Listening on 0.0.0.0:${env.LISTEN_PORT}`))

  runner?.resumeRunning()

  // The wake-up: every 15 minutes the tick checks the schedule saved on the dashboard and starts a run only when one
  // is due. On a host with schedules (Embarko sets CRON_SECRET), the host calls GET /tasks/tick instead
  // (embarko.json), and no in-process timer runs.
  if (env.CRON_SECRET) {
    log.info('Wake-up comes from the host scheduler (GET /tasks/tick every 15 minutes)')
  } else {
    cron.schedule(
      '*/15 * * * *',
      () => {
        scheduleTick({ repo: svc.repo, runner }).then(
          (out) => out.started && log.info(`Scheduled run ${out.runId} started (${out.window?.period})`),
          (e) => log.error('The scheduled agent run did not start', e),
        )
      },
      { timezone: TIME_ZONE },
    )
    log.info('Schedule check every 15 minutes (the schedule itself is set on the dashboard)')
  }
}

main().catch((e) => {
  log.error('Fatal', e)
  process.exit(1)
})
