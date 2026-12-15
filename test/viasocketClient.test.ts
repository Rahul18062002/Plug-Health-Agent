import { describe, expect, it, vi } from 'vitest'
import {
  ALLOWED_PATH_PATTERNS,
  ReadOnlyViolationError,
  ViasocketHttpError,
  assertReadOnly,
  createViasocketClient,
} from '../src/viasocket/viasocketClient.js'

import { parseTopPlugs } from '../src/viasocket/analytics.js'
const ORG = '4160'
const TOKEN = 'test-token-value-123456'

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

function makeClient(fetchImpl: typeof fetch, extra: Partial<Parameters<typeof createViasocketClient>[0]> = {}) {
  return createViasocketClient({
    baseUrl: 'https://flow-api.viasocket.com',
    orgId: ORG,
    getToken: () => TOKEN,
    fetchImpl,
    sleep: async () => {},
    ...extra,
  })
}

describe('read-only guard', () => {
  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'post', 'HEAD', 'OPTIONS'])('rejects %s before any request', async (method) => {
    const fetchImpl = vi.fn()
    const client = makeClient(fetchImpl as unknown as typeof fetch)
    await expect(client.request(method, `/developers/${ORG}/analytics/plugins`)).rejects.toBeInstanceOf(
      ReadOnlyViolationError,
    )
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it.each([
    `/developers/${ORG}/plugins`,
    `/developers/${ORG}/analytics/plugins/extra`,
    `/developers/9999/analytics/plugins`,
    `/developers/${ORG}/topPluginsByRunCount/../publish`,
    '/projects/proj64ddsUmr/secret',
    '/oauth/v1/me/',
    '//evil.example.com/developers/4160/analytics/plugins',
    `/developers/${ORG}/analytics/plugins?identifier=x`,
    'https://evil.example.com/oauth/v1/me',
  ])('rejects unknown path %s', async (path) => {
    const fetchImpl = vi.fn()
    const client = makeClient(fetchImpl as unknown as typeof fetch)
    await expect(client.get(path)).rejects.toBeInstanceOf(ReadOnlyViolationError)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('allows exactly the six documented paths for GET', () => {
    expect(ALLOWED_PATH_PATTERNS).toHaveLength(6)
    for (const p of ALLOWED_PATH_PATTERNS) {
      expect(() => assertReadOnly('GET', p.replace('{ORG}', ORG), ORG)).not.toThrow()
    }
  })

  it('refuses a non-numeric org id', () => {
    expect(() => assertReadOnly('GET', '/developers/x/analytics/plugins', 'x')).toThrow(ReadOnlyViolationError)
  })
})

describe('requests', () => {
  it('sends GET with the bare token and array query params', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, { data: { data: [] } }))
    const client = makeClient(fetchImpl as unknown as typeof fetch)
    await client.get(`/developers/${ORG}/topPluginsByRunCount`, {
      startTime: '2026-12-08',
      endTime: '2026-12-14',
      'fields[]': ['name', 'status'],
    })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit]
    expect(init.method).toBe('GET')
    expect((init.headers as Record<string, string>).Authorization).toBe(TOKEN)
    expect(url.toString()).toBe(
      'https://flow-api.viasocket.com/developers/4160/topPluginsByRunCount?startTime=2026-12-08&endTime=2026-12-14&fields%5B%5D=name&fields%5B%5D=status',
    )
  })

  it('retries 429 and 5xx up to 3 tries in all', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(429, {}))
      .mockResolvedValueOnce(jsonResponse(503, {}))
      .mockResolvedValueOnce(jsonResponse(200, { ok: 1 }))
    const sleep = vi.fn(async () => {})
    const client = makeClient(fetchImpl as unknown as typeof fetch, { sleep })
    await expect(client.get('/oauth/v1/me')).resolves.toEqual({ ok: 1 })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(sleep.mock.calls.map((c) => (c as unknown as [number])[0])).toEqual([1000, 2000])
  })

  it('gives up after 3 tries', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(500, {}))
    const client = makeClient(fetchImpl as unknown as typeof fetch)
    await expect(client.get('/oauth/v1/me')).rejects.toMatchObject({ status: 500 })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it('does not retry a 4xx other than 429', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(401, { message: 'unauthorized' }))
    const client = makeClient(fetchImpl as unknown as typeof fetch)
    await expect(client.get('/oauth/v1/me')).rejects.toBeInstanceOf(ViasocketHttpError)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('honours Retry-After on 429', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(429, {}, { 'retry-after': '5' }))
      .mockResolvedValueOnce(jsonResponse(200, {}))
    const sleep = vi.fn(async () => {})
    const client = makeClient(fetchImpl as unknown as typeof fetch, { sleep })
    await client.get('/oauth/v1/me')
    expect(sleep).toHaveBeenCalledWith(5000)
  })

  it('retries timeouts and network errors', async () => {
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
    const fetchImpl = vi.fn().mockRejectedValueOnce(timeout).mockRejectedValueOnce(new TypeError('fetch failed'))
    fetchImpl.mockResolvedValueOnce(jsonResponse(200, { fine: true }))
    const client = makeClient(fetchImpl as unknown as typeof fetch)
    await expect(client.get('/oauth/v1/me')).resolves.toEqual({ fine: true })
  })

  it('sets a 20 s timeout signal on each request', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout')
    const fetchImpl = vi.fn(async () => jsonResponse(200, {}))
    await makeClient(fetchImpl as unknown as typeof fetch).get('/oauth/v1/me')
    expect(spy).toHaveBeenCalledWith(20_000)
    spy.mockRestore()
  })

  it('runs at most 3 requests at a time', async () => {
    let active = 0
    let peak = 0
    const fetchImpl = vi.fn(async () => {
      active++
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 5))
      active--
      return jsonResponse(200, {})
    })
    const client = makeClient(fetchImpl as unknown as typeof fetch)
    await Promise.all(Array.from({ length: 10 }, () => client.get('/oauth/v1/me')))
    expect(peak).toBe(3)
  })

  it('never puts the token in an error', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(403, { token: TOKEN }))
    const client = makeClient(fetchImpl as unknown as typeof fetch)
    const error = await client.get('/oauth/v1/me').catch((e: Error) => e)
    expect(String((error as Error).message)).not.toContain(TOKEN)
    expect(JSON.stringify(error)).not.toContain(TOKEN)
  })

  it('refuses to call without a token', async () => {
    const fetchImpl = vi.fn()
    const client = makeClient(fetchImpl as unknown as typeof fetch, { getToken: () => undefined })
    await expect(client.get('/oauth/v1/me')).rejects.toThrow('VIASOCKET_AGENT_TOKEN is not set')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('parseTopPlugs envelopes', () => {
  const row = { rowid: 'rowk7lb9w', name: 'Airtable', status: 'published', total_count: '10', failed_count: 2 }
  it('reads the documented data.data array and other nestings', () => {
    expect(parseTopPlugs({ data: { data: [row] } })[0]).toMatchObject({ rowid: 'rowk7lb9w', total_count: 10, failed_count: 2 })
    expect(parseTopPlugs({ data: [row] })).toHaveLength(1)
    expect(parseTopPlugs({ data: { data: { rows: [row] } } })).toHaveLength(1)
    expect(parseTopPlugs([row])).toHaveLength(1)
  })
  it('names the shape, never values, when there are no rows', () => {
    expect(() => parseTopPlugs({ data: { data: { message: 'secret-value' } } })).toThrow(/data: \{data: \{message: string\}\}/)
    try {
      parseTopPlugs({ success: false, error: 'secret-value' })
    } catch (e) {
      expect(String(e)).not.toContain('secret-value')
    }
  })
})

describe('real topPluginsByRunCount reply', () => {
  it('reads { success, message, data: [ … ], isCached } (data is the list itself)', () => {
    const body = {
      success: true,
      message: 'Successfully get the plugin analytics',
      data: [
        { name: 'Slack', iconurl: 'x', status: 'published', orgid: '4160', rowid: 'rowbu58rc', audience: 'Public', total_count: 854263, failed_count: 81371 },
        { name: 'Reddit', iconurl: 'x', status: 'unpublished', orgid: '4160', rowid: 'row1oiz24f1g', audience: 'Public', total_count: 1733, failed_count: 1733 },
      ],
      isCached: false,
    }
    const plugs = parseTopPlugs(body)
    expect(plugs).toHaveLength(2)
    expect(plugs[0]).toEqual({ rowid: 'rowbu58rc', name: 'Slack', status: 'published', total_count: 854263, failed_count: 81371 })
  })
})

describe('inclusive dates are sent to the API with the start moved back one day (the API start is exclusive)', () => {
  it('topPlugs and pluginDetails send startTime = start - 1; topPlugsRaw sends dates as given', async () => {
    const { createAnalyticsApi } = await import('../src/viasocket/analytics.js')
    const calls: Array<{ path: string; params: Record<string, unknown> }> = []
    const client = {
      orgId: '4160',
      get: async (path: string, params: Record<string, unknown>) => {
        calls.push({ path, params })
        return { data: path.includes('analytics/plugins') ? { data: { action: [], trigger: [] } } : [] }
      },
    }
    const api = createAnalyticsApi(client as never)
    await api.topPlugs('2026-12-14', '2026-12-14')
    await api.pluginDetails('rowk7lb9w', '2026-12-07', '2026-12-13')
    await api.topPlugsRaw('2026-12-14', '2026-12-14')
    expect(calls[0]?.params).toMatchObject({ startTime: '2026-12-13', endTime: '2026-12-14' })
    expect(calls[1]?.params).toMatchObject({ startTime: '2026-12-06', endTime: '2026-12-13' })
    expect(calls[2]?.params).toMatchObject({ startTime: '2026-12-14', endTime: '2026-12-14' })
  })
})
