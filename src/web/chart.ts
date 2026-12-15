import type { VersionDailyRow } from '../db/db.js'
import { esc, html, Html } from './html.js'

/**
 * Daily error-rate lines per version for one plug (last 30 days), as server-side SVG. One axis (0–100 %), at most
 * four version lines in fixed categorical slots plus "other versions" folded in gray, direct labels at line ends,
 * a legend, per-point hover tooltips and a table view below.
 */

export interface Series {
  key: string
  label: string
  slot: string // CSS var name
  points: Array<{ date: string; runs: number; errors: number; rate: number | null }>
}

export function buildSeries(rows: VersionDailyRow[], dates: string[]): Series[] {
  const byVersion = new Map<string, { label: string; rows: VersionDailyRow[]; errors: number }>()
  for (const r of rows) {
    const key = `${r.version_label} · ${r.item_name}`
    const v = byVersion.get(key) ?? { label: key, rows: [], errors: 0 }
    v.rows.push(r)
    v.errors += r.errors
    byVersion.set(key, v)
  }
  // Fixed slot per version: by total errors, then by name, so a version keeps its color across reloads.
  const ranked = [...byVersion.entries()].sort((a, b) => b[1].errors - a[1].errors || a[0].localeCompare(b[0]))
  const top = ranked.slice(0, 4)
  const rest = ranked.slice(4)
  const toPoints = (rs: VersionDailyRow[]) =>
    dates.map((date) => {
      const day = rs.filter((r) => r.date === date)
      const runs = day.reduce((n, r) => n + r.runs, 0)
      const errors = day.reduce((n, r) => n + r.errors, 0)
      return { date, runs, errors, rate: runs > 0 ? errors / runs : null }
    })
  const series: Series[] = top.map(([key, v], i) => ({ key, label: v.label, slot: `--series-${i + 1}`, points: toPoints(v.rows) }))
  if (rest.length > 0) {
    series.push({
      key: 'other',
      label: `${rest.length} other version${rest.length > 1 ? 's' : ''}`,
      slot: '--series-other',
      points: toPoints(rest.flatMap(([, v]) => v.rows)),
    })
  }
  return series
}

export function errorRateChart(series: Series[], dates: string[]): Html {
  if (series.length === 0 || dates.length === 0) {
    return html`<p class="muted">No stored days yet. The agent stores a day when it calls get_plug_analytics for one day.</p>`
  }
  const W = 1100
  const H = 300
  const m = { top: 14, right: 170, bottom: 30, left: 44 }
  const iw = W - m.left - m.right
  const ih = H - m.top - m.bottom
  const x = (i: number) => m.left + (dates.length === 1 ? iw / 2 : (i / (dates.length - 1)) * iw)
  const y = (r: number) => m.top + ih - r * ih

  const grid = [0, 0.25, 0.5, 0.75, 1]
    .map(
      (t) =>
        `<line x1="${m.left}" x2="${m.left + iw}" y1="${y(t)}" y2="${y(t)}" stroke="var(--grid)" stroke-width="1"/>` +
        `<text x="${m.left - 8}" y="${y(t) + 4}" text-anchor="end" font-size="11" fill="var(--text-secondary)">${t * 100}%</text>`,
    )
    .join('')
  const step = Math.max(1, Math.ceil(dates.length / 8))
  const xTicks = dates
    .map((d, i) =>
      (i % step === 0 && dates.length - 1 - i >= step / 2) || i === dates.length - 1
        ? `<text x="${x(i)}" y="${H - 8}" text-anchor="middle" font-size="11" fill="var(--text-secondary)">${esc(d.slice(5))}</text>`
        : '',
    )
    .join('')

  const lines: string[] = []
  const labels: Array<{ y: number; text: string; slot: string }> = []
  for (const s of series) {
    const color = `var(${s.slot})`
    let d = ''
    let pen = false
    s.points.forEach((p, i) => {
      if (p.rate === null) {
        pen = false
        return
      }
      d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.rate).toFixed(1)}`
      pen = true
    })
    if (d) lines.push(`<path d="${d}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`)
    const lastIndex = s.points.map((p) => p.rate !== null).lastIndexOf(true)
    s.points.forEach((p, i) => {
      if (p.rate === null) return
      const tip = `${s.label}|${p.date}|${(p.rate * 100).toFixed(1)}% · ${p.errors}/${p.runs} failed`
      // A visible marker on the latest point only; every point keeps a larger invisible hover target.
      if (i === lastIndex)
        lines.push(`<circle cx="${x(i).toFixed(1)}" cy="${y(p.rate).toFixed(1)}" r="4.5" fill="${color}" stroke="var(--surface-1)" stroke-width="2"/>`)
      lines.push(`<circle cx="${x(i).toFixed(1)}" cy="${y(p.rate).toFixed(1)}" r="11" fill="transparent" data-tip="${esc(tip)}"/>`)
    })
    const last = [...s.points].reverse().find((p) => p.rate !== null)
    if (last && last.rate !== null) labels.push({ y: y(last.rate), text: s.label, slot: s.slot })
  }
  // Direct labels at line ends, nudged apart so they never collide.
  labels.sort((a, b) => a.y - b.y)
  for (let i = 1; i < labels.length; i++) if (labels[i]!.y - labels[i - 1]!.y < 14) labels[i]!.y = labels[i - 1]!.y + 14
  const endLabels = labels
    .map((l) => `<text x="${m.left + iw + 10}" y="${l.y + 4}" font-size="11.5" fill="var(--text-primary)">${esc(l.text.length > 26 ? `${l.text.slice(0, 25)}…` : l.text)}</text>`)
    .join('')

  const legend = series.map((s) => html`<span><i style="background: var(${s.slot})"></i>${s.label}</span>`)
  const svg = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Daily error rate per version">${grid}${xTicks}${lines.join('')}${endLabels}</svg>`

  const tableRows = series.flatMap((s) =>
    s.points
      .filter((p) => p.rate !== null)
      .map((p) => html`<tr><td>${p.date}</td><td>${s.label}</td><td class="num">${p.runs}</td><td class="num">${p.errors}</td><td class="num">${((p.rate ?? 0) * 100).toFixed(1)}%</td></tr>`),
  )
  return html`<div class="legend">${legend}</div>
<div class="chart-wrap card">${new Html(svg)}<div class="tip" id="tip"></div></div>
<details style="margin-top:10px"><summary>Table view</summary>
<table data-sortable><thead><tr><th data-sort="text">Date</th><th data-sort="text">Version</th><th data-sort="num" class="num">Runs</th><th data-sort="num" class="num">Errors</th><th data-sort="num" class="num">Error rate</th></tr></thead><tbody>${tableRows}</tbody></table></details>`
}

export const CHART_SCRIPT = `
(function () {
  var wrap = document.querySelector('.chart-wrap'); if (!wrap) return; var tip = document.getElementById('tip');
  wrap.addEventListener('mousemove', function (e) {
    var t = e.target.getAttribute && e.target.getAttribute('data-tip');
    if (!t) { tip.style.display = 'none'; return; }
    var parts = t.split('|'); tip.innerHTML = '';
    var b = document.createElement('b'); b.textContent = parts[0]; tip.appendChild(b);
    tip.appendChild(document.createElement('br')); tip.appendChild(document.createTextNode(parts[1] + ' · ' + parts[2]));
    var r = wrap.getBoundingClientRect(); tip.style.display = 'block';
    tip.style.left = Math.min(e.clientX - r.left + 12, r.width - tip.offsetWidth - 4) + 'px'; tip.style.top = (e.clientY - r.top + 12) + 'px';
  });
  wrap.addEventListener('mouseleave', function () { tip.style.display = 'none'; });
})();`
