'use strict';

/**
 * `apilix coverage <collection> --spec <openapi>`: which operations of an OpenAPI / Swagger specification the
 * collection exercises. Kept apart from index.js, which is already very long.
 */

const { load: yamlLoad } = require('js-yaml');
const { analyzeCoverage, buildCoverageHtml } = require('@apilix/core');
const { parseReport } = require('./compare');

/** JSON or YAML text -> specification object. Throws an Error (usage error, exit code 2). */
function parseSpec(text, label) {
  let spec;
  try {
    spec = text.trimStart().startsWith('{') ? JSON.parse(text) : yamlLoad(text);
  } catch (e) {
    throw new Error(`Invalid ${label}: not valid JSON or YAML (${String(e.message).split('\n')[0]})`);
  }
  if (!spec || typeof spec !== 'object' || (!spec.openapi && !spec.swagger)) {
    throw new Error(`Invalid ${label}: expected an OpenAPI 3.x or Swagger 2.0 specification`);
  }
  return spec;
}

function pad(list) {
  return list.map(s => `    ${s}`);
}

function formatText(result, opts = {}) {
  const { summary, spec } = result;
  const lines = [];
  lines.push(`${spec.title || 'API'}${spec.version ? ` ${spec.version}` : ''} (${spec.format}): ${summary.operations} operation(s)${summary.ignoredDeprecated ? `, ${summary.ignoredDeprecated} deprecated ignored` : ''}`);
  lines.push(`Coverage: ${summary.covered}/${summary.operations} operations (${summary.coveragePct}%), ${summary.responsesTested}/${summary.responsesDocumented} documented responses tested`);

  const uncovered = result.operations.filter(o => !o.covered && !(opts.ignoreDeprecated && o.deprecated));
  if (uncovered.length) {
    lines.push('', `Not covered (${uncovered.length}):`);
    lines.push(...pad(uncovered.map(o => `${o.method} ${o.path}${o.tags.length ? `  [${o.tags.join(', ')}]` : ''}${o.deprecated ? '  (deprecated)' : ''}`)));
  }

  const partial = result.operations.filter(o => o.covered && o.untestedStatuses.length);
  if (partial.length) {
    lines.push('', 'Covered, but these documented responses are never tested:');
    lines.push(...pad(partial.map(o => `${o.method} ${o.path}: ${o.untestedStatuses.join(', ')}`)));
  }

  if (result.unmatchedRequests.length) {
    lines.push('', `Requests that match no operation (${result.unmatchedRequests.length}):`);
    lines.push(...pad(result.unmatchedRequests.map(r => `${r.method} ${r.url}  (${r.name})`)));
  }

  if (result.undocumentedResponses.length) {
    lines.push('', 'Statuses returned by the run that the specification does not document:');
    lines.push(...pad(result.undocumentedResponses.map(u => `${u.method} ${u.path}: ${u.status} (x${u.count})`)));
  }
  return `${lines.join('\n')}\n`;
}

/** Compares the exact ratio: coveragePct is rounded for display (2 of 3 shows 66.7, which is below 66.7). */
function belowThreshold(summary, min) {
  if (summary.operations === 0) return summary.coveragePct < min;
  return summary.covered * 100 < min * summary.operations;
}

/**
 * @param {{ collection: object, specText: string, specLabel: string, reportText?: string, format: string, minCoverage?: string|number, ignoreDeprecated?: boolean }} input
 * @returns {{ output: string, exitCode: number, result: object }}
 * Throws an Error (usage error, exit code 2) when an input is unusable.
 */
function runCoverageAnalysis(input) {
  const format = String(input.format || 'text').toLowerCase();
  if (!['text', 'json', 'html'].includes(format)) throw new Error(`Unsupported --format "${input.format}". Use text, json or html`);
  let min;
  if (input.minCoverage !== undefined) {
    const raw = String(input.minCoverage).trim();
    min = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isFinite(min) || min > 100) throw new Error(`Invalid --min-coverage "${input.minCoverage}": expected a percentage between 0 and 100`);
  }
  const spec = parseSpec(input.specText, input.specLabel);
  const report = input.reportText === undefined ? undefined : parseReport(input.reportText, 'run');
  const result = analyzeCoverage(spec, input.collection, { report, ignoreDeprecated: input.ignoreDeprecated === true });
  const output = format === 'json'
    ? `${JSON.stringify({ schemaVersion: 1, tool: 'apilix', kind: 'coverage', ...result }, null, 2)}\n`
    : format === 'html'
      ? buildCoverageHtml(result, { ignoreDeprecated: input.ignoreDeprecated === true, minCoverage: min })
      : formatText(result, { ignoreDeprecated: input.ignoreDeprecated === true });
  // Only a threshold makes coverage a pass/fail question; without one the command reports.
  const exitCode = min !== undefined && belowThreshold(result.summary, min) ? 1 : 0;
  return { output, exitCode, result, min };
}

module.exports = { runCoverageAnalysis, parseSpec, formatText };
