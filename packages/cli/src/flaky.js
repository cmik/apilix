'use strict';

/**
 * `apilix flaky <report.json|dir>...`: find the unstable requests and tests across several JSON reports
 * of the same collection (`apilix run --reporter json`). Kept apart from index.js, which is already very long.
 */

const { analyzeFlakiness } = require('@apilix/core');
const { parseReport } = require('./compare');

const MAX_REPORTS = 1000;

function timeOf(report) {
  const t = Date.parse(report.finishedAt || report.startedAt || '');
  return Number.isFinite(t) ? t : null;
}

/**
 * Oldest first. Reports with a date are sorted by it; the others keep the order they were given in,
 * after the dated ones are placed (a stable sort on the dates only when every report has one).
 */
function orderReports(entries) {
  if (entries.every(e => timeOf(e.report) !== null)) {
    return [...entries].sort((a, b) => timeOf(a.report) - timeOf(b.report));
  }
  return entries;
}

function pct(rate) {
  return `${Math.round(rate * 100)}%`;
}

const LABEL = {
  flaky: 'FLAKY',
  regressed: 'REGRESSED',
  fixed: 'FIXED',
  'stable-fail': 'ALWAYS FAILS',
};

function formatText(result, labels) {
  const { summary } = result;
  const lines = [];
  lines.push(`Analysed ${result.runs} run(s), ${summary.requests} request(s) seen at least ${result.minRuns} times.`);
  const unstable = result.items.filter(i => i.status !== 'stable-pass');
  if (unstable.length === 0) {
    lines.push('No unstable request.');
  }
  for (const item of unstable) {
    const retried = item.retriedPasses ? `, passed only after a retry ${item.retriedPasses}x` : '';
    lines.push(`[${LABEL[item.status]}] ${item.method} ${item.name} | failed ${item.failures}/${item.observations} (${pct(item.failRate)})${retried} | last: ${item.lastOutcome}`);
    for (const t of item.tests) {
      lines.push(`    test [${LABEL[t.status] || t.status}] ${t.name} | failed ${t.failures}/${t.observations} (${pct(t.failRate)})`);
    }
  }
  lines.push(`Flaky: ${summary.flaky}, regressed: ${summary.regressed}, fixed: ${summary.fixed}, always failing: ${summary.stableFail}, stable: ${summary.stablePass}${summary.insufficient ? `, not enough runs: ${summary.insufficient}` : ''}.`);
  if (labels && labels.length) lines.push(`Reports, oldest first: ${labels.join(', ')}`);
  return `${lines.join('\n')}\n`;
}

/**
 * @param {{ entries: Array<{ label: string, text: string, explicit: boolean }>, format: string, minRuns?: number, failOnFlaky?: boolean }} input
 * @returns {{ output: string, exitCode: number, result: object, skipped: string[], warnings: string[] }}
 * Throws an Error (usage error, exit code 2) when the input is unusable.
 */
function analyzeReports(input) {
  const format = String(input.format || 'text').toLowerCase();
  if (!['text', 'json'].includes(format)) throw new Error(`Unsupported --format "${input.format}". Use text or json`);
  if (input.entries.length > MAX_REPORTS) throw new Error(`At most ${MAX_REPORTS} reports can be analysed at once`);

  let minRuns;
  if (input.minRuns !== undefined) {
    if (!/^\d+$/.test(String(input.minRuns).trim())) throw new Error(`Invalid --min-runs "${input.minRuns}": expected an integer`);
    minRuns = Number(input.minRuns);
  }

  const parsed = [];
  const skipped = [];
  for (const entry of input.entries) {
    try {
      parsed.push({ label: entry.label, report: parseReport(entry.text, entry.label) });
    } catch (e) {
      // A file named on the command line must be a report; one found in a directory may be anything.
      if (entry.explicit) throw e;
      skipped.push(entry.label);
    }
  }
  if (parsed.length < 2) throw new Error(`At least 2 reports are needed (found ${parsed.length})`);

  const ordered = orderReports(parsed);
  const warnings = [];
  const names = new Set(ordered.map(e => e.report.collectionName).filter(Boolean));
  if (names.size > 1) warnings.push(`The reports are not all from the same collection (${[...names].join(', ')}); requests are matched by id`);

  const result = analyzeFlakiness(ordered.map(e => e.report), { minRuns });
  const labels = ordered.map(e => e.label);
  const output = format === 'json'
    ? `${JSON.stringify({ schemaVersion: 1, tool: 'apilix', kind: 'flakiness', reports: labels, ...result }, null, 2)}\n`
    : formatText(result, labels);
  const exitCode = input.failOnFlaky && result.summary.flaky > 0 ? 1 : 0;
  return { output, exitCode, result, skipped, warnings };
}

module.exports = { analyzeReports, formatText, orderReports };
