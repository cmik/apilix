'use strict';

// The data file (CSV or JSON) of a flow that runs once per row: see flow-data-runner.js. Without the engine, for the app to
// show the file before the run.

let parseCsv;
try {
  parseCsv = require('csv-parse/sync').parse;
} catch (_) {
  parseCsv = require('csv-parse/dist/cjs/sync.cjs').parse; // the standalone binary, see collection-runner.js
}
const { InputError } = require('./input-error');
const { variableNameError } = require('./flow-model');

const MAX_ROWS = 500;
const MAX_COLUMNS = 100;
const MAX_DATA_CHARS = 5_000_000;

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** The separator of a CSV: a spreadsheet writes ";" where the comma is for decimals. The one the first line has most of. */
function separatorOf(text) {
  const found = { ',': 0, ';': 0, '\t': 0 };
  let quoted = false;
  let seen = false; // the empty lines before the names
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    else if (!quoted && (char === '\n' || char === '\r')) { if (seen) break; } else if (!quoted && char in found) found[char]++;
    if (char.trim()) seen = true;
  }
  return Object.keys(found).reduce((best, char) => (found[char] > found[best] ? char : best), ',');
}

/** What is wrong, without the value the parser stopped on: it can be a password, and this goes to the log of a build. */
function csvProblem(e) {
  if (e.code === 'CSV_RECORD_INCONSISTENT_FIELDS_LENGTH') return `line ${e.lines} does not have as many values as the first one`;
  if (e.code === 'CSV_QUOTE_NOT_CLOSED') return 'a quote is never closed';
  return `${/QUOTE/.test(e.code) ? 'a quote is misplaced' : 'it cannot be read'}${Number.isInteger(e.lines) ? ` at line ${e.lines}` : ''}`;
}

function jsonProblem(e, text) {
  const at = /at position (\d+)/.exec(e.message);
  return at ? `it cannot be read at line ${text.slice(0, Number(at[1])).split('\n').length}` : 'it cannot be read';
}

function fromCsv(text) {
  let lines;
  try {
    lines = parseCsv(text, { delimiter: separatorOf(text), skip_empty_lines: true, skip_records_with_empty_values: true, trim: true, bom: true, to: MAX_ROWS + 2 });
  } catch (e) {
    throw new InputError(`Invalid CSV: ${csvProblem(e)}`);
  }
  const [names = [], ...rows] = lines;
  // a spreadsheet can leave columns without a name at the end
  const kept = names.map((name, i) => [name, i]).filter(([name]) => name !== '');
  return { columns: kept.map(([name]) => name), rows: rows.map((row) => kept.map(([, i]) => row[i])).filter((row) => row.some((value) => value !== '')) };
}

function fromJson(raw) {
  const text = raw.replace(/^\uFEFF/, '');
  let list;
  try {
    // an integer too long for a number (an id) keeps all its digits
    list = JSON.parse(text, (_key, value, context) => (typeof value === 'number' && !Number.isSafeInteger(value) && context && /^-?\d+$/.test(context.source) ? context.source : value));
  } catch (e) {
    throw new InputError(`Invalid JSON: ${jsonProblem(e, text)}`);
  }
  if (!Array.isArray(list) || !list.every(isObject)) throw new InputError('The JSON data must be a list of objects, one per row');
  const columns = new Set();
  for (const row of list.slice(0, MAX_ROWS + 1)) for (const name of Object.keys(row)) if (columns.size <= MAX_COLUMNS) columns.add(name);
  const names = [...columns];
  const asText = (v) => (typeof v === 'string' ? v : v === null ? '' : JSON.stringify(v));
  return { columns: names, rows: list.slice(0, MAX_ROWS + 1).map((row) => names.map((name) => (Object.prototype.hasOwnProperty.call(row, name) ? asText(row[name]) : null))) };
}

/**
 * Read a data file.
 * @param {string|Uint8Array} content  Its text, or its bytes: refused when they are not UTF-8, instead of damaging the accents.
 * @param {'csv'|'json'} format
 * @returns {{ columns: string[], rows: Array<Array<string|null>> }}  A value per column; null: this row does not have it (JSON only).
 * @throws {InputError}
 */
function readFlowData(content, format) {
  let text = content;
  if (typeof content !== 'string') {
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(content); } catch { throw new InputError('The data file is not encoded in UTF-8: save it again, as "CSV UTF-8" in a spreadsheet'); }
  }
  if (text.length > MAX_DATA_CHARS) throw new InputError(`The data file is too large: ${MAX_DATA_CHARS / 1_000_000} million characters at most`);
  return checkFlowData(format === 'json' ? fromJson(text) : fromCsv(text));
}

/** The same data, when it can be used. Also for data that was read elsewhere. */
function checkFlowData(data) {
  if (!isObject(data) || !Array.isArray(data.columns) || !Array.isArray(data.rows)) throw new InputError('The data must have columns and rows');
  const { rows } = data;
  if (data.columns.length === 0) throw new InputError('The data has no column');
  if (data.columns.length > MAX_COLUMNS) throw new InputError(`The data has too many columns: ${MAX_COLUMNS} at most`);
  const columns = [];
  for (const name of data.columns) {
    if (variableNameError(name)) throw new InputError(`The column "${String(name).slice(0, 60)}" cannot name a variable`);
    if (columns.includes(name.trim())) throw new InputError(`The data has two columns named "${name.trim()}"`);
    columns.push(name.trim());
  }
  if (rows.length === 0) throw new InputError('The data has no row');
  if (rows.length > MAX_ROWS) throw new InputError(`The data has too many rows: ${MAX_ROWS} at most`);
  if (!rows.every((row) => Array.isArray(row) && row.length === columns.length && row.every((v) => v === null || typeof v === 'string'))) throw new InputError('A row of the data does not have a text for each column');
  return { columns, rows };
}

/** What a flow does with each column. @returns {Array<{ name: string, input: boolean }>} */
function matchColumns(flow, columns) {
  const start = flow.nodes.find((n) => n.type === 'start');
  const inputs = new Set(((start && start.data && start.data.inputs) || []).map((i) => i.name));
  return columns.map((name) => ({ name, input: inputs.has(name) }));
}

module.exports = { MAX_ROWS, MAX_COLUMNS, MAX_DATA_CHARS, readFlowData, checkFlowData, matchColumns };
