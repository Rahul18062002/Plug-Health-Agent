import type { ListOptionsParams, ViaSocket } from 'viasocket-apps'
import type { Repo } from '../db/db.js'

/**
 * Slack through viaSocket embed: the team's Slack account is connected once as the embed user
 * PLUG_HEALTH_USER_ID; every post runs Slack's `Send_Message` (v110, from https://viasocket.com/docs/slack/send-message.md)
 * on that user's enabled app.
 */

export const SLACK_APP = 'slack'
export const SLACK_ACTION = 'Send_Message'
export const SLACK_ACTION_VERSION = 'v110'
/** Send_Message's action_id, for the Connect popup's consent screen (from its docs page). */
export const SLACK_ACTION_ID = 'row1jrbor'

const KEYS = {
  authId: 'slack_auth_id',
  scriptId: 'slack_script_id',
  channelId: 'slack_channel_id',
  channelLabel: 'slack_channel_label',
} as const

export interface SlackStatus {
  connected: boolean
  expired: boolean
  enabled: boolean
  channelId: string | null
  channelLabel: string | null
}

export interface SlackPoster {
  post(text: string): Promise<{ ts: string }>
  reply(threadTs: string, text: string): Promise<{ ts: string }>
}

const BOT = { bot_name: 'Plug Health' }
const PREVIEW = { unfurl_links: false, unfurl_media: false }

/** The ts of a Send_Message answer: one object for a single target, an array for several. */
export function tsOf(result: unknown): string | null {
  const first = Array.isArray(result) ? result[0] : result
  const r = first as { ts?: unknown; message?: { ts?: unknown }; data?: { ts?: unknown } } | undefined
  const ts = r?.ts ?? r?.message?.ts ?? r?.data?.ts
  return typeof ts === 'string' && ts ? ts : null
}

function connectionId(c: Record<string, unknown>): string {
  // The package's types name it `identifier`; the docs page names it `id`. Accept either.
  return String(c.identifier ?? c.id ?? '')
}

export function createSlack(vs: ViaSocket, repo: Repo, userId: string) {
  const user = vs.user(userId)

  async function runSend(inputData: Record<string, unknown>): Promise<{ ts: string }> {
    const scriptId = repo.getSetting(KEYS.scriptId)
    if (!scriptId) throw new Error('Slack is not connected: open /connect-slack')
    const result = await vs.runAction(scriptId, SLACK_ACTION, inputData, { version: SLACK_ACTION_VERSION })
    const ts = tsOf(result)
    if (!ts) throw new Error('Slack answered without a message ts')
    return { ts }
  }

  function channel(): string {
    const id = repo.getSetting(KEYS.channelId)
    if (!id) throw new Error('No Slack channel picked: open /connect-slack')
    return id
  }

  return {
    async status(): Promise<SlackStatus> {
      const authId = repo.getSetting(KEYS.authId)
      let expired = false
      let connected = false
      if (authId) {
        const connections = (await user.listConnections()) as unknown as Array<Record<string, unknown>>
        const mine = connections.find((c) => connectionId(c) === authId)
        connected = Boolean(mine)
        expired = mine?.isExpired === true
      }
      return {
        connected,
        expired,
        enabled: Boolean(repo.getSetting(KEYS.scriptId)),
        channelId: repo.getSetting(KEYS.channelId) ?? null,
        channelLabel: repo.getSetting(KEYS.channelLabel) ?? null,
      }
    },

    /**
     * For the Connect button: the embed token (served to the admin page only) and Slack's service_id. `authId` is
     * set only when the saved connection expired, so the popup reconnects it in place.
     */
    async connectParams(): Promise<{ token: string; serviceId: string; authId: string | null }> {
      const authId = repo.getSetting(KEYS.authId)
      let expired = false
      if (authId) {
        const connections = (await user.listConnections()) as unknown as Array<Record<string, unknown>>
        expired = connections.find((c) => connectionId(c) === authId)?.isExpired === true
      }
      return { token: await user.token(), serviceId: await user.serviceIdFor(SLACK_APP), authId: expired ? authId! : null }
    },

    /** After Connect: check the auth_id belongs to this user and is Slack, then enable the app once. */
    async saveConnection(authId: string): Promise<void> {
      const serviceId = await user.serviceIdFor(SLACK_APP)
      const connections = (await user.listConnections()) as unknown as Array<Record<string, unknown>>
      const mine = connections.find((c) => connectionId(c) === authId && String(c.service_id) === serviceId)
      if (!mine) throw new Error('That connection is not a Slack connection of the Plug Health user')
      repo.setSetting(KEYS.authId, authId)
      const existing = await user.findEnabled(SLACK_APP)
      if (existing) {
        repo.setSetting(KEYS.scriptId, existing)
        await user.enableFlow(existing).catch(() => undefined) // resume if it was paused
      } else {
        const { scriptId } = await user.enable(SLACK_APP, authId)
        repo.setSetting(KEYS.scriptId, scriptId)
      }
    },

    /** The channels the connected account can post to, for the picker. */
    async channelOptions(search?: string): Promise<Array<{ label: string; value: string }>> {
      const authId = repo.getSetting(KEYS.authId)
      if (!authId) throw new Error('Slack is not connected')
      const out: Array<{ label: string; value: string }> = []
      let paginate: unknown = undefined
      for (let page = 0; page < 10; page++) {
        const res = await user.listOptions(SLACK_APP, SLACK_ACTION, {
          fieldKey: 'destination.channel_id',
          authId,
          existingFields: { destination: { messageto: 'channel' } },
          version: SLACK_ACTION_VERSION,
          ...(search ? { search } : {}),
          ...(paginate !== undefined && paginate !== null ? { paginate } : {}),
        } as ListOptionsParams)
        out.push(...res.options)
        if (!res.hasMore || res.paginate === null || res.paginate === undefined) break
        paginate = res.paginate
      }
      return out
    },

    setChannel(id: string, label: string): void {
      repo.setSetting(KEYS.channelId, id)
      repo.setSetting(KEYS.channelLabel, label)
    },

    poster: {
      post(text: string) {
        return runSend({
          destination: { messageto: 'channel', channel_id: [channel()] },
          markdown_content: text,
          bot_details: BOT,
          preview: PREVIEW,
        })
      },
      reply(threadTs: string, text: string) {
        return runSend({
          destination: {
            messageto: 'thread',
            thread_channel_id: channel(),
            thread_ts: threadTs,
            reply_broadcast: false,
          },
          markdown_content: text,
          bot_details: BOT,
          preview: PREVIEW,
        })
      },
    } satisfies SlackPoster,
  }
}

export type Slack = ReturnType<typeof createSlack>
