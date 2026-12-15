import type { Env } from '../config/env.js'

export function argValue(name: string): string | undefined {
  const prefix = `--${name}=`
  const hit = process.argv.find((a) => a.startsWith(prefix))
  if (hit) return hit.slice(prefix.length)
  const i = process.argv.indexOf(`--${name}`)
  const next = i >= 0 ? process.argv[i + 1] : undefined
  return next && !next.startsWith('--') ? next : undefined
}

export const hasFlag = (name: string) => process.argv.includes(`--${name}`)

/** Calls the running service's admin API on localhost (the agent run must happen inside the service). */
export async function admin<T>(env: Env, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (env.DASHBOARD_PASSWORD) headers.authorization = `Basic ${Buffer.from(`admin:${env.DASHBOARD_PASSWORD}`).toString('base64')}`
  let res: Response
  try {
    res = await fetch(`http://127.0.0.1:${env.DASHBOARD_PORT}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new Error(`The service is not running on port ${env.DASHBOARD_PORT}. Start it first (npm start, or docker compose up -d).`)
  }
  const json = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`)
  return json
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function waitForRun(env: Env, id: number, timeoutMin = 45) {
  const until = Date.now() + timeoutMin * 60_000
  for (;;) {
    const r = await admin<{
      run: { status: string; error: string | null }
      report: unknown
      slack_posts: Array<{ kind: string; intended_kind: string | null; text_redacted: string }>
      tool_calls: number
    }>(env, 'GET', `/admin/runs/${id}`)
    if (r.run.status !== 'running') return r
    if (Date.now() > until) throw new Error(`Run ${id} still running after ${timeoutMin} min`)
    process.stdout.write('.')
    await sleep(10_000)
  }
}

