import { SECRET_ENV_KEYS } from './config/env.js'

/**
 * A small logger. Every line is scrubbed of the current values of the secret env vars, as a second line of
 * defence: code should never pass a secret here in the first place.
 */
function scrub(text: string): string {
  let out = text
  for (const key of SECRET_ENV_KEYS) {
    const value = process.env[key]
    if (value && value.length >= 6) out = out.split(value).join('[secret]')
  }
  return out
}

function format(level: string, message: string, extra?: unknown): string {
  const time = new Date().toISOString()
  let line = `${time} ${level} ${message}`
  if (extra !== undefined) {
    const detail = extra instanceof Error ? extra.message : JSON.stringify(extra)
    line += ` ${detail}`
  }
  return scrub(line)
}

export const log = {
  info: (message: string, extra?: unknown) => console.log(format('INFO', message, extra)),
  warn: (message: string, extra?: unknown) => console.warn(format('WARN', message, extra)),
  error: (message: string, extra?: unknown) => console.error(format('ERROR', message, extra)),
}
