'use strict';

/**
 * `apilix run --rerun-failed <report.json>`: build the "only" selection from the JSON report of a
 * previous run (`--reporter json`). Kept apart from index.js, which is already very long.
 */

const { flattenItems, collectFailedPairs } = require('@apilix/core');

/**
 * @param {string} reportText  content of the previous JSON report
 * @param {object} collection  the normalised collection that will be run
 * @returns {{ only, iterationNumbers, jsonRows, rerunOf, warnings: string[], nothingToRerun: boolean }}
 * Throws an Error (reported as a usage error, exit code 2) when the report is unusable.
 */
function planRerun(reportText, collection) {
  let report;
  try {
    report = JSON.parse(reportText);
  } catch (e) {
    throw new Error(`Invalid --rerun-failed report: not valid JSON (${e.message})`);
  }
  if (!report || typeof report !== 'object' || report.tool !== 'apilix' || !Array.isArray(report.iterations)) {
    throw new Error('Invalid --rerun-failed report: expected the JSON report of an Apilix run (--reporter json)');
  }

  const requests = flattenItems(collection.item);
  const found = collectFailedPairs(report.iterations, requests);
  const warnings = [];

  if (found.pairs.length === 0 && found.unmapped.length === 0) {
    return { nothingToRerun: true, warnings, only: [], iterationNumbers: [], jsonRows: [], rerunOf: report.runId };
  }
  if (found.pairs.length === 0) {
    throw new Error(
      `None of the ${found.unmapped.length} failed request(s) of the report can be found in this collection `
      + `(${found.unmapped.slice(0, 3).map(u => `"${u.name}"`).join(', ')}${found.unmapped.length > 3 ? ', …' : ''}). `
      + 'Was the collection changed or is it a different one?',
    );
  }
  if (found.unmapped.length > 0) {
    warnings.push(`${found.unmapped.length} failed request(s) of the report are not in this collection and will not be re-run: `
      + `${found.unmapped.slice(0, 3).map(u => `"${u.name}"`).join(', ')}${found.unmapped.length > 3 ? ', …' : ''}.`);
  }
  if (found.legacy) {
    warnings.push('The report has no request ids, so requests were matched by name, method and URL. Check the result.');
  }

  return {
    nothingToRerun: false,
    warnings,
    only: found.pairs,
    iterationNumbers: found.iterationNumbers,
    jsonRows: found.dataRows,
    rerunOf: report.runId,
  };
}

module.exports = { planRerun };
