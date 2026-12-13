'use strict';

/**
 * `apilix spec-diff <old> <new>`: what changed between two versions of an OpenAPI / Swagger specification, and what
 * would break a client. Kept apart from index.js, which is already very long.
 */

const { diffSpecs } = require('@apilix/core');
const { parseSpec } = require('./coverage');

const FAIL_LEVELS = ['breaking', 'warning'];

function formatText(result) {
  const { old: before, new: after, changes, summary } = result;
  const label = (s) => `${s.title || 'API'}${s.version ? ` ${s.version}` : ''} (${s.format})`;
  const lines = [`${label(before)} -> ${label(after)}`];
  lines.push(`Operations: ${summary.operationsOld} -> ${summary.operationsNew}. ${summary.breaking} breaking, ${summary.warning} warning, ${summary.info} other change(s)`);
  for (const [severity, title] of [['breaking', 'Breaking changes'], ['warning', 'Warnings'], ['info', 'Other changes']]) {
    const list = changes.filter(c => c.severity === severity);
    if (!list.length) continue;
    lines.push('', `${title} (${list.length}):`);
    for (const c of list) {
      const where = c.method ? `${c.method} ${c.path}` : 'API';
      lines.push(`    ${where}${c.location && c.location !== 'operation' ? `  ${c.location}` : ''}: ${c.message}`);
    }
  }
  if (!changes.length) lines.push('', 'No difference in the operations, parameters, bodies or responses.');
  return `${lines.join('\n')}\n`;
}

/**
 * @param {{ oldText: string, newText: string, oldLabel: string, newLabel: string, format: string, failOn?: string }} input
 * @returns {{ output: string, exitCode: number, result: object }}
 * Throws an Error (usage error, exit code 2) when an input is unusable.
 */
function runSpecDiff(input) {
  const format = String(input.format || 'text').toLowerCase();
  if (!['text', 'json'].includes(format)) throw new Error(`Unsupported --format "${input.format}". Use text or json`);
  let failOn;
  if (input.failOn !== undefined) {
    failOn = String(input.failOn).toLowerCase();
    if (!FAIL_LEVELS.includes(failOn)) throw new Error(`Invalid --fail-on "${input.failOn}": use breaking or warning`);
  }
  const result = diffSpecs(parseSpec(input.oldText, input.oldLabel), parseSpec(input.newText, input.newLabel));
  const output = format === 'json'
    ? `${JSON.stringify({ schemaVersion: 1, tool: 'apilix', kind: 'spec-diff', ...result }, null, 2)}\n`
    : formatText(result);
  // Only --fail-on makes the comparison a pass/fail question; without it the command reports.
  const { breaking, warning } = result.summary;
  const exitCode = failOn === 'breaking' ? (breaking ? 1 : 0) : failOn === 'warning' ? (breaking || warning ? 1 : 0) : 0;
  return { output, exitCode, result };
}

module.exports = { runSpecDiff, formatText };
