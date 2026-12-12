'use strict';

/**
 * `apilix compare <base.json> <head.json>`: compare two JSON reports of the same collection
 * (`apilix run --reporter json`). Kept apart from index.js, which is already very long.
 */

const { diffRuns } = require('@apilix/core');

function parseReport(text, label) {
  let report;
  try {
    report = JSON.parse(text);
  } catch (e) {
    throw new Error(`Invalid ${label} report: not valid JSON (${e.message})`);
  }
  if (!report || typeof report !== 'object' || report.tool !== 'apilix' || !Array.isArray(report.iterations)) {
    throw new Error(`Invalid ${label} report: expected the JSON report of an Apilix run (--reporter json)`);
  }
  return report;
}

function fmtMs(n) {
  return n === undefined ? '-' : `${Math.round(n)} ms`;
}

function fmtDelta(entry) {
  if (entry.timeDeltaMs === undefined) return '';
  const sign = entry.timeDeltaMs > 0 ? '+' : '';
  const pct = entry.timeDeltaPct === undefined ? '' : ` (${sign}${Math.round(entry.timeDeltaPct)}%)`;
  return `${sign}${Math.round(entry.timeDeltaMs)} ms${pct}`;
}

const LABEL = {
  regression: 'REGRESSION',
  fixed: 'FIXED',
  'still-failing': 'STILL FAILING',
  changed: 'CHANGED',
  added: 'ADDED',
  removed: 'REMOVED',
};

/** Plain-text report. Unchanged requests are not listed, to keep the output short. */
function formatText(diff, { baseLabel, headLabel }) {
  const s = diff.summary;
  const lines = [];
  lines.push(`Base: ${baseLabel}`);
  lines.push(`Head: ${headLabel}`);
  if (diff.matchedBy === 'name') lines.push('Note: a report has no request ids, requests were matched by name, method and URL.');
  lines.push('');
  lines.push(
    `${s.total} requests compared: ${s.regressions} regression(s), ${s.fixed} fixed, ${s.stillFailing} still failing, `
    + `${s.changed} changed, ${s.added} added, ${s.removed} removed, ${s.unchanged} unchanged.`,
  );
  lines.push(`Response time: ${s.slower} slower, ${s.faster} faster. Average ${fmtMs(s.baseAverageMs)} -> ${fmtMs(s.headAverageMs)}.`);

  const shown = diff.entries.filter(e => e.change !== 'unchanged' || e.timeChange);
  if (shown.length > 0) lines.push('');
  for (const e of shown) {
    const tag = LABEL[e.change] || (e.timeChange ? e.timeChange.toUpperCase() : e.change);
    const parts = [`[${tag}] #${e.iteration} ${e.method} ${e.name}`];
    if (e.base && e.head) {
      if (e.statusChanged) parts.push(`status ${e.base.status ?? '-'} -> ${e.head.status ?? '-'}`);
      if (e.timeChange) parts.push(`${fmtMs(e.base.responseTime)} -> ${fmtMs(e.head.responseTime)} ${fmtDelta(e)}`);
      if (e.head.error && e.head.error !== e.base.error) parts.push(`error: ${e.head.error}`);
    }
    lines.push(parts.join(' | '));
    if (e.tests) {
      for (const name of e.tests.newlyFailing) lines.push(`    test now failing: ${name}`);
      for (const name of e.tests.newlyPassing) lines.push(`    test now passing: ${name}`);
      for (const name of e.tests.added) lines.push(`    test added: ${name}`);
      for (const name of e.tests.removed) lines.push(`    test removed: ${name}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * @param {{ baseText: string, headText: string, baseLabel: string, headLabel: string, format: string, timeMinMs?: number, timeMinPct?: number }} input
 * @returns {{ output: string, exitCode: number, diff: object }}
 * Throws an Error (usage error, exit code 2) when a report is unusable.
 */
function compareReports(input) {
  const format = String(input.format || 'text').toLowerCase();
  if (!['text', 'json'].includes(format)) throw new Error(`Unsupported --format "${input.format}". Use text or json`);
  const base = parseReport(input.baseText, 'base');
  const head = parseReport(input.headText, 'head');
  const diff = diffRuns(base, head, { timeMinMs: input.timeMinMs, timeMinPct: input.timeMinPct });
  const output = format === 'json'
    ? `${JSON.stringify({ schemaVersion: 1, tool: 'apilix', kind: 'comparison', base: { runId: base.runId, startedAt: base.startedAt }, head: { runId: head.runId, startedAt: head.startedAt }, ...diff }, null, 2)}\n`
    : formatText(diff, { baseLabel: input.baseLabel, headLabel: input.headLabel });
  // A new failure is what a pipeline must stop on. Slower requests and other changes are reported only.
  return { output, exitCode: diff.summary.regressions > 0 ? 1 : 0, diff };
}

module.exports = { compareReports, formatText, parseReport };
