import cron from 'node-cron'
import { loadDotEnv, readEnv } from './config/env.js'
import { TIME_ZONE, yesterdayIST } from './lib/dates.js'
import { log } from './log.js'
import { buildService, startupCheck } from './service.js'
import { createApp } from './web/app.js'

/** The service: startup check, then the web server (dashboard, /tools, webhook) and the 09:00 IST wake-up. */
async function main() {
  loadDotEnv()
  const env = readEnv()
  const svc = buildService(env)

  try {
    const { orgName } = await startupCheck(svc.analytics, env)
    log.info(`Startup check passed: agent token belongs to org ${env.VIASOCKET_ORG_ID} (${orgName})`)
  } catch (e) {
    log.error(`Refusing to start: ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }

  if (!svc.runner) log.warn('viaSocket AI is not configured (VIASOCKET_EMBED_SECRET): the agent cannot run')
  if (!env.PUBLIC_BASE_URL) log.warn('PUBLIC_BASE_URL is not set: viaSocket AI cannot reach /tools or the webhook')

  const app = createApp({ env, repo: svc.repo, runner: svc.runner, slack: svc.slack, tools: svc.tools })
  app.listen(env.DASHBOARD_PORT, () => log.info(`Listening on :${env.DASHBOARD_PORT}`))

  svc.runner?.resumeRunning()

  // The only schedule: wake the agent once a day. Everything else is the agent's decision.
  cron.schedule(
    '0 9 * * *',
    () => {
      if (!svc.runner) return log.warn('Skipping the 09:00 run: the agent is not configured')
      svc.runner
        .start({ date: yesterdayIST(), dryRun: false })
        .catch((e) => log.error('The 09:00 agent run did not start', e))
    },
    { timezone: TIME_ZONE },
  )
  log.info('Agent wake-up scheduled daily at 09:00 Asia/Kolkata')
}

main().catch((e) => {
  log.error('Fatal', e)
  process.exit(1)
})
