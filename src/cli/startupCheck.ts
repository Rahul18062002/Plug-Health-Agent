import { loadDotEnv, readEnv } from '../config/env.js'
import { createAnalyticsApi } from '../viasocket/analytics.js'
import { createViasocketClient } from '../viasocket/viasocketClient.js'
import { startupCheck } from '../service.js'

/** npm run startup-check: the brief's startup check on its own. Prints the org, never the token. */
async function main() {
  loadDotEnv()
  const env = readEnv()
  const client = createViasocketClient({
    baseUrl: env.VIASOCKET_API_BASE,
    orgId: env.VIASOCKET_ORG_ID,
    getToken: () => process.env.VIASOCKET_AGENT_TOKEN?.trim() || undefined,
  })
  const { orgName } = await startupCheck(createAnalyticsApi(client), env)
  console.log(`OK: the agent token belongs to org ${env.VIASOCKET_ORG_ID} (${orgName}).`)
}

main().catch((e) => {
  console.error(`FAILED: ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
})
