import { ViaSocket } from 'viasocket-apps'
import type { Env } from '../config/env.js'

/**
 * The viaSocket embed client (AI and Slack). Signed with the embed keys only; never with the agent token.
 * Returns null when the embed secret is not configured, so the rest of the service can still start.
 */
export function createEmbedClient(env: Env, fetchImpl?: typeof fetch): ViaSocket | null {
  if (!env.VIASOCKET_EMBED_SECRET) return null
  return new ViaSocket({
    orgId: env.VIASOCKET_ORG_ID,
    projectId: env.VIASOCKET_PROJECT_ID,
    secret: env.VIASOCKET_EMBED_SECRET,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  })
}
