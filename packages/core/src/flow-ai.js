'use strict';

// The answer of an AI block (see flow-model.js): a text, or a JSON object with the fields the block asks for. What the
// AI says, like the answer saved in a block, is untrusted: `answerProblem` accepts those fields and nothing else.

/** The kinds of fields, and how they are asked for. */
const FIELD_SCHEMA = { text: { type: 'string' }, number: { type: 'number' }, boolean: { type: 'boolean' }, list: { type: 'array', items: { type: 'string' } } };
const FIELD_TYPES = Object.keys(FIELD_SCHEMA);
/** Calls to the AI in one run, those of the flows it runs and of all the rows of a data file included. */
const MAX_AI_CALLS = 20;
/** Characters of an answer. */
const MAX_ANSWER = 200000;

/** The JSON schema of the answer. */
function answerSchema(fields) {
  return {
    type: 'object', additionalProperties: false, required: fields.map((f) => f.name),
    properties: Object.fromEntries(fields.map((f) => [f.name, { ...FIELD_SCHEMA[f.type], ...(f.description ? { description: f.description } : {}) }])),
  };
}

const IS = {
  text: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)),
  boolean: (v) => typeof v === 'boolean',
  list: (v) => Array.isArray(v) && v.every((x) => typeof x === 'string'),
};
const EXPECTED = { text: 'a text', number: 'a number', boolean: 'true or false', list: 'a list of texts' };

/** Why a value is not the answer asked for, or null. The names of the block only: never what the answer holds. */
function answerProblem(fields, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'it is not a JSON object';
  for (const f of fields) {
    if (!Object.prototype.hasOwnProperty.call(data, f.name)) return `the field "${f.name}" is missing`;
    if (f.type === 'number' && typeof data[f.name] === 'number' && !IS.number(data[f.name])) return `the field "${f.name}" is too long for a number: ask for a text`;
    if (!IS[f.type](data[f.name])) return `the field "${f.name}" is not ${EXPECTED[f.type]}`;
  }
  return Object.keys(data).length > fields.length ? 'it has fields that were not asked for' : null;
}

/** A saved answer once masked (`clean`): what took the place of a number, a boolean or a list is of that type again, or the block could not use it. */
function sameTypes(fields, clean, saved) {
  let now; let was;
  try { now = JSON.parse(clean); was = JSON.parse(saved); } catch { return clean; }
  if (answerProblem(fields, was) !== null || answerProblem(fields, now) === null) return clean;
  const stand = { number: () => 0, boolean: (v) => v, list: () => ['<redacted>'], text: () => '<redacted>' };
  for (const f of fields) if (!IS[f.type](now[f.name])) now[f.name] = stand[f.type](was[f.name]);
  return JSON.stringify(now, null, 2);
}

module.exports = { sameTypes, FIELD_TYPES, MAX_AI_CALLS, MAX_ANSWER, answerSchema, answerProblem };
