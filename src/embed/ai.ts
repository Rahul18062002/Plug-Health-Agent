import type { ViaSocket } from 'viasocket-apps'

/**
 * viaSocket AI for the agent run.
 *
 * The run uses `delivery: "webhook"` (a long multi-tool run must not time out). viasocket-apps 0.21.4's
 * `ai.send` does not accept `webhook`, so that one call is plain HTTP as https://viasocket.com/docs/ai/webhook.md
 * shows, signed with the package's `user.token()`. History and the sync live test use the package.
 */

export interface ExtraTool {
  name: string
  description: string
  url: string
  method: 'POST'
  headers: Record<string, string>
  fields: Record<string, { type: string; description: string; enum?: string[] }>
  required_params: string[]
  tool_and_variable_path: Record<string, never>
}

export interface WebhookAsk {
  message: string
  threadId: string
  prompt: string
  model: string
  jsonSchema: { name: string; schema: Record<string, unknown>; strict: boolean }
  tools: ExtraTool[]
  webhookUrl: string
  webhookHeaders: Record<string, string>
}

export interface AiHistoryMessage {
  role: string
  content: string
  messageId: string
}

export interface AiClient {
  /** Starts a message; viaSocket POSTs the answer to `webhookUrl`. Returns ids from the 202. */
  sendWebhook(ask: WebhookAsk): Promise<{ threadId: string; messageId: string }>
  /** The latest page of a thread's history. */
  history(threadId: string): Promise<AiHistoryMessage[]>
}

export class AiHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'AiHttpError'
  }
}

export function createAiClient(vs: ViaSocket, userId: string, fetchImpl: typeof fetch = fetch): AiClient {
  const user = vs.user(userId)
  return {
    async sendWebhook(ask) {
      const token = await user.token()
      const res = await fetchImpl(`${vs.apiBaseUrl}/embed/ai/message`, {
        method: 'POST',
        headers: { authorization: token, 'content-type': 'application/json' },
        body: JSON.stringify({
          message: ask.message,
          thread_id: ask.threadId,
          prompt: ask.prompt,
          model: ask.model,
          response_type: 'json_schema',
          json_schema: ask.jsonSchema,
          extra_tools: ask.tools,
          delivery: 'webhook',
          webhook: { url: ask.webhookUrl, headers: ask.webhookHeaders },
        }),
        signal: AbortSignal.timeout(60_000),
      })
      const text = await res.text()
      let body: { message?: string; data?: { thread_id?: string; message_id?: string } }
      try {
        body = text ? JSON.parse(text) : {}
      } catch {
        body = {}
      }
      if (!res.ok) throw new AiHttpError(res.status, `AI message refused (${res.status}): ${body.message ?? 'no reason given'}`)
      const threadId = body.data?.thread_id ?? ask.threadId
      const messageId = body.data?.message_id
      if (!messageId) throw new AiHttpError(res.status, 'AI message accepted without a message_id')
      return { threadId, messageId }
    },

    async history(threadId) {
      const page = await user.ai.history(threadId, { page: 1 })
      return page.messages.map((m) => ({ role: m.role, content: m.content, messageId: m.messageId }))
    },
  }
}

/** Parses the final answer content (always a string on the webhook) as the agent's JSON report. */
export function parseAnswer(content: unknown): unknown {
  if (content && typeof content === 'object') return content
  if (typeof content !== 'string') return null
  try {
    return JSON.parse(content)
  } catch {
    const match = content.match(/\{[\s\S]*\}/)
    if (!match) return null
    try {
      return JSON.parse(match[0])
    } catch {
      return null
    }
  }
}
