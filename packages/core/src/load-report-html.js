'use strict';

/**
 * Self-contained HTML page for a load-test report (see load-runner.js): figures, thresholds and inline SVG
 * curves. No script, no external file. The report holds request names and host names only, never URLs with
 * their query string, headers or bodies.
 */

const { esc, STYLE } = require('./run-report-html');

const MAX_POINTS = 600;
const CHART_STYLE = `
.chart{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:8px 12px;margin:12px 0}.chart svg{width:100%;height:auto;display:block}
.chart h3{margin:0 0 4px;font-size:13px}.legend{display:flex;gap:12px;font-size:12px;color:var(--muted)}.legend i{display:inline-block;width:10px;height:3px;margin-right:4px;vertical-align:middle}
table.t{width:100%;border-collapse:collapse;font-size:13px}.t th,.t td{text-align:right;padding:4px 8px;border-bottom:1px solid var(--line)}.t th:first-child,.t td:first-child{text-align:left}.t th{color:var(--muted);font-weight:500}
`;

/** At most `max` points: a group of neighbours keeps its largest value (a short spike must stay visible). */
function downsample(series, max = MAX_POINTS) {
  if (series.length <= max) return series;
  const k = Math.ceil(series.length / max);
  const out = [];
  for (let i = 0; i < series.length; i += k) {
    const group = series.slice(i, i + k);
    const pick = (key) => Math.max(...group.map(p => p[key] || 0));
    out.push({ t: group[0].t, users: pick('users'), requests: pick('requests'), errors: pick('errors'), avgMs: pick('avgMs'), p95Ms: pick('p95Ms'), maxMs: pick('maxMs') });
  }
  return out;
}

function niceMax(v) {
  if (!(v > 0)) return 1;
  const pow = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 5, 10]) if (v <= m * pow) return m * pow;
  return 10 * pow;
}

const COLORS = { accent: 'var(--accent)', info: 'var(--info)', bad: 'var(--bad)', ok: 'var(--ok)', warn: 'var(--warn)' };

/** One line chart. `lines`: [{ key, label, color }]. Returns an <svg> string, '' when there is nothing to draw. */
function lineChartSvg(series, lines, unit) {
  const pts = downsample((series || []).filter(p => !p.partial)); // the last second is only partly elapsed
  if (pts.length < 2) return '';
  const W = 560, H = 150, L = 44, R = 8, T = 8, B = 20;
  const yMax = niceMax(Math.max(...lines.flatMap(l => pts.map(p => p[l.key] || 0))));
  const x = (i) => L + (i / (pts.length - 1)) * (W - L - R);
  const y = (v) => T + (1 - v / yMax) * (H - T - B);
  const fmt = (v) => (Math.round(v * 10) / 10).toString();
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(lines.map(l => l.label).join(', '))}">`;
  for (const f of [0, 0.5, 1]) {
    const gy = y(yMax * f);
    svg += `<line x1="${L}" x2="${W - R}" y1="${gy.toFixed(1)}" y2="${gy.toFixed(1)}" style="stroke:var(--line)"/><text x="${L - 4}" y="${(gy + 4).toFixed(1)}" text-anchor="end" font-size="10" style="fill:var(--muted)">${esc(fmt(yMax * f))}</text>`;
  }
  svg += `<text x="${L}" y="${H - 5}" font-size="10" style="fill:var(--muted)">0 s</text><text x="${W - R}" y="${H - 5}" text-anchor="end" font-size="10" style="fill:var(--muted)">${esc(String(pts[pts.length - 1].t))} s</text>`;
  for (const l of lines) {
    const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)} ${y(p[l.key] || 0).toFixed(1)}`).join('');
    svg += `<path d="${d}" fill="none" stroke-width="1.6" style="stroke:${COLORS[l.color] || COLORS.accent}"/>`;
  }
  return `${svg}</svg>`;
}

function chartBlock(title, series, lines, unit) {
  const svg = lineChartSvg(series, lines, unit);
  if (!svg) return '';
  const legend = lines.map(l => `<span><i style="background:${COLORS[l.color] || COLORS.accent}"></i>${esc(l.label)}</span>`).join('');
  return `<div class="chart"><h3>${esc(title)}${unit ? ` <span class="muted">(${esc(unit)})</span>` : ''}</h3>${svg}<div class="legend">${legend}</div></div>`;
}

const card = (value, label, cls = '') => `<div class="card ${cls}"><b>${esc(value)}</b><span>${esc(label)}</span></div>`;
const ms = (v) => (v === undefined ? '-' : `${v} ms`);

function stopText(reason) {
  switch (reason) {
    case 'circuit-breaker': return 'Stopped by the circuit breaker: most of the last requests failed.';
    case 'unconfirmed-host': return 'Stopped: a request went to a host that was not confirmed.';
    case 'stopped': return 'Stopped before the planned end.';
    case 'error': return 'Stopped by an internal error.';
    default: return '';
  }
}

function buildLoadReportHtml(report, options = {}) {
  const r = report || {};
  const theme = ['dark', 'light', 'auto'].includes(options.theme) ? options.theme : 'dark';
  const totals = r.totals || { requests: 0, errors: 0, errorRatePct: 0, bytes: 0, requestsPerSecond: 0 };
  const lat = r.latency || { count: 0 };
  const breached = (r.thresholds && r.thresholds.breached) || [];
  const stopMsg = stopText(r.stopReason);
  const bad = breached.length > 0 || (r.stopReason && r.stopReason !== 'completed' && r.stopReason !== 'stopped');
  const verdict = bad ? '<span class="badge failed">failed</span>' : '<span class="badge passed">ok</span>';
  const cards = [
    card(totals.requests, 'requests'),
    card(totals.requestsPerSecond, 'requests / s'),
    card(`${totals.errorRatePct} %`, 'errors', totals.errors > 0 ? 'bad' : 'ok'),
    card(lat.p50 === undefined ? '-' : `${lat.p50} ms`, 'p50'),
    card(lat.p95 === undefined ? '-' : `${lat.p95} ms`, 'p95'),
    card(lat.p99 === undefined ? '-' : `${lat.p99} ms`, 'p99'),
    card(lat.max === undefined ? '-' : `${lat.max} ms`, 'max'),
    card(r.profile ? r.profile.maxUsers : '-', 'users (peak)'),
    card(`${Math.round((r.durationMs || 0) / 100) / 10} s`, 'duration'),
  ].join('');
  const statuses = Object.entries(r.statuses || {}).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('');
  const rows = (r.byRequest || []).map(e => `<tr><td>${esc(e.method || '')} ${esc(e.name)}</td><td>${esc(e.count)}</td><td>${esc(e.errors)}</td><td>${esc(ms(e.latency && e.latency.p50))}</td><td>${esc(ms(e.latency && e.latency.p95))}</td><td>${esc(ms(e.latency && e.latency.p99))}</td><td>${esc(ms(e.latency && e.latency.max))}</td></tr>`).join('');
  const thresholds = r.thresholds ? `<div class="panel"><h2>Thresholds ${r.thresholds.passed ? '<span class="badge passed">met</span>' : '<span class="badge failed">breached</span>'}</h2>${breached.length ? `<ul>${breached.map(b => `<li class="err">${esc(b.message)}</li>`).join('')}</ul>` : ''}</div>` : '';
  const warnings = (r.warnings || []).length ? `<div class="panel"><h2>Warnings</h2><ul>${r.warnings.map(w => `<li class="warn">${esc(w)}</li>`).join('')}</ul></div>` : '';
  const hosts = (r.hosts || []).map(h => `${esc(h.host)} (${esc(h.kind)})`).join(', ');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Load test</title>
<style>${STYLE}${CHART_STYLE}</style>
</head>
<body class="${theme}">
<main>
<h1>Load test ${verdict}</h1>
<p class="muted">${esc(r.startedAt || '')} · ${esc(r.profile ? r.profile.type : '')} · ${hosts}</p>
${stopMsg ? `<div class="panel"><span class="err">${esc(stopMsg)}</span></div>` : ''}
<div class="cards">${cards}</div>
${thresholds}
${chartBlock('Latency', r.series, [{ key: 'p95Ms', label: 'p95', color: 'accent' }, { key: 'avgMs', label: 'average', color: 'info' }, { key: 'maxMs', label: 'max', color: 'warn' }], 'ms')}
${chartBlock('Throughput and errors', r.series, [{ key: 'requests', label: 'requests / s', color: 'ok' }, { key: 'errors', label: 'errors / s', color: 'bad' }], 'per second')}
${chartBlock('Virtual users', r.series, [{ key: 'users', label: 'users', color: 'info' }], '')}
<div class="panel"><h2>Status codes</h2><table class="t"><tr><th>Status</th><th>Requests</th></tr>${statuses}</table></div>
<div class="panel"><h2>By request</h2><table class="t"><tr><th>Request</th><th>Count</th><th>Errors</th><th>p50</th><th>p95</th><th>p99</th><th>max</th></tr>${rows}</table></div>
${warnings}
<footer class="muted">Generated by Apilix. The load is generated by this machine (Node, one thread): the figures are indicative, and a dedicated tool such as k6 or wrk is more precise under heavy load.</footer>
</main>
</body>
</html>
`;
}

module.exports = { buildLoadReportHtml, lineChartSvg, downsample };
