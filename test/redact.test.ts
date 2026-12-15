import { describe, expect, it } from 'vitest'
import { logSample, redactCode, redactText } from '../src/privacy/redact.js'

describe('redactText', () => {
  it.each([
    ['contact jane.doe+test@example.co.uk now', 'jane.doe', '[email]'],
    ['call +91 98765 43210 please', '98765', '[phone]'],
    ['call (415) 555-0132 x', '555-0132', '[phone]'],
    ['phone 9876543210', '9876543210', '[phone]'],
    ['Authorization: Bearer abcdefghijklmnop123456', 'abcdefghijklmnop123456', '[token]'],
    ['jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', 'eyJhbGci', '[token]'],
    ['{"api_key":"abc123secretvalue"}', 'abc123secretvalue', '[secret]'],
    ['password=hunter2 next', 'hunter2', '[secret]'],
    ['GET https://api.x.com/v1?key=AIzaSyA-1234567890abcdefghij&x=1', 'AIzaSyA', '[secret]'],
    ['stripe sk_live_51HabcdefghijKLMN', 'sk_live_51Habcdefghij', '[token]'],
    ['slack xoxb-1234567890-abcdefghij', 'xoxb-1234567890', '[token]'],
    ['record recA1b2C3d4E5f6G7h8I9j0 missing', 'recA1b2C3d4E5f6G7h8I9j0', '[id]'],
    ['uuid 123e4567-e89b-12d3-a456-426614174000 x', '123e4567', '[id]'],
    ['from 192.168.10.24 blocked', '192.168.10.24', '[ip]'],
    ['hex deadbeefcafebabe0011 x', 'deadbeefcafebabe0011', '[id]'],
  ])('masks %s', (input, secret, mask) => {
    const out = redactText(input)
    expect(out).not.toContain(secret)
    expect(out).toContain(mask)
  })

  it('keeps dates next to numbers', () => {
    expect(redactText('on 2026-12-14 10 runs')).toBe('on 2026-12-14 10 runs')
  })

  it('keeps status codes, short numbers and plain words', () => {
    const text = 'Request failed with status 401 403 and 429 after 3 tries on 2026-12-14'
    expect(redactText(text)).toBe(text)
  })

  it('truncates long text', () => {
    expect(redactText('a '.repeat(500), 50).length).toBeLessThanOrEqual(51)
  })

  it('handles objects and nullish values', () => {
    expect(redactText(null)).toBe('')
    expect(redactText({ email: 'a@b.com' })).toContain('[email]')
  })
})

describe('logSample', () => {
  const raw = {
    id: 'log1',
    status: 401,
    input: { email: 'customer@shop.com', name: 'Real Customer', phone: '+1 415 555 0132' },
    headers: { authorization: 'Bearer supersecrettoken123456' },
    response: {
      error: { message: 'Invalid authentication token for user customer@shop.com', type: 'AUTHENTICATION_REQUIRED' },
      records: [{ fields: { Name: 'Real Customer', Email: 'customer@shop.com' } }],
    },
  }

  it('keeps only error fields and redacts them', () => {
    const sample = logSample(raw)
    const all = JSON.stringify(sample)
    expect(sample.status).toBe(401)
    expect(sample.message).toContain('Invalid authentication token')
    expect(sample.errorBody).toContain('AUTHENTICATION_REQUIRED')
    expect(all).not.toContain('customer@shop.com')
    expect(all).not.toContain('Real Customer')
    expect(all).not.toContain('supersecrettoken')
    expect(all).not.toContain('555')
  })

  it('falls back to the requested status', () => {
    expect(logSample({ error: 'boom' }, 500).status).toBe(500)
  })

  it('survives odd shapes', () => {
    expect(logSample(null)).toEqual({ message: '', status: null, errorBody: '' })
    expect(logSample('text')).toEqual({ message: '', status: null, errorBody: '' })
  })
})

describe('redactCode', () => {
  it('masks literal keys in code', () => {
    const code = `const headers = { Authorization: "Bearer abcdefghijklmnopqrstu" }; const api_key = "zzzzsecretzzzz"`
    const out = redactCode(code)
    expect(out).not.toContain('abcdefghijklmnopqrstu')
    expect(out).not.toContain('zzzzsecretzzzz')
  })
})

describe('redactSlackText', () => {
  it('keeps Slack mentions and masks customer data', async () => {
    const { redactSlackText } = await import('../src/privacy/redact.js')
    const out = redactSlackText('<@U012ABCDEF> Airtable V10 failing for jane@acme.com, see <#C0PLUG123|plug-health> <!here>')
    expect(out).toContain('<@U012ABCDEF>')
    expect(out).toContain('<#C0PLUG123|plug-health>')
    expect(out).toContain('<!here>')
    expect(out).not.toContain('jane@acme.com')
  })

  it('keeps Slack message timestamps', async () => {
    const { redactSlackText } = await import('../src/privacy/redact.js')
    expect(redactSlackText('alert ts 1765700000.123456 for V10')).toContain('1765700000.123456')
  })

  it('a fake mention cannot smuggle data', async () => {
    const { redactSlackText } = await import('../src/privacy/redact.js')
    expect(redactSlackText('<@jane@acme.com>')).not.toContain('jane@acme.com')
  })
})
