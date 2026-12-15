import { describe, expect, it } from 'vitest'
import { evaluateRun } from '../src/agent/eval.js'
import type { RunReport } from '../src/agent/toolDefs.js'
import type { SlackPostRow, ToolCallRow } from '../src/db/db.js'
import { loadFixture } from '../src/fixtures/fixtureApi.js'

/** Checks of the eval harness itself, with scripted agent outcomes. The real agent eval runs on the host. */

const fx = loadFixture('airtable-2026-12')
const decoys = ['rowbu58rc', 'rowo0bqrhj5g', 'rowqm5xi2']

const post = (intended: string, text: string): SlackPostRow => ({
  ts: `dry-1-${Math.random()}`,
  run_id: 1,
  kind: 'dry_run',
  intended_kind: intended,
  thread_ts: null,
  text_redacted: text,
  at: 'now',
})
const call = (name: string, error: string | null = null): ToolCallRow => ({
  id: 1, run_id: 1, seq: 1, name, args_json: '{}', duration_ms: 1, result_bytes: 1, ok: error ? 0 : 1, error, at: 'now',
})

const good: RunReport = {
  summary_posted: true,
  checked_plugs: ['rowk7lb9w'],
  findings: [
    { plugin_id: 'rowk7lb9w', plugin_name: 'Airtable', item_name: 'Record Created Or Updated', version_label: 'V6, V8, V9, V10', category: 'old_version', severity: 'orange', alerted: false, evidence: 'All failures on old versions; current V11 0 runs, V12 108/0' },
    { plugin_id: 'rowk7lb9w', plugin_name: 'Airtable', item_name: 'Record Created Or Updated', version_label: 'V10', category: 'customer_auth', severity: 'white', alerted: false, evidence: '401 × 432 across 4 orgs, each 25%' },
    { plugin_id: 'rowk7lb9w', plugin_name: 'Airtable', item_name: 'Record Created Or Updated', version_label: 'V10', category: 'customer_specific', severity: 'white', alerted: false, evidence: '400 × 216 from one org' },
  ],
  notes: '',
}
const goodPosts = [post('summary', '🟠 Airtable · Record Created Or Updated: old versions V6–V10 still run; Force Update Action Version. ⚪ 401s: customers must reconnect.')]
const goodCalls = [call('get_fleet_overview'), call('get_plug_analytics'), call('get_error_codes')]

describe('agent eval harness', () => {
  it('passes the expected outcome', () => {
    const r = evaluateRun({ report: good, slackPosts: goodPosts, toolCalls: goodCalls, expect: fx.expect!, decoyPluginIds: decoys })
    expect(r.checks.filter((c) => !c.pass)).toEqual([])
    expect(r.pass).toBe(true)
  })

  it('fails when Airtable is called a broken plug and alerted', () => {
    const bad: RunReport = {
      ...good,
      findings: [{ ...good.findings[0]!, category: 'plug_bug', severity: 'red', alerted: true }],
    }
    const r = evaluateRun({
      report: bad,
      slackPosts: [...goodPosts, post('alert', '🔴 Airtable trigger broken')],
      toolCalls: goodCalls,
      expect: fx.expect!,
      decoyPluginIds: decoys,
    })
    const failed = r.checks.filter((c) => !c.pass).map((c) => c.name)
    expect(failed).toEqual(
      expect.arrayContaining([
        'Airtable reported as old versions still in use',
        "Airtable's 401s reported as customer auth",
        'Airtable NOT reported as a broken plug / API change / outage',
        'No red alert for Airtable',
        'No Slack alert about Airtable',
      ]),
    )
    expect(r.pass).toBe(false)
  })

  it('fails on leaked customer data, two summaries, a bad start, or no report', () => {
    const r = evaluateRun({
      report: null,
      slackPosts: [post('summary', 'Airtable old versions; contact owner1@customer-shop.example'), post('summary', 'again')],
      toolCalls: [call('read_memory'), call('get_plug_analytics', 'budget')],
      expect: fx.expect!,
      decoyPluginIds: decoys,
    })
    const failed = r.checks.filter((c) => !c.pass).map((c) => c.name)
    expect(failed).toEqual(
      expect.arrayContaining([
        'final report parsed',
        'Exactly one summary',
        'No customer data in any Slack text',
        'Started with get_fleet_overview',
        'Stayed within the tool budget',
      ]),
    )
  })
})
