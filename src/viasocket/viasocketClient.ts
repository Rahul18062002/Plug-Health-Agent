import pLimit from 'p-limit'

/**
 * THE only module that talks to the viaSocket API with the agent token.
 *
 * - Sends HTTP GET only. Any other method throws before a request is made.
 * - Only the paths in ALLOWED_PATHS (for the configured org) are allowed. Anything else throws.
 * - At most 3 requests at a time; 429 and 5xx (and network errors / timeouts) are retried with exponential
 *   backoff, at most 3 tries in all; each try times out after 20 s.
 * - The token is sent as `Authorization: <token>` and is never put in an error, a log or a return value.
 */

export type QueryValue = string | number | boolean | undefined | null | ReadonlyArray<string | number>
export type Query = Record<string, QueryValue>

export class ReadOnlyViolationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ReadOnlyViolationError'
  }
}

export class ViasocketHttpError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    message: string,
  ) {
    super(message)
    this.name = 'ViasocketHttpError'
  }
}

/** Path patterns this service may read. `{ORG}` is replaced by the configured org id. */
export const ALLOWED_PATH_PATTERNS = [
  '/developers/{ORG}/topPluginsByRunCount',
  '/developers/{ORG}/analytics/plugins',
  '/developers/{ORG}/analytics/error-codes/action_version',
  '/developers/{ORG}/analytics/logs/action_version',
  '/developers/{ORG}/get/action_version',
  '/oauth/v1/me',
] as const

export function isAllowedPath(path: string, orgId: string): boolean {
  if (!/^\d+$/.test(orgId)) return false
  return ALLOWED_PATH_PATTERNS.some((p) => p.replace('{ORG}', orgId) === path)
}

/** Throws unless this is a GET to an allowed path. Exported for tests and reused by every request. */
export function assertReadOnly(method: string, path: string, orgId: string): void {
  if (method.toUpperCase() !== 'GET') {
    throw new ReadOnlyViolationError(`Refused ${method.toUpperCase()} ${path}: the viaSocket client is read-only (GET only)`)
  }
  if (!isAllowedPath(path, orgId)) {
    throw new ReadOnlyViolationError(`Refused GET ${path}: path is not in the read-only allowlist`)
  }
}

export interface ViasocketClientOptions {
  baseUrl: string
  orgId: string
  /** A function so the token is read at call time and never stored on an object that might be logged. */
  getToken: () => string | undefined
  fetchImpl?: typeof fetch
  maxConcurrent?: number
  maxTries?: number
  timeoutMs?: number
  baseDelayMs?: number
  sleep?: (ms: number) => Promise<void>
}

export interface ViasocketClient {
  readonly orgId: string
  /** GET an allowed path and return the parsed JSON body. */
  get<T = unknown>(path: string, query?: Query): Promise<T>
  /** The guarded generic entry point. Anything but GET is refused. */
  request<T = unknown>(method: string, path: string, query?: Query): Promise<T>
}

const RETRYABLE = (status: number) => status === 429 || status >= 500

function buildUrl(baseUrl: string, path: string, query?: Query): URL {
  const base = new URL(baseUrl)
  const url = new URL(path, base)
  if (url.origin !== base.origin) throw new ReadOnlyViolationError(`Refused ${path}: not on ${base.origin}`)
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) for (const v of value) url.searchParams.append(key, String(v))
    else url.searchParams.set(key, String(value))
  }
  return url
}

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds)) return Math.min(seconds * 1000, 30_000)
  return undefined
}

export function createViasocketClient(options: ViasocketClientOptions): ViasocketClient {
  const {
    baseUrl,
    orgId,
    getToken,
    fetchImpl = fetch,
    maxConcurrent = 3,
    maxTries = 3,
    timeoutMs = 20_000,
    baseDelayMs = 1_000,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = options
  const limit = pLimit(maxConcurrent)

  async function once(url: URL, path: string): Promise<{ status: number; body: unknown; retryAfter?: number }> {
    const token = getToken()
    if (!token) throw new Error('VIASOCKET_AGENT_TOKEN is not set')
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: token, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    let body: unknown
    try {
      body = text ? JSON.parse(text) : undefined
    } catch {
      body = undefined
    }
    if (!res.ok) {
      return { status: res.status, body: undefined, retryAfter: retryAfterMs(res.headers.get('retry-after')) }
    }
    if (body === undefined) throw new ViasocketHttpError(res.status, path, `GET ${path}: response was not JSON`)
    return { status: res.status, body }
  }

  async function request<T>(method: string, path: string, query?: Query): Promise<T> {
    assertReadOnly(method, path, orgId)
    const url = buildUrl(baseUrl, path, query)
    return limit(async () => {
      let lastError: Error | undefined
      for (let attempt = 1; attempt <= maxTries; attempt++) {
        try {
          const { status, body, retryAfter } = await once(url, path)
          if (status >= 200 && status < 300) return body as T
          lastError = new ViasocketHttpError(status, path, `GET ${path} answered ${status}`)
          if (!RETRYABLE(status)) throw lastError
          if (attempt < maxTries) await sleep(retryAfter ?? baseDelayMs * 2 ** (attempt - 1))
        } catch (error) {
          if (error instanceof ViasocketHttpError && !RETRYABLE(error.status)) throw error
          if (error instanceof ReadOnlyViolationError) throw error
          if (error instanceof Error && error.message === 'VIASOCKET_AGENT_TOKEN is not set') throw error
          if (!(error instanceof ViasocketHttpError)) {
            // network error or timeout: retryable
            const reason = error instanceof Error && error.name === 'TimeoutError' ? 'timed out' : 'network error'
            lastError = new ViasocketHttpError(0, path, `GET ${path} ${reason}`)
            if (attempt < maxTries) await sleep(baseDelayMs * 2 ** (attempt - 1))
          }
        }
      }
      throw lastError ?? new ViasocketHttpError(0, path, `GET ${path} failed`)
    })
  }

  return {
    orgId,
    request,
    get: (path, query) => request('GET', path, query),
  }
}
