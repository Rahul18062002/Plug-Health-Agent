/** Tiny server-side HTML helpers. Everything interpolated goes through `esc`. */

export function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Marks a string as already-safe HTML. */
export class Html {
  constructor(readonly value: string) {}
  toString() {
    return this.value
  }
}

export function html(strings: TemplateStringsArray, ...values: unknown[]): Html {
  let out = ''
  strings.forEach((s, i) => {
    out += s
    if (i < values.length) {
      const v = values[i]
      if (v instanceof Html) out += v.value
      else if (Array.isArray(v)) out += v.map((x) => (x instanceof Html ? x.value : esc(x))).join('')
      else out += esc(v)
    }
  })
  return new Html(out)
}

const STYLE = `
:root { color-scheme: light; --surface-1:#ffffff; --surface-2:#f6f6f4; --border:#e2e2de; --text-primary:#191919; --text-secondary:#666666;
  --series-1:#257de0; --series-2:#f47230; --series-3:#00b894; --series-4:#f2a600; --series-other:#9a9a9a;
  --red:#d03b3b; --orange:#c76b12; --white-dot:#8a8a8a; --good:#11803a; --grid:#ececea; }
@media (prefers-color-scheme: dark) { :root { color-scheme: dark; --surface-1:#191919; --surface-2:#222221; --border:#333331; --text-primary:#efefef; --text-secondary:#9c9c9c;
  --series-1:#338ced; --series-2:#e76624; --series-3:#00a888; --series-4:#d28e05; --series-other:#7a7a7a;
  --red:#eb6263; --orange:#e3893a; --white-dot:#9c9c9c; --good:#3fb768; --grid:#2a2a28; } }
* { box-sizing: border-box; }
main a { color: var(--text-primary); text-decoration: underline; text-decoration-color: var(--border); text-underline-offset: 3px; } main a:hover { text-decoration-color: var(--text-secondary); }
body { margin: 0; font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; background: var(--surface-2); color: var(--text-primary); }
header { display:flex; gap:24px; align-items:baseline; padding:14px 28px; background: var(--surface-1); border-bottom:1px solid var(--border); }
header b { font-size:15px; } header a { color: var(--text-secondary); text-decoration:none; } header a:hover { color: var(--text-primary); }
main { max-width: 1180px; margin: 0 auto; padding: 24px 28px 64px; }
h1 { font-size: 20px; margin: 0 0 4px; } h2 { font-size: 15px; margin: 28px 0 10px; }
.muted { color: var(--text-secondary); }
.card { background: var(--surface-1); border:1px solid var(--border); border-radius: 8px; padding: 16px 18px; }
.tiles { display:grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
.tile .n { font-size: 26px; font-weight: 600; font-variant-numeric: tabular-nums; } .tile .l { color: var(--text-secondary); font-size: 12.5px; }
table { width:100%; border-collapse: collapse; background: var(--surface-1); border:1px solid var(--border); border-radius:8px; overflow:hidden; }
th, td { text-align:left; padding: 7px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
th { font-weight: 600; font-size: 12.5px; color: var(--text-secondary); background: var(--surface-1); cursor: default; }
th[data-sort] { cursor: pointer; } th[data-sort]:hover { color: var(--text-primary); }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
tr:last-child td { border-bottom: 0; }
code, .mono { font: 12.5px ui-monospace, SFMono-Regular, Menlo, monospace; }
.sev { display:inline-flex; align-items:center; gap:6px; } .dot { width:9px; height:9px; border-radius:50%; display:inline-block; }
.dot.red { background: var(--red); } .dot.orange { background: var(--orange); } .dot.white { background: var(--surface-1); border: 1.5px solid var(--white-dot); }
.status { font-weight:600; } .status.completed, .status.completed_no_report { color: var(--good); } .status.incomplete, .status.failed { color: var(--red); } .status.running { color: var(--series-1); }
pre { white-space: pre-wrap; margin: 0; font: 12.5px ui-monospace, Menlo, monospace; }
button, select, input { font: inherit; padding: 6px 12px; border-radius: 6px; border: 1px solid var(--border); background: var(--surface-1); color: var(--text-primary); }
button.primary { background: var(--series-1); border-color: var(--series-1); color: #fff; cursor: pointer; }
.chart-wrap { position: relative; } .tip { position:absolute; pointer-events:none; background: var(--surface-1); border:1px solid var(--border); border-radius:6px; padding:6px 8px; font-size:12.5px; box-shadow: 0 2px 8px rgba(0,0,0,.12); display:none; white-space:nowrap; }
.legend { display:flex; gap:16px; flex-wrap:wrap; margin: 6px 0 10px; font-size: 12.5px; } .legend i { display:inline-block; width:14px; height:2px; vertical-align: middle; margin-right:6px; }
details summary { cursor: pointer; color: var(--text-secondary); }
`

const SORT_SCRIPT = `
document.querySelectorAll('table[data-sortable]').forEach(function (t) {
  t.querySelectorAll('th[data-sort]').forEach(function (th, i) {
    th.addEventListener('click', function () {
      var body = t.tBodies[0]; var rows = Array.prototype.slice.call(body.rows);
      var idx = Array.prototype.indexOf.call(th.parentNode.children, th);
      var dir = th.dataset.dir === 'asc' ? 'desc' : 'asc'; th.dataset.dir = dir;
      var num = th.dataset.sort === 'num';
      rows.sort(function (a, b) {
        var x = a.cells[idx].dataset.v || a.cells[idx].textContent, y = b.cells[idx].dataset.v || b.cells[idx].textContent;
        var c = num ? (parseFloat(x) || 0) - (parseFloat(y) || 0) : x.localeCompare(y);
        return dir === 'asc' ? c : -c;
      });
      rows.forEach(function (r) { body.appendChild(r); });
    });
  });
});`

export function page(title: string, body: Html, extraScript = ''): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Plug Health</title><style>${STYLE}</style></head><body>
<header><b>Plug Health</b><a href="/">Overview</a><a href="/runs">Runs</a><a href="/memory">Memory</a><a href="/schedule">Schedule</a><a href="/connect-slack">Slack</a></header>
<main>${body.value}</main><script>${SORT_SCRIPT}${extraScript}</script></body></html>`
}

export function sevBadge(sev: string): Html {
  const label = sev === 'red' ? 'Act now' : sev === 'orange' ? 'Watch' : 'Customer-side'
  return html`<span class="sev"><span class="dot ${sev}"></span>${label}</span>`
}
