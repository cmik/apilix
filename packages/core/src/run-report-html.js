'use strict';

// Self-contained HTML report of a run (the JSON report of `apilix run --reporter json`, or anything with
// the same shape: `summary`, `iterations[].results[]`, optional `budgets`, `config`, `errors`).
//
// Pure functions, no Node API, so the CLI and the client share them.
// - No script and no external resource: filters are CSS-only (radio inputs), a restrictive CSP is embedded.
// - Every dynamic string goes through esc(); bodies are shown as text, never interpreted.
// - Credentials are masked unless `includeCredentials` is true (headers, URLs, bodies, logs, messages).
// - Deterministic: the output only depends on the report.

const redact = require('./docs/doc-redact');
const { isResultFailed } = require('./rerun-select');

/** Bodies longer than this are cut in the report (the JSON report keeps them whole). */
const MAX_BODY_CHARS = 20000;

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function fmtMs(ms) {
  const n = num(ms);
  if (n === undefined) return '–';
  if (n >= 10000) return `${(n / 1000).toFixed(1)} s`;
  return `${Math.round(n)} ms`;
}

function fmtSize(bytes) {
  const n = num(bytes);
  if (n === undefined) return '–';
  if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function asText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

// ─── Masking ─────────────────────────────────────────────────────────────────

// `name=value` / `name: value` inside a sentence. Names that are common English words
// ("code", "key"...) are left alone, or every "status code: 500" would be masked.
// Everything is bounded and a match can only start at the beginning of a name (lookbehind), so the scan is linear.
const NAMED_VALUE = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{1,64})([ \t]{0,3}[=:][ \t]{0,3})("[^"\n]{0,500}"|'[^'\n]{0,500}'|[^\s,;&"']{1,500})/g;
const NOISY_NAMES = new Set(['code', 'key', 'pin', 'sig', 'auth']);

/** A text that may hold a credential (message, log line). */
function maskText(text, include) {
  if (include || !text) return text;
  const scrubbed = redact.redactBodyText(redact.redactUrlsInText(String(text), false), false);
  return scrubbed.replace(NAMED_VALUE, (m, name, sep, value) => {
    if (NOISY_NAMES.has(name.toLowerCase()) || !redact.isSensitiveKey(name) || value === redact.REDACTED || redact.isVarRefOnly(value)) return m;
    return `${name}${sep}${redact.REDACTED}`;
  });
}

function maskHeaders(headers, include) {
  if (!headers || typeof headers !== 'object') return headers;
  if (Array.isArray(headers)) {
    return headers.map(h => (h && typeof h === 'object'
      ? { ...h, value: redact.redactHeaderValue(h.key || h.name, h.value, include) }
      : h));
  }
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = redact.redactHeaderValue(name, Array.isArray(value) ? value.join(', ') : value, include);
  }
  return out;
}

/**
 * Mask a structured value (script log arguments, data rows): a string goes through maskText, and the
 * value of a key that names a credential is replaced whatever it holds.
 */
function maskDeep(value, include, depth = 0) {
  if (include || value === null || value === undefined || depth > 8) return value;
  if (typeof value === 'string') return maskText(value, false);
  if (Array.isArray(value)) return value.map(v => maskDeep(v, false, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redact.isSensitiveKey(k) && !NOISY_NAMES.has(k.toLowerCase()) && v !== null && typeof v !== 'object'
        ? redact.redactValue(v, false)
        : maskDeep(v, false, depth + 1);
    }
    return out;
  }
  return value;
}

function maskTest(test, include) {
  if (!test || typeof test !== 'object') return test;
  return { ...test, error: test.error ? maskText(test.error, include) : test.error };
}

function maskResult(result, include) {
  if (!result || typeof result !== 'object') return result;
  const child = (c) => (c && c.result ? { ...c, result: maskResult(c.result, include) } : c);
  return {
    ...result,
    url: typeof result.url === 'string' ? redact.redactUrl(result.url, include) : result.url,
    resolvedUrl: typeof result.resolvedUrl === 'string' ? redact.redactUrl(result.resolvedUrl, include) : result.resolvedUrl,
    initialUrl: typeof result.initialUrl === 'string' ? redact.redactUrl(result.initialUrl, include) : result.initialUrl,
    requestHeaders: maskHeaders(result.requestHeaders, include),
    headers: maskHeaders(result.headers, include),
    requestBody: typeof result.requestBody === 'string' ? redact.redactBodyText(result.requestBody, include) : result.requestBody,
    body: typeof result.body === 'string' ? redact.redactBodyText(result.body, include) : result.body,
    error: result.error ? maskText(result.error, include) : result.error,
    testResults: Array.isArray(result.testResults) ? result.testResults.map(t => maskTest(t, include)) : result.testResults,
    scriptLogs: Array.isArray(result.scriptLogs) ? result.scriptLogs.map(l => maskDeep(l, include)) : result.scriptLogs,
    warnings: Array.isArray(result.warnings) ? result.warnings.map(w => maskText(w, include)) : result.warnings,
    preChildRequests: Array.isArray(result.preChildRequests) ? result.preChildRequests.map(child) : result.preChildRequests,
    testChildRequests: Array.isArray(result.testChildRequests) ? result.testChildRequests.map(child) : result.testChildRequests,
  };
}

/** A copy of a run report with the credentials masked (identity-safe: the input is not modified). */
function redactReport(report, includeCredentials) {
  if (includeCredentials || !report || typeof report !== 'object') return report;
  return {
    ...report,
    errors: Array.isArray(report.errors) ? report.errors.map(e => maskText(e, false)) : report.errors,
    iterations: Array.isArray(report.iterations)
      ? report.iterations.map(it => ({ ...it, dataRow: maskDeep(it.dataRow, false), results: Array.isArray(it.results) ? it.results.map(r => maskResult(r, false)) : it.results }))
      : report.iterations,
  };
}

// ─── Rendering ───────────────────────────────────────────────────────────────

function testsOf(result) {
  return Array.isArray(result.testResults) ? result.testResults.filter(t => t && typeof t === 'object') : [];
}

function resultState(result) {
  const failed = isResultFailed(result);
  const retried = (num(result.retryAttempts) || 0) > 0;
  const skipped = result.skipped === true;
  const budget = testsOf(result).some(t => t.budget && t.passed === false);
  return { failed, retried, skipped, budget, passed: !failed && !skipped };
}

function badge(label, kind) {
  return `<span class="badge ${kind}">${esc(label)}</span>`;
}

function headersTable(headers) {
  const rows = Array.isArray(headers)
    ? headers.map(h => [h && (h.key || h.name), h && h.value])
    : Object.entries(headers || {});
  if (rows.length === 0) return '';
  return `<table class="kv"><tbody>${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(Array.isArray(v) ? v.join(', ') : v)}</td></tr>`).join('')}</tbody></table>`;
}

function bodyBlock(text) {
  const s = asText(text);
  if (!s) return '<p class="muted">(empty)</p>';
  if (s.length <= MAX_BODY_CHARS) return `<pre>${esc(s)}</pre>`;
  return `<pre>${esc(s.slice(0, MAX_BODY_CHARS))}</pre><p class="muted">Cut after ${MAX_BODY_CHARS} of ${s.length} characters. The JSON report has the whole body.</p>`;
}

function testsTable(tests) {
  if (tests.length === 0) return '';
  const rows = tests.map(t => {
    const state = t.skipped ? 'skipped' : t.passed === true ? 'passed' : t.passed === false ? 'failed' : 'skipped';
    const tags = [t.budget ? badge('budget', 'warn') : '', t.schemaSeverity === 'warn' ? badge('schema warning', 'warn') : ''].join('');
    return `<tr class="t-${state}"><td>${badge(state, state)}</td><td>${esc(t.name)} ${tags}</td><td>${esc(t.error || '')}</td></tr>`;
  });
  return `<table class="tests"><thead><tr><th>Result</th><th>Test</th><th>Message</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
}

/** One script log entry: a string, `{ level, args }` (what the runner stores), or `{ message }`. */
function logLine(entry) {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object') {
    if (Array.isArray(entry.args)) return `${entry.level ? `[${entry.level}] ` : ''}${entry.args.map(asText).join(' ')}`;
    if (entry.message !== undefined) return asText(entry.message);
  }
  return asText(entry);
}

/** Child requests under a result: its pre-request script's first, then its test script's. */
function childrenOf(result) {
  return [
    ...((result && result.preChildRequests) || []).map(c => ['pre-request', c]),
    ...((result && result.testChildRequests) || []).map(c => ['test', c]),
  ];
}

/** How many requests were launched under a result, at any depth. */
function countChildren(result, depth = 0) {
  if (depth > 200) return 0;
  return childrenOf(result).reduce((n, [, c]) => n + 1 + countChildren(c && c.result, depth + 1), 0);
}

function renderChild(child, depth = 0) {
  const r = child.result || {};
  const state = resultState(r);
  const nested = depth < 200 ? childrenOf(r) : [];
  return `<li>${badge(state.failed ? 'failed' : 'passed', state.failed ? 'failed' : 'passed')} <code>${esc(child.method || r.method || '')}</code> ${esc(child.name || r.name || '')}`
    + ` <span class="muted">${esc(r.status ?? '')} · ${esc(fmtMs(r.responseTime))}</span>${r.error ? ` <span class="err">${esc(r.error)}</span>` : ''}`
    + `${testsTable(testsOf(r))}`
    + (nested.length ? `<ul class="children">${nested.map(([when, c]) => renderChild({ ...c, name: `${c.name || ''} (${when})` }, depth + 1)).join('')}</ul>` : '')
    + '</li>';
}

function renderResult(result, maxTime) {
  const st = resultState(result);
  const classes = ['req', st.failed ? 'is-failed' : st.skipped ? 'is-skipped' : 'is-passed'];
  if (st.retried) classes.push('is-retried');
  if (st.budget) classes.push('is-budget');
  const time = num(result.responseTime);
  const pct = time !== undefined && maxTime > 0 ? Math.max(1, Math.round((time / maxTime) * 100)) : 0;
  const tests = testsOf(result);
  const failedTests = tests.filter(t => t.passed === false).length;
  const tags = [
    st.failed ? badge('failed', 'failed') : st.skipped ? badge('skipped', 'skipped') : badge('passed', 'passed'),
    st.retried ? badge(`retried ×${result.retryAttempts}`, 'warn') : '',
    st.budget ? badge('over budget', 'warn') : '',
    result.protocol && result.protocol !== 'http' ? badge(result.protocol, 'info') : '',
  ].join(' ');
  const shownUrl = result.resolvedUrl || result.url || '';

  const children = childrenOf(result);

  const parts = [];
  parts.push(`<section><h4>Request</h4><p><code>${esc(result.method || '')}</code> ${esc(shownUrl)}</p>`
    + (result.initialUrl && result.initialUrl !== shownUrl ? `<p class="muted">Sent first to ${esc(result.initialUrl)} (redirected)</p>` : '')
    + headersTable(result.requestHeaders)
    + (result.requestBody ? bodyBlock(result.requestBody) : '')
    + '</section>');
  parts.push(`<section><h4>Response</h4><p>${esc(result.status ?? '–')} ${esc(result.statusText || '')} · ${esc(fmtMs(result.responseTime))} · ${esc(fmtSize(result.size))}</p>`
    + headersTable(result.headers)
    + bodyBlock(result.body)
    + '</section>');
  if (tests.length) parts.push(`<section><h4>Tests (${tests.length - failedTests}/${tests.length} passed)</h4>${testsTable(tests)}</section>`);
  if (result.error) parts.push(`<section><h4>Error</h4><pre class="err">${esc(result.error)}</pre></section>`);
  if (Array.isArray(result.warnings) && result.warnings.length) {
    parts.push(`<section><h4>Warnings</h4><ul>${result.warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul></section>`);
  }
  if (Array.isArray(result.scriptLogs) && result.scriptLogs.length) {
    parts.push(`<section><h4>Script logs</h4><pre>${esc(result.scriptLogs.map(logLine).join('\n'))}</pre></section>`);
  }
  if (children.length) {
    parts.push(`<section><h4>Child requests (${countChildren(result)})</h4><ul class="children">${children.map(([when, c]) => renderChild({ ...c, name: `${c.name || ''} (${when})` })).join('')}</ul></section>`);
  }

  return `<details class="${classes.join(' ')}"><summary>`
    + `<span class="method">${esc(result.method || '')}</span>`
    + `<span class="name">${esc(result.name || '')}</span>`
    + `<span class="tags">${tags}</span>`
    + `<span class="code">${esc(result.status ?? (result.error ? 'ERR' : ''))}</span>`
    + `<span class="time">${esc(fmtMs(result.responseTime))}</span>`
    + `<span class="bar"><i style="width:${pct}%"></i></span>`
    + `</summary><div class="body">${parts.join('')}</div></details>`;
}

function statCard(label, value, kind) {
  return `<div class="card ${kind || ''}"><b>${esc(value)}</b><span>${esc(label)}</span></div>`;
}

function renderBudgets(budgets) {
  if (!budgets || typeof budgets !== 'object') return '';
  const lines = [];
  if (budgets.maxMs !== undefined) {
    const n = (budgets.maxBreaches || []).length;
    lines.push(`<li>Max response time ${esc(budgets.maxMs)} ms: ${n === 0 ? badge('respected', 'passed') : badge(`${n} above`, 'failed')}</li>`);
    for (const b of budgets.maxBreaches || []) {
      lines.push(`<li class="sub">Iteration ${esc(b.iteration)} · ${esc(b.method || '')} ${esc(b.name)}: ${esc(fmtMs(b.responseTime))}</li>`);
    }
  }
  if (budgets.p95Ms !== undefined) {
    lines.push(`<li>p95 ${esc(budgets.p95Ms)} ms: measured ${esc(budgets.p95ValueMs === undefined ? 'n/a' : fmtMs(budgets.p95ValueMs))} ${budgets.p95Breached ? badge('exceeded', 'failed') : badge('respected', 'passed')}</li>`);
  }
  if (!lines.length) return '';
  return `<section class="panel"><h2>Performance budgets</h2><ul>${lines.join('')}</ul></section>`;
}

/** Unstable requests over several runs (see run-flaky.js). Shown only when the analysis had enough runs. */
function renderFlaky(flaky) {
  if (!flaky || typeof flaky !== 'object' || !Array.isArray(flaky.items)) return '';
  if (num(flaky.runs) === undefined || flaky.runs < (num(flaky.minRuns) || 0)) return '';
  const unstable = flaky.items.filter(i => i && (i.status === 'flaky' || i.status === 'regressed' || i.status === 'stable-fail'));
  const label = { flaky: 'flaky', regressed: 'regressed', 'stable-fail': 'always fails' };
  const pct = (r) => `${Math.round((num(r) || 0) * 100)}%`;
  const rows = unstable.map(i => {
    const tests = (Array.isArray(i.tests) ? i.tests : []).map(t => `<li class="sub">${esc(t.name)}: failed ${esc(t.failures)}/${esc(t.observations)} (${pct(t.failRate)})</li>`).join('');
    return `<li>${badge(label[i.status], i.status === 'flaky' ? 'warn' : 'failed')} <code>${esc(i.method || '')}</code> ${esc(i.name)} `
      + `<span class="muted">failed ${esc(i.failures)}/${esc(i.observations)} (${pct(i.failRate)})${i.retriedPasses ? `, passed only after a retry ${esc(i.retriedPasses)}×` : ''}</span>${tests ? `<ul>${tests}</ul>` : ''}</li>`;
  });
  return `<section class="panel"><h2>Unstable requests over ${esc(flaky.runs)} runs</h2>`
    + (rows.length ? `<ul>${rows.join('')}</ul>` : '<p class="muted">No unstable request.</p>')
    + '</section>';
}

function renderConfig(config) {
  if (!config || typeof config !== 'object') return '';
  const rows = Object.entries(config)
    .filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0))
    .map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(Array.isArray(v) ? v.join(', ') : typeof v === 'object' ? asText(v) : v)}</td></tr>`);
  if (!rows.length) return '';
  return `<details class="panel"><summary><h2>Run configuration</h2></summary><table class="kv"><tbody>${rows.join('')}</tbody></table></details>`;
}

const STYLE = `
:root{--bg:#0f1115;--fg:#e6e8ec;--muted:#8b93a1;--card:#171a21;--line:#262b36;--accent:#f97316;--ok:#22c55e;--bad:#ef4444;--warn:#eab308;--info:#60a5fa}
.light{--bg:#fff;--fg:#1a1d24;--muted:#5d6675;--card:#f4f5f7;--line:#dde0e6;--accent:#ea580c;--ok:#15803d;--bad:#b91c1c;--warn:#a16207;--info:#1d4ed8}
@media(prefers-color-scheme:light){.auto{--bg:#fff;--fg:#1a1d24;--muted:#5d6675;--card:#f4f5f7;--line:#dde0e6;--accent:#ea580c;--ok:#15803d;--bad:#b91c1c;--warn:#a16207;--info:#1d4ed8}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,sans-serif}
main{max-width:1100px;margin:0 auto;padding:24px 16px 64px}h1{margin:0 0 4px;font-size:22px}h2{font-size:15px;margin:0}h4{margin:12px 0 4px;font-size:12px;text-transform:uppercase;color:var(--muted)}
.muted{color:var(--muted)}.err{color:var(--bad)}code,pre{font-family:ui-monospace,Menlo,monospace;font-size:12px}
pre{background:var(--card);border:1px solid var(--line);border-radius:6px;padding:8px;overflow:auto;max-height:320px;white-space:pre-wrap;word-break:break-word}
.cards{display:flex;flex-wrap:wrap;gap:8px;margin:16px 0}.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:8px 14px;min-width:96px}
.card b{display:block;font-size:20px}.card span{color:var(--muted);font-size:12px}.card.bad b{color:var(--bad)}.card.ok b{color:var(--ok)}
.panel{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 14px;margin:12px 0}.panel ul{margin:8px 0 0;padding-left:18px}.panel .sub{list-style:none;color:var(--muted)}
.badge{display:inline-block;border-radius:999px;padding:0 8px;font-size:11px;border:1px solid currentColor}
.passed{color:var(--ok)}.failed{color:var(--bad)}.skipped{color:var(--muted)}.warn{color:var(--warn)}.info{color:var(--info)}
.flt{position:absolute;opacity:0;pointer-events:none}.tabs{display:flex;flex-wrap:wrap;gap:6px;margin:16px 0 8px}
.tabs label{cursor:pointer;border:1px solid var(--line);border-radius:6px;padding:2px 10px;background:var(--card)}
#f-all:checked~.tabs [for=f-all],#f-failed:checked~.tabs [for=f-failed],#f-retried:checked~.tabs [for=f-retried],#f-budget:checked~.tabs [for=f-budget],#f-skipped:checked~.tabs [for=f-skipped]{border-color:var(--accent);color:var(--accent)}
#f-failed:checked~.list .req:not(.is-failed),#f-retried:checked~.list .req:not(.is-retried),#f-budget:checked~.list .req:not(.is-budget),#f-skipped:checked~.list .req:not(.is-skipped){display:none}
.iter{margin:18px 0 6px;font-size:13px;color:var(--muted)}
.req{border:1px solid var(--line);border-radius:8px;margin:4px 0;background:var(--card)}.req>summary{display:grid;grid-template-columns:64px 1fr auto 52px 72px 120px;gap:8px;align-items:center;padding:6px 10px;cursor:pointer}
.req.is-failed{border-left:3px solid var(--bad)}.req.is-passed{border-left:3px solid var(--ok)}.req.is-skipped{border-left:3px solid var(--muted)}
.method{font:600 11px ui-monospace,monospace;color:var(--accent)}.name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.time,.code{text-align:right;font-variant-numeric:tabular-nums}
.bar{background:var(--line);height:6px;border-radius:3px;overflow:hidden}.bar i{display:block;height:100%;background:var(--accent)}
.body{padding:0 12px 12px;border-top:1px solid var(--line)}table{border-collapse:collapse;width:100%;margin:4px 0}th,td{text-align:left;padding:3px 8px;border-bottom:1px solid var(--line);vertical-align:top;word-break:break-word}
.kv th{width:30%;color:var(--muted);font-weight:500}.children{padding-left:18px}.empty{padding:24px;text-align:center;color:var(--muted)}
details.panel>summary{cursor:pointer;list-style:none}footer{margin-top:32px;color:var(--muted);font-size:12px}
@media(max-width:700px){.req>summary{grid-template-columns:48px 1fr 48px 64px}.tags,.bar{display:none}}
`;

/**
 * Build the HTML report.
 * options: { theme: 'dark'|'light'|'auto' (default dark), includeCredentials: boolean (default false),
 *   flaky: result of analyzeFlakiness() to add the unstable requests (optional) }
 */
function buildHtmlReport(report, options = {}) {
  const include = options.includeCredentials === true;
  const theme = ['dark', 'light', 'auto'].includes(options.theme) ? options.theme : 'dark';
  const r = redactReport(report && typeof report === 'object' ? report : {}, include);
  const summary = r.summary || {};
  const iterations = Array.isArray(r.iterations) ? r.iterations : [];
  const errors = Array.isArray(r.errors) ? r.errors : [];

  const all = [];
  for (const it of iterations) for (const res of it.results || []) all.push(res);
  const maxTime = Math.max(0, ...all.map(x => num(x.responseTime) || 0));
  const counts = { failed: 0, retried: 0, budget: 0, skipped: 0 };
  for (const res of all) {
    const st = resultState(res);
    if (st.failed) counts.failed++;
    if (st.retried) counts.retried++;
    if (st.budget) counts.budget++;
    if (st.skipped) counts.skipped++;
  }

  const title = `${r.collectionName || 'Apilix run'} – run report`;
  const verdict = (summary.failed || summary.errors || errors.length) ? badge('failed', 'failed') : badge('passed', 'passed');

  const cards = [
    statCard('requests', summary.requests ?? all.length),
    statCard('passed', summary.passed ?? 0, 'ok'),
    statCard('failed', summary.failed ?? 0, summary.failed ? 'bad' : ''),
    statCard('request errors', summary.errors ?? 0, summary.errors ? 'bad' : ''),
    statCard('skipped', summary.skipped ?? 0),
    ...(summary.schemaWarnings ? [statCard('schema warnings', summary.schemaWarnings)] : []),
    ...(summary.budgetFailed ? [statCard('budget breaches', summary.budgetFailed, 'bad')] : []),
    statCard('duration', fmtMs(r.durationMs)),
  ].join('');

  const meta = [
    r.environmentName ? `Environment: ${esc(r.environmentName)}` : '',
    r.startedAt ? `Started: ${esc(r.startedAt)}` : '',
    r.runId ? `Run: ${esc(r.runId)}` : '',
    r.stopped ? 'Stopped before the end' : '',
  ].filter(Boolean).join(' · ');

  const iterationHtml = iterations.length === 0
    ? '<p class="empty">No request was run.</p>'
    : iterations.map(it => {
      const row = it.dataRow && Object.keys(it.dataRow).length
        ? ` · data: ${esc(Object.entries(it.dataRow).map(([k, v]) => `${k}=${asText(v)}`).join(', '))}`
        : '';
      return `<div class="iter">Iteration ${esc(it.iteration)}${row}</div>${(it.results || []).map(res => renderResult(res, maxTime)).join('')}`;
    }).join('');

  const errorsHtml = errors.length
    ? `<section class="panel"><h2>Run errors</h2><ul>${errors.map(e => `<li class="err">${esc(e)}</li>`).join('')}</ul></section>`
    : '';

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>${STYLE}</style>
</head>
<body class="${theme}">
<main>
<h1>${esc(r.collectionName || 'Apilix run')} ${verdict}</h1>
<p class="muted">${meta}</p>
<div class="cards">${cards}</div>
${errorsHtml}
${renderBudgets(r.budgets)}
${renderFlaky(options.flaky)}
${renderConfig(r.config)}
<section class="results">
<input class="flt" type="radio" name="f" id="f-all" checked>
<input class="flt" type="radio" name="f" id="f-failed">
<input class="flt" type="radio" name="f" id="f-retried">
<input class="flt" type="radio" name="f" id="f-budget">
<input class="flt" type="radio" name="f" id="f-skipped">
<div class="tabs">
<label for="f-all">All (${all.length})</label>
<label for="f-failed">Failed (${counts.failed})</label>
<label for="f-retried">Retried (${counts.retried})</label>
<label for="f-budget">Over budget (${counts.budget})</label>
<label for="f-skipped">Skipped (${counts.skipped})</label>
</div>
<div class="list">${iterationHtml}</div>
</section>
<footer>Generated by Apilix${r.version ? ` ${esc(r.version)}` : ''}.${include ? '' : ' Credentials are masked.'}</footer>
</main>
</body>
</html>
`;
  return html;
}

module.exports = { buildHtmlReport, redactReport, MAX_BODY_CHARS, esc, STYLE };
