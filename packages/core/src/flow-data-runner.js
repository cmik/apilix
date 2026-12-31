'use strict';

// A flow run once per row of a data file (see flow-data.js). Each column gives its value to the input of the Start block
// that has its name; the others are variables of the flow. A row starts from the same variables and cookies as the first
// one: nothing goes from a row to the next. Rows run one after the other, each with its own cleanup.

const { InputError } = require('./input-error');
const { checkFlowData, matchColumns } = require('./flow-data');
const { executePreparedFlowRun } = require('./flow-runner');

/** For all the rows, without the pauses. */
const MAX_DATA_MS = 30 * 60 * 1000;
/** Characters of the bodies kept for all the rows: a report is one text, which cannot be of any length. */
const MAX_KEPT_BODIES = 100_000_000;

const bodySize = (r) => (r ? (typeof r.body === 'string' ? r.body.length : 0) + [...(r.preChildRequests || []), ...(r.testChildRequests || [])].reduce((n, c) => n + bodySize(c.result), 0) : 0);
const withoutBody = (step) => (bodySize(step.result) === 0 ? step : { ...step, bodyDropped: true, result: { ...step.result, body: '', preChildRequests: [], testChildRequests: [] } });

/** The values of a row, of the columns to keep. */
const valuesOf = (columns, row, keep) => Object.fromEntries(columns.map((c, i) => [c, row[i]]).filter(([c, value], i) => value !== null && keep(c, i)));

/**
 * Run a flow once per row.
 * @param {object} prepared  Of `prepareFlowRun`.
 * @param {{ columns: string[], rows: Array<Array<string|null>> }} data
 * @param {object} [options]  Those of `executePreparedFlowRun`, and:
 *   `only`: the numbers of the rows to run (from 1); `bail`: stop at the first row that fails; `maxKeptBodies`: characters
 *   of the bodies kept in `steps`, over which those of a row are left out (`bodyDropped`).
 *   Events: `run-id`, `data-start` (`{ rows, columns }`), then for each row `row-start` (`{ row, index, of }`), the events of the
 *   flow, `row-end` (`{ row, status, message, ... }`, as `flow-end`), and at the end `flow-end` with the whole.
 * @returns {Promise<{ runId, status: 'passed'|'failed'|'stopped', message: string, total, passed, failed, skipped, ai?, durationMs, rows: object[] }>}
 *   `rows`: those that ran, `{ row, ...outcome, steps }`. `skipped`: those that did not, or were stopped.
 */
async function executeFlowDataRun(prepared, data, options = {}) {
  const { columns, rows } = checkFlowData(data);
  const wanted = options.only === undefined ? rows.map((_, i) => i + 1) : [...new Set(options.only)].sort((a, b) => a - b);
  if (wanted.length === 0 || !wanted.every((n) => Number.isInteger(n) && n >= 1 && n <= rows.length)) throw new InputError('The rows to run are not in the data');
  const from = Date.now();
  const { payload, runId } = prepared;
  const isInput = matchColumns(prepared.flow, columns).map((c) => c.input);
  const runState = options.runState || { paused: false, stopped: false };
  const tell = (event, value) => { if (typeof options.onEvent === 'function') options.onEvent(event, value); };
  const maxMs = options.maxDataMs || MAX_DATA_MS;
  let left = maxMs;
  const done = [];
  let why = '';
  let room = options.maxKeptBodies ?? MAX_KEPT_BODIES;
  runState.byRow = true; // see stopFlow

  tell('run-id', { runId });
  tell('data-start', { rows: wanted.length, columns });
  for (const [index, row] of wanted.entries()) {
    // a Stop, a pause or a page that goes away gets its turn between rows that send nothing
    await (options.breathe ? options.breathe() : new Promise((resolve) => { setTimeout(resolve, 0); }));
    if (runState.stopped) break;
    const values = rows[row - 1];
    tell('row-start', { row, index, of: wanted.length });
    const { ranMs, ...outcome } = await executePreparedFlowRun({
      ...prepared,
      payload: {
        ...payload,
        inputs: { ...payload.inputs, ...valuesOf(columns, values, (_, i) => isInput[i]) },
        variables: valuesOf(columns, values, (_, i) => !isInput[i]),
      },
    }, {
      ...options,
      runState,
      maxRuntimeMs: Math.min(left, options.maxRuntimeMs || Infinity),
      onEvent: (event, value) => { if (event !== 'run-id' && event !== 'flow-end') tell(event, value); },
    });
    const size = outcome.steps.reduce((n, step) => n + bodySize(step.result), 0);
    const fits = size <= room;
    if (fits) room -= size;
    done.push({ row, ...outcome, ...(fits ? {} : { steps: outcome.steps.map(withoutBody) }) });
    const { steps: _steps, runId: _runId, ...told } = outcome;
    void [_steps, _runId];
    tell('row-end', { row, ...told });
    left -= ranMs;
    if (runState.stopped || index === wanted.length - 1) break;
    if (left <= 0) { why = `the rows ran for more than ${Math.round(maxMs / 60000)} minutes`; break; }
    if (options.bail && outcome.status === 'failed') { why = `stopped at row ${row}`; break; }
  }

  const count = (status) => done.filter((r) => r.status === status).length;
  const [passed, failed] = [count('passed'), count('failed')];
  const skipped = wanted.length - passed - failed;
  const status = runState.stopped && skipped > 0 ? 'stopped' : failed > 0 || skipped > 0 ? 'failed' : 'passed';
  const parts = [`${passed} of ${wanted.length} row${wanted.length === 1 ? '' : 's'} passed`, failed > 0 && `${failed} failed`, skipped > 0 && `${skipped} did not run to the end`].filter(Boolean);
  const used = done.filter((r) => r.ai);
  const sum = (key) => used.reduce((n, r) => n + r.ai[key], 0);
  const summary = { runId, status, message: `${parts.join(', ')}${why ? ` (${why})` : ''}`, total: wanted.length, passed, failed, skipped, ...(used.length > 0 ? { ai: { calls: sum('calls'), inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens') } } : {}), durationMs: Date.now() - from };
  tell('flow-end', summary);
  return { ...summary, rows: done };
}

module.exports = { executeFlowDataRun };
