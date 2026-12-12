'use strict';

/**
 * `apilix run --preset <name|id>`: replay a run preset stored in the collection
 * (`collection.apilix.presets`). Kept apart from index.js, which is already very long.
 */

const { flattenItems, applyInheritedAuth, readPresets, findPreset } = require('@apilix/core');
const { withRequestIds } = require('./request-ids');

// preset field -> [CLI option key as commander names it, args property, how to write it]
const OPTION_MAP = [
  ['iterations', 'iterations', 'iterations', String],
  ['delay', 'delay', 'delay', String],
  ['maxRetries', 'retry', 'maxRetries', String],
  ['retryDelay', 'retryDelay', 'retryDelay', String],
  ['retryBackoff', 'retryBackoff', 'retryBackoff', String],
  ['retryOn', 'retryOn', 'retryOn', String],
  ['bail', 'bail', 'bail', Boolean],
  ['executeChildRequests', 'executeChildRequests', 'executeChildRequests', Boolean],
  ['conditionalExecution', 'conditionalExecution', 'conditionalExecution', Boolean],
  ['budgetMaxMs', 'budgetMaxMs', 'budgetMaxMs', String],
  ['budgetP95Ms', 'budgetP95Ms', 'budgetP95Ms', String],
  // tag filter: applied by planTags (./tags) once the preset's values are in `args`
  ['tags', 'tag', 'tags', v => [...v]],
  ['excludeTags', 'excludeTag', 'excludeTags', v => [...v]],
];

/**
 * @param {object} collection  the normalised collection
 * @param {string} ref         preset name or id
 * @param {Set<string>} cliSet names of the options typed on the command line (they win over the preset)
 * @returns {{ preset, args: object, items: object[]|null, allItems: object[]|null, warnings: string[] }}
 * `args` holds the option values the preset provides (only those not typed on the command line).
 * `items` is the flat, ordered list of requests to run (null = the whole collection).
 * Throws an Error (usage error, exit code 2) when the preset does not exist or selects nothing.
 */
function planPreset(collection, ref, cliSet) {
  const presets = readPresets(collection.apilix);
  const preset = findPreset(presets, ref);
  if (!preset) {
    const available = presets.length > 0 ? presets.map(p => `"${p.name}"`).join(', ') : 'none';
    throw new Error(`Preset "${ref}" not found in this collection. Available presets: ${available}`);
  }

  const args = {};
  for (const [field, cliKey, argKey, write] of OPTION_MAP) {
    if (preset[field] === undefined || cliSet.has(cliKey)) continue;
    args[argKey] = write(preset[field]);
  }

  const warnings = [];
  let items = null;
  let allItems = null;
  if (Array.isArray(preset.requestIds)) {
    allItems = withRequestIds(applyInheritedAuth(collection.item, collection.auth));
    const byId = new Map(flattenItems(allItems).filter(i => i.id).map(i => [i.id, i]));
    const missing = preset.requestIds.filter(id => !byId.has(id));
    items = preset.requestIds.filter(id => byId.has(id)).map(id => byId.get(id));
    if (items.length === 0) {
      throw new Error(`Preset "${preset.name}" selects no request that exists in this collection (${missing.length} unknown id${missing.length === 1 ? '' : 's'}).`);
    }
    if (missing.length > 0) {
      warnings.push(`Preset "${preset.name}": ${missing.length} selected request(s) no longer exist in the collection and are skipped.`);
    }
  }
  return { preset, args, items, allItems, warnings };
}

module.exports = { planPreset };
