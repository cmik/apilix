'use strict';

// Pure helpers that decide which requests of a finished run failed. No Node API, so the
// client can import this module (@apilix/core/rerun-select) as well as the runner and the CLI.

/** True when a request result counts as failed: an error, or at least one failed test. */
function isResultFailed(result) {
  if (!result) return false;
  return !!result.error
    || (Array.isArray(result.testResults) && result.testResults.some(test => test && test.passed === false));
}

function requestUrlOf(item) {
  const url = item && item.request && item.request.url;
  return typeof url === 'string' ? url : (url && url.raw) || '';
}

function legacyKey(name, method, url) {
  return `${name}\u0000${method}\u0000${url}`;
}

/**
 * Find which requests failed in a finished run so they can be run again.
 *
 * `iterations` is the `iterations` array of a run (live run, saved run or JSON report).
 * `requests` are the current requests of the collection (items with id, name and request).
 *
 * Results that carry a `requestId` are matched by id. Results from runs recorded before
 * `requestId` existed are matched by name + method + URL (and the n-th occurrence of that
 * combination inside the iteration); those are reported as `legacy`. A failed result that
 * cannot be matched to a current request (deleted or renamed) goes to `unmapped`.
 *
 * Returns { pairs, dataRows, iterationNumbers, unmapped, legacy } where the three arrays
 * `pairs`, `dataRows` and `iterationNumbers` are ready to be put in a run payload.
 */
function collectFailedPairs(iterations, requests) {
  const byId = new Map();
  const byLegacy = new Map();
  for (const item of (requests || [])) {
    if (item && item.id) byId.set(item.id, item);
    if (item && item.request) {
      const key = legacyKey(item.name, item.request.method || 'GET', requestUrlOf(item));
      if (!byLegacy.has(key)) byLegacy.set(key, []);
      byLegacy.get(key).push(item);
    }
  }

  const pairs = [];
  const dataRows = [];
  const iterationNumbers = [];
  const unmapped = [];
  let legacy = false;

  for (const iteration of (iterations || [])) {
    const seen = new Map();
    let hasPair = false;
    for (const result of (iteration.results || [])) {
      let requestId = result.requestId;
      let legacyMatch = false;
      if (!requestId) {
        const key = legacyKey(result.name, result.method, result.url);
        const occurrence = seen.get(key) || 0;
        seen.set(key, occurrence + 1);
        const candidate = (byLegacy.get(key) || [])[occurrence];
        requestId = candidate && candidate.id;
        legacyMatch = true;
      }
      if (!isResultFailed(result)) continue;
      if (requestId && byId.has(requestId)) {
        pairs.push({ iteration: iteration.iteration, requestId });
        hasPair = true;
        if (legacyMatch) legacy = true;
      } else {
        unmapped.push({ iteration: iteration.iteration, name: result.name });
      }
    }
    if (hasPair) {
      dataRows.push(iteration.dataRow || {});
      iterationNumbers.push(iteration.iteration);
    }
  }
  return { pairs, dataRows, iterationNumbers, unmapped, legacy };
}

module.exports = { isResultFailed, collectFailedPairs };
