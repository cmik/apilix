'use strict';

/**
 * `apilix conformance <run.json> --spec <openapi>`: do the responses of a run match the schemas of the specification?
 * Kept apart from index.js, which is already very long.
 */

const { checkConformance } = require('@apilix/core');
const { parseSpec } = require('./coverage');
const { parseReport } = require('./compare');

function formatText(result) {
  const { spec, summary, violations } = result;
  const lines = [];
  lines.push(`${spec.title || 'API'}${spec.version ? ` ${spec.version}` : ''} (${spec.format}): ${summary.checked} response(s) checked against the schemas, ${summary.conforming} conform, ${summary.violating} do not${summary.skipped ? ` (${summary.skipped} not checked)` : ''}`);
  if (violations.length) {
    lines.push('', `Responses that do not match their schema (${violations.length}):`);
    for (const v of violations) {
      lines.push(`    ${v.method} ${v.path} -> ${v.status}  (${v.name || v.url})`);
      for (const e of v.errors) lines.push(`        ${e.path || '(body)'}: ${e.message}`);
      if (v.moreErrors) lines.push('        ...');
    }
  }
  const reasons = Object.entries(summary.skippedReasons);
  if (reasons.length) {
    lines.push('', 'Not checked:');
    for (const [reason, count] of reasons) lines.push(`    ${reason} (${count})`);
  }
  if (summary.unresolvedReferences) lines.push('', `${summary.unresolvedReferences} reference(s) to something other than a schema of the document were treated as "any value".`);
  return `${lines.join('\n')}\n`;
}

/**
 * @param {{ reportText: string, reportLabel?: string, specText: string, specLabel: string, format: string, failOnViolation?: boolean, timeoutMs?: number }} input
 * @returns {{ output: string, exitCode: number, result: object }}
 * Throws an Error (usage error, exit code 2) when an input is unusable.
 */
function runConformance(input) {
  const format = String(input.format || 'text').toLowerCase();
  if (!['text', 'json'].includes(format)) throw new Error(`Unsupported --format "${input.format}". Use text or json`);
  const spec = parseSpec(input.specText, input.specLabel);
  const report = parseReport(input.reportText, input.reportLabel || 'run');
  const result = checkConformance(spec, report, { timeoutMs: input.timeoutMs });
  const output = format === 'json'
    ? `${JSON.stringify({ schemaVersion: 1, tool: 'apilix', kind: 'conformance', ...result }, null, 2)}\n`
    : formatText(result);
  // Only --fail-on-violation makes it a pass/fail question; without it the command reports.
  const exitCode = input.failOnViolation === true && result.summary.violating > 0 ? 1 : 0;
  return { output, exitCode, result };
}

module.exports = { runConformance, formatText };
