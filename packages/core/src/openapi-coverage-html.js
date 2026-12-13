'use strict';

// Self-contained HTML page for the result of analyzeCoverage() (`apilix coverage --format html`).
//
// Pure function, no Node API. Same rules as the run report: no script, no external resource (restrictive CSP),
// every dynamic string goes through esc(), the output only depends on the analysis. The URLs of requests that match
// no operation come from the collection, so they are masked (userinfo, sensitive query values) unless
// `includeCredentials` is true.

const redact = require('./docs/doc-redact');
const { esc, STYLE } = require('./run-report-html');

const EXTRA_STYLE = `
.pct{font-size:34px;font-weight:700}.pct.ok{color:var(--ok)}.pct.warn{color:var(--warn)}.pct.bad{color:var(--bad)}
.flt{position:absolute;opacity:0;pointer-events:none}
#c-all:checked~.tabs [for=c-all],#c-missing:checked~.tabs [for=c-missing],#c-partial:checked~.tabs [for=c-partial],#c-covered:checked~.tabs [for=c-covered]{border-color:var(--accent);color:var(--accent)}
#c-missing:checked~.list tbody tr:not(.is-missing),#c-partial:checked~.list tbody tr:not(.is-partial),#c-covered:checked~.list tbody tr:not(.is-covered){display:none}
.ops td.m{font:600 11px ui-monospace,monospace;color:var(--accent);white-space:nowrap}.ops td.p{font-family:ui-monospace,Menlo,monospace;font-size:12px}
.chip{display:inline-block;border:1px solid var(--line);border-radius:4px;padding:0 6px;margin:1px 2px 1px 0;font:11px ui-monospace,monospace}
.chip.t{color:var(--ok);border-color:var(--ok)}.chip.u{color:var(--warn);border-color:var(--warn)}
tr.is-missing td:first-child{border-left:3px solid var(--bad)}tr.is-partial td:first-child{border-left:3px solid var(--warn)}tr.is-covered td:first-child{border-left:3px solid var(--ok)}
.dep{color:var(--muted);font-size:11px}
`;

/** A request name: imports often name a request after its URL, so URLs inside it are masked too. */
const nameOf = (name, include) => (include ? String(name == null ? '' : name) : redact.redactUrlsInText(String(name == null ? '' : name), false));

function card(label, value, kind) {
  return `<div class="card${kind ? ` ${kind}` : ''}"><b>${esc(value)}</b><span>${esc(label)}</span></div>`;
}

function statusChips(op) {
  const tested = new Set(op.testedStatuses || []);
  const chips = [];
  for (const code of op.documentedStatuses || []) {
    if (code === 'DEFAULT') continue;
    chips.push(`<span class="chip ${tested.has(code) ? 't' : 'u'}" title="${tested.has(code) ? 'tested' : 'never tested'}">${esc(code)}</span>`);
  }
  return chips.join('') || '<span class="muted">–</span>';
}

function opState(op) {
  if (!op.covered) return 'missing';
  return (op.untestedStatuses || []).length ? 'partial' : 'covered';
}

function opRow(op, include) {
  const state = opState(op);
  const names = (op.requests || []).map(r => esc(nameOf(r.name, include))).join(', ');
  const tags = (op.tags || []).length ? ` <span class="muted">[${esc(op.tags.join(', '))}]</span>` : '';
  return `<tr class="is-${state}"><td class="m">${esc(op.method)}</td><td class="p">${esc(op.path)}${op.deprecated ? ' <span class="dep">deprecated</span>' : ''}${tags}</td>`
    + `<td>${statusChips(op)}</td><td>${names || '<span class="muted">not covered</span>'}</td></tr>`;
}

/**
 * @param {object} analysis  result of analyzeCoverage()
 * @param {{ theme?: 'dark'|'light'|'auto', includeCredentials?: boolean, ignoreDeprecated?: boolean, minCoverage?: number }} [options]
 */
function buildCoverageHtml(analysis, options = {}) {
  const include = options.includeCredentials === true;
  const theme = ['dark', 'light', 'auto'].includes(options.theme) ? options.theme : 'dark';
  const a = analysis && typeof analysis === 'object' ? analysis : {};
  const spec = a.spec || {};
  const s = a.summary || {};
  const ops = Array.isArray(a.operations) ? a.operations : [];
  const shown = options.ignoreDeprecated ? ops.filter(o => !o.deprecated) : ops;
  const unmatched = Array.isArray(a.unmatchedRequests) ? a.unmatchedRequests : [];
  const undocumented = Array.isArray(a.undocumentedResponses) ? a.undocumentedResponses : [];

  const pct = Number.isFinite(s.coveragePct) ? s.coveragePct : 0;
  const min = Number.isFinite(options.minCoverage) ? options.minCoverage : undefined;
  const kind = min !== undefined ? ((s.covered || 0) * 100 < min * (s.operations || 0) ? 'bad' : 'ok') : (pct >= 80 ? 'ok' : pct >= 50 ? 'warn' : 'bad');

  const counts = { missing: 0, partial: 0, covered: 0 };
  for (const o of shown) counts[opState(o)]++;

  const title = `${spec.title || 'API'}${spec.version ? ` ${spec.version}` : ''} – OpenAPI coverage`;
  const cards = [
    card('operations', s.operations ?? shown.length),
    card('covered', s.covered ?? 0, 'ok'),
    card('not covered', s.uncovered ?? counts.missing, (s.uncovered ?? counts.missing) ? 'bad' : ''),
    card('responses tested', `${s.responsesTested ?? 0}/${s.responsesDocumented ?? 0}`),
    ...(unmatched.length ? [card('requests matching no operation', unmatched.length)] : []),
    ...(undocumented.length ? [card('undocumented statuses', undocumented.length, 'bad')] : []),
  ].join('');

  const table = shown.length
    ? `<table class="ops"><thead><tr><th>Method</th><th>Path</th><th>Documented responses</th><th>Requests</th></tr></thead><tbody>${shown.map(o => opRow(o, include)).join('')}</tbody></table>`
    : '<p class="empty">The specification has no operation.</p>';

  const unmatchedHtml = unmatched.length
    ? `<section class="panel"><h2>Requests that match no operation (${unmatched.length})</h2><ul>${unmatched.map(r => `<li><code>${esc(r.method)} ${esc(redact.redactUrl(r.url, include))}</code> <span class="muted">${esc(nameOf(r.name, include))}</span></li>`).join('')}</ul></section>`
    : '';
  const undocumentedHtml = undocumented.length
    ? `<section class="panel"><h2>Statuses returned by the run that the specification does not document</h2><ul>${undocumented.map(u => `<li><code>${esc(u.method)} ${esc(u.path)}</code>: ${esc(u.status)} <span class="muted">(x${esc(u.count)})</span></li>`).join('')}</ul></section>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>${STYLE}${EXTRA_STYLE}</style>
</head>
<body class="${theme}">
<main>
<h1>${esc(spec.title || 'API')} ${esc(spec.version || '')} <span class="muted">${esc(spec.format || '')}</span></h1>
<p><span class="pct ${kind}">${esc(pct)}%</span> <span class="muted">of the operations are covered${min !== undefined ? ` (required: ${esc(min)}%)` : ''}</span></p>
<div class="cards">${cards}</div>
<section>
<input class="flt" type="radio" name="c" id="c-all" checked>
<input class="flt" type="radio" name="c" id="c-missing">
<input class="flt" type="radio" name="c" id="c-partial">
<input class="flt" type="radio" name="c" id="c-covered">
<div class="tabs">
<label for="c-all">All (${shown.length})</label>
<label for="c-missing">Not covered (${counts.missing})</label>
<label for="c-partial">Responses untested (${counts.partial})</label>
<label for="c-covered">Fully covered (${counts.covered})</label>
</div>
<div class="list">${table}</div>
</section>
${unmatchedHtml}
${undocumentedHtml}
<footer>Generated by Apilix.${include ? '' : ' Credentials in URLs are masked.'}</footer>
</main>
</body>
</html>
`;
}

module.exports = { buildCoverageHtml };
