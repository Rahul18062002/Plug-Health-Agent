import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

/** Variables whose values are secrets: never logged, printed, returned or stored. */
export const SECRET_ENV_KEYS = [
  'VIASOCKET_EMBED_SECRET',
  'VIASOCKET_AGENT_TOKEN',
  'TOOLS_SHARED_SECRET',
  'DASHBOARD_PASSWORD',
  'AI_WEBHOOK_SECRET',
  'CRON_SECRET',
] as const

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== '' ? v.trim() : undefined))

const schema = z.object({
  VIASOCKET_API_BASE: z.string().url().default('https://flow-api.viasocket.com'),
  VIASOCKET_ORG_ID: z.string().regex(/^\d+$/, 'must be the numeric org id'),
  VIASOCKET_PROJECT_ID: z.string().min(1),
  VIASOCKET_EMBED_SECRET: optionalString,
  VIASOCKET_AGENT_TOKEN: optionalString,
  PLUG_HEALTH_USER_ID: z.string().regex(/^[A-Za-z0-9_-]+$/).default('plug-health-team'),
  SLACK_CHANNEL: z.string().default('plug-health').transform((v) => v.replace(/^#/, '')),
  PUBLIC_BASE_URL: optionalString.pipe(z.string().url().optional()),
  TOOLS_SHARED_SECRET: optionalString,
  AI_WEBHOOK_SECRET: optionalString,
  AGENT_MODEL: z.string().default('gtwy:agent'),
  AGENT_MAX_TOOL_CALLS: z.coerce.number().int().positive().max(500).default(80),
  DASHBOARD_PORT: z.coerce.number().int().positive().default(8080),
  DASHBOARD_PASSWORD: optionalString,
  TOP_PLUGS_LIMIT: z.coerce.number().int().positive().max(200).default(200),
  DB_PATH: z.string().optional(),
  /** Set by hosts like Embarko: a folder that survives redeploys. The database goes there when DB_PATH is unset. */
  DATA_DIR: optionalString,
  /** Set by hosts like Embarko: the port to listen on (wins over DASHBOARD_PORT). */
  PORT: z.coerce.number().int().positive().optional(),
  /** Set by Embarko for apps with schedules: the Bearer secret its scheduler sends to /tasks/*. */
  CRON_SECRET: optionalString,
  TZ: z.string().default('Asia/Kolkata'),
})

export type Env = Omit<z.infer<typeof schema>, 'DB_PATH'> & { DB_PATH: string; LISTEN_PORT: number }

/** Loads `.env` into process.env when the file exists (production uses the host's secret settings instead). */
export function loadDotEnv(path = '.env'): void {
  if (existsSync(path)) process.loadEnvFile(path)
}

/** Parses the environment. Error messages name the variable, never its value. */
export function readEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = schema.safeParse(source)
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
    throw new Error(`Invalid environment: ${problems}`)
  }
  const d = parsed.data
  return {
    ...d,
    DB_PATH: d.DB_PATH ?? (d.DATA_DIR ? join(d.DATA_DIR, 'plug-health.sqlite') : './data/plug-health.sqlite'),
    LISTEN_PORT: d.PORT ?? d.DASHBOARD_PORT,
  }
}

export function requireValue<K extends keyof Env>(env: Env, key: K): NonNullable<Env[K]> {
  const value = env[key]
  if (value === undefined || value === null || value === '') {
    throw new Error(`${String(key)} is not set`)
  }
  return value as NonNullable<Env[K]>
}
