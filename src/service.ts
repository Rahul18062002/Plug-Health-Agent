import type { Env } from './config/env.js'
import { createRepo, openDb, type AgentRunRow, type Repo } from './db/db.js'
import { createAiClient } from './embed/ai.js'
import { createSlack, type Slack } from './embed/slack.js'
import { createEmbedClient } from './embed/viasocket.js'
import { createFixtureApi, loadFixture } from './fixtures/fixtureApi.js'
import { createRunner, type Runner } from './agent/runner.js'
import { log } from './log.js'
import type { AnalyticsSource } from './tools/handlers.js'
import type { ToolsDeps } from './tools/router.js'
import { createAnalyticsApi, type AnalyticsApi } from './viasocket/analytics.js'
import { createViasocketClient } from './viasocket/viasocketClient.js'

/** Builds every part of the service from the environment. Nothing here talks to the network yet. */
export function buildService(env: Env) {
  const repo: Repo = createRepo(openDb(env.DB_PATH))
  const client = createViasocketClient({
    baseUrl: env.VIASOCKET_API_BASE,
    orgId: env.VIASOCKET_ORG_ID,
    getToken: () => process.env.VIASOCKET_AGENT_TOKEN?.trim() || undefined,
  })
  const analytics: AnalyticsApi = createAnalyticsApi(client)
  const vs = createEmbedClient(env)
  const slack: Slack | null = vs ? createSlack(vs, repo, env.PLUG_HEALTH_USER_ID) : null
  const ai = vs ? createAiClient(vs, env.PLUG_HEALTH_USER_ID) : null

  const fixtureCache = new Map<string, AnalyticsSource>()
  const analyticsFor = (run: AgentRunRow): AnalyticsSource => {
    if (!run.fixture) return analytics
    if (!fixtureCache.has(run.fixture)) fixtureCache.set(run.fixture, createFixtureApi(loadFixture(run.fixture)))
    return fixtureCache.get(run.fixture)!
  }

  const tools: ToolsDeps = {
    repo,
    analyticsFor,
    slack: () => slack?.poster ?? null,
    sharedSecret: env.TOOLS_SHARED_SECRET,
    maxToolCalls: env.AGENT_MAX_TOOL_CALLS,
    topPlugsLimit: env.TOP_PLUGS_LIMIT,
  }

  const runner: Runner | null = ai
    ? createRunner({
        repo,
        ai,
        slack: () => slack?.poster ?? null,
        publicBaseUrl: env.PUBLIC_BASE_URL,
        toolsSecret: env.TOOLS_SHARED_SECRET,
        webhookSecret: env.AI_WEBHOOK_SECRET,
        model: env.AGENT_MODEL,
        maxToolCalls: env.AGENT_MAX_TOOL_CALLS,
        logger: { info: (m) => log.info(m), warn: (m, e) => log.warn(m, e) },
      })
    : null

  return { env, repo, client, analytics, vs, slack, ai, tools, runner }
}

export type Service = ReturnType<typeof buildService>

/**
 * Startup check (brief §4): GET /oauth/v1/me with the agent token must answer this org. Throws with a reason
 * (never the token) otherwise.
 */
export async function startupCheck(analytics: Pick<AnalyticsApi, 'me'>, env: Env): Promise<{ orgName: string }> {
  if (!process.env.VIASOCKET_AGENT_TOKEN?.trim()) throw new Error('VIASOCKET_AGENT_TOKEN is not set')
  let me
  try {
    me = await analytics.me()
  } catch (e) {
    throw new Error(`GET /oauth/v1/me failed: ${e instanceof Error ? e.message : String(e)}`, { cause: e })
  }
  if (me.orgId !== env.VIASOCKET_ORG_ID) {
    throw new Error(`The agent token belongs to org ${me.orgId || 'unknown'}, not VIASOCKET_ORG_ID ${env.VIASOCKET_ORG_ID}`)
  }
  return { orgName: me.orgName }
}
