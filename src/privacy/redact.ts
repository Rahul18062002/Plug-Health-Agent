/**
 * Redaction of customer data. Failed-run logs hold end users' data: only snippets that went through
 * `redactText` (and only error-related fields, see `logSample`) may reach the AI, the database or Slack.
 */

const MASK = {
  email: '[email]',
  phone: '[phone]',
  token: '[token]',
  secret: '[secret]',
  id: '[id]',
  ip: '[ip]',
} as const

const RULES: Array<[RegExp, string | ((m: string, ...g: string[]) => string)]> = [
  // JSON Web Tokens
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, MASK.token],
  // Authorization headers / bearer and basic credentials
  [/\b(Bearer|Basic|Token|Bot)\s+[A-Za-z0-9._~+/=-]{8,}/gi, (_m, scheme: string) => `${scheme} ${MASK.token}`],
  // key=value / "key": "value" pairs whose key names a secret
  [
    /(["']?)((?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|client[_-]?secret|password|passwd|pwd|authorization|auth|x-api-key|signature|session|cookie|private[_-]?key)\1\s*[:=]\s*)(["']?)([^"'\s,&}]{3,})\3/gi,
    (_m, q: string, prefix: string, vq: string) => `${q}${prefix}${vq}${MASK.secret}${vq}`,
  ],
  // query string parameters that carry secrets
  [
    /([?&](?:api[_-]?key|key|token|access_token|auth|signature|sig|secret|password|code)=)[^&#\s"']+/gi,
    (_m, p: string) => `${p}${MASK.secret}`,
  ],
  // e-mail addresses
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, MASK.email],
  // well-known key prefixes (Stripe, Slack, GitHub, Google, AWS, OpenAI-style)
  [/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}\b/g, MASK.token],
  [/\bxox[abposr]-[A-Za-z0-9-]{8,}\b/g, MASK.token],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, MASK.token],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, MASK.token],
  [/\bAKIA[0-9A-Z]{12,}\b/g, MASK.token],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, MASK.token],
  // IPv4 addresses
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, MASK.ip],
  // UUIDs
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, MASK.id],
  // long opaque strings: hex >= 16, or mixed letters+digits >= 20 (tokens, record ids, keys)
  [/\b[0-9a-f]{16,}\b/gi, MASK.id],
  [/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{20,}\b/g, MASK.id],
  // phone numbers: optional +, digits with spaces/dots/dashes/brackets, 9–15 digits in all (ISO dates kept)
  [
    /\+?\(?\d[\d\s().-]{7,}\d/g,
    (m: string) => {
      const digits = m.replace(/\D/g, '').length
      if (/\d{4}-\d{2}-\d{2}/.test(m)) return m
      return digits >= 9 && digits <= 15 ? MASK.phone : m
    },
  ],
  // long digit ids (8+ digits): account ids, phone numbers without separators, card-like numbers
  [/\b\d{8,}\b/g, MASK.id],
]

/** Masks emails, phone numbers, tokens, keys, IPs and long ids in free text. Truncates to `maxLength`. */
export function redactText(input: unknown, maxLength = 300): string {
  if (input === null || input === undefined) return ''
  let text = typeof input === 'string' ? input : safeStringify(input)
  for (const [pattern, replacement] of RULES) {
    text = text.replace(pattern, replacement as never)
  }
  if (text.length > maxLength) text = `${text.slice(0, maxLength)}…`
  return text
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return String(value)
  }
}

/** Keys whose values describe an error. Nothing else of a log item is ever read. */
const MESSAGE_KEYS = /^(message|errormessage|error_message|msg|reason|description|detail|details|title)$/i
const STATUS_KEYS = /^(status|statuscode|status_code|httpstatus|code)$/i
const ERROR_BODY_KEYS = /^(error|errors|err|response|responsedata|response_data|responsebody|body|data)$/i
const SKIP_KEYS = /^(input|inputdata|input_data|request|req|payload|headers|auth|authdata|context|vars|variables|params|query|meta|user|customer)$/i

export interface LogSample {
  message: string
  status: number | null
  errorBody: string
}

/**
 * Builds one redacted sample from a raw failed-run log item. Reads only error-related keys (never inputs,
 * headers or auth data), up to a few levels deep, and redacts every string it keeps.
 */
export function logSample(item: unknown, fallbackStatus: number | null = null): LogSample {
  let message = ''
  let status: number | null = null
  let errorBody = ''

  const visit = (node: unknown, depth: number, underError: boolean) => {
    if (depth > 4 || node === null || typeof node !== 'object') return
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (SKIP_KEYS.test(key)) continue
      if (STATUS_KEYS.test(key) && status === null) {
        const n = Number(value)
        if (Number.isInteger(n) && n >= 100 && n <= 599) status = n
      }
      if (MESSAGE_KEYS.test(key) && !message && (typeof value === 'string' || typeof value === 'number')) {
        message = redactText(value, 300)
      }
      if (ERROR_BODY_KEYS.test(key) && value !== null && value !== undefined) {
        if (!errorBody && (underError || /error|response/i.test(key))) {
          errorBody = redactText(typeof value === 'string' ? value : pickErrorFields(value), 500)
        }
        visit(value, depth + 1, true)
      } else if (typeof value === 'object') {
        visit(value, depth + 1, underError)
      }
    }
  }
  visit(item, 0, false)

  return { message, status: status ?? fallbackStatus, errorBody }
}

/** From an error body object, keeps only message/status/code-like fields (a response may echo user data). */
function pickErrorFields(value: unknown, depth = 0): unknown {
  if (depth > 3 || value === null || typeof value !== 'object') return typeof value === 'object' ? undefined : value
  if (Array.isArray(value)) return value.slice(0, 3).map((v) => pickErrorFields(v, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (SKIP_KEYS.test(key)) continue
    if (MESSAGE_KEYS.test(key) || STATUS_KEYS.test(key) || /^(type|error_code|errorcode|error_type|name)$/i.test(key)) {
      out[key] = typeof v === 'object' ? pickErrorFields(v, depth + 1) : v
    } else if (ERROR_BODY_KEYS.test(key) && typeof v === 'object') {
      out[key] = pickErrorFields(v, depth + 1)
    }
  }
  return out
}

/** Masks secret-looking literals in plug code before the AI reads it. Code is ours, but may embed keys. */
export function redactCode(code: string, maxLength = 6000): string {
  let text = code
  for (const [pattern, replacement] of RULES.slice(0, 11)) text = text.replace(pattern, replacement as never)
  if (text.length > maxLength) text = `${text.slice(0, maxLength)}\n/* … truncated … */`
  return text
}

/** Slack user/channel/group mentions: `<@U123>`, `<#C123|name>`, `<!subteam^S123>`, `<!here>`. */
const SLACK_MENTION = /<(?:@[UW][A-Z0-9]{2,}|#C[A-Z0-9]{2,}(?:\|[^>]{0,80})?|!subteam\^S[A-Z0-9]{2,}(?:\|[^>]{0,80})?|!here|!channel)>/g
/** Slack message timestamps (`1700000000.000100`): the agent keeps them to reply in threads later. */
const SLACK_TS = /\b\d{10}\.\d{6}\b/g

/**
 * Redaction for text the agent writes (Slack messages and memory notes): everything `redactText` masks, but Slack
 * mentions and Slack message timestamps stay intact, so owner pings and thread replies still work.
 */
export function redactSlackText(input: string, maxLength = 3_500): string {
  const kept: string[] = []
  const placeholder = (i: number) => `\uE000${i}\uE001`
  const keep = (m: string) => {
    kept.push(m)
    return placeholder(kept.length - 1)
  }
  const masked = input.replace(SLACK_MENTION, keep).replace(SLACK_TS, keep)
  const redacted = redactText(masked, maxLength)
  return redacted.replace(/\uE000(\d+)\uE001/g, (_m, i: string) => kept[Number(i)] ?? '')
}

/** Memory notes get the same treatment as Slack text. */
export const redactNote = redactSlackText
