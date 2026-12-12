'use strict';

// Run presets: named run configurations stored in the collection (`collection.apilix.presets`),
// so the same selection and options can be replayed from the Runner and from the CLI
// (`apilix run --preset <name>`). Pure functions, no Node API: the client shares them.
//
// A preset holds what describes WHAT to run and HOW; never a data file, an environment or a secret.
// WHAT is a list of requests (`requestIds`, in order) and/or a tag filter (`tags`: any of, `excludeTags`: none of).

const { sanitizeTags } = require('./run-tags');

const MAX_PRESETS = 50;
const MAX_NAME = 80;
const MAX_REQUEST_IDS = 5000;

function int(value, min, max) {
  const n = typeof value === 'number' ? value : (typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN);
  return Number.isInteger(n) && n >= min && n <= max ? n : undefined;
}

function oneOf(value, allowed) {
  return allowed.includes(value) ? value : undefined;
}

/** Clean one raw preset (unknown input). Returns null when it cannot be used (no id or name). */
function sanitizePreset(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, MAX_NAME) : '';
  if (!id || !name) return null;

  const out = { id, name };
  if (Array.isArray(raw.requestIds)) {
    const seen = new Set();
    out.requestIds = raw.requestIds
      .filter(v => typeof v === 'string' && v && !seen.has(v) && (seen.add(v), true))
      .slice(0, MAX_REQUEST_IDS);
  }
  for (const key of ['tags', 'excludeTags']) {
    const tags = sanitizeTags(raw[key]);
    if (tags.length > 0) out[key] = tags;
  }
  const set = (key, value) => { if (value !== undefined) out[key] = value; };
  set('iterations', int(raw.iterations, 1, 100));
  set('delay', int(raw.delay, 0, 5000));
  set('maxRetries', int(raw.maxRetries, 0, 10));
  set('retryDelay', int(raw.retryDelay, 0, 30000));
  set('retryBackoff', oneOf(raw.retryBackoff, ['fixed', 'exponential']));
  set('retryOn', oneOf(raw.retryOn, ['failures', 'errors', 'both']));
  set('budgetMaxMs', int(raw.budgetMaxMs, 1, 3600000));
  set('budgetP95Ms', int(raw.budgetP95Ms, 1, 3600000));
  for (const key of ['executeChildRequests', 'conditionalExecution', 'bail']) {
    if (typeof raw[key] === 'boolean') out[key] = raw[key];
  }
  return out;
}

/** Presets of a collection's `apilix` extension: sanitised, unique ids and names (case-insensitive), capped. */
function readPresets(apilix) {
  const list = apilix && typeof apilix === 'object' && Array.isArray(apilix.presets) ? apilix.presets : [];
  const ids = new Set();
  const names = new Set();
  const out = [];
  for (const raw of list) {
    const preset = sanitizePreset(raw);
    if (!preset || ids.has(preset.id) || names.has(preset.name.toLowerCase())) continue;
    ids.add(preset.id);
    names.add(preset.name.toLowerCase());
    out.push(preset);
    if (out.length >= MAX_PRESETS) break;
  }
  return out;
}

/** Find a preset by id, else by name (case-insensitive). */
function findPreset(presets, ref) {
  const wanted = String(ref ?? '').trim();
  if (!wanted) return undefined;
  return (presets || []).find(p => p.id === wanted)
    || (presets || []).find(p => p.name.toLowerCase() === wanted.toLowerCase());
}

module.exports = { MAX_PRESETS, MAX_NAME, sanitizePreset, readPresets, findPreset };
