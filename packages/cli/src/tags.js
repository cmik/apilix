'use strict';

/**
 * `apilix run --tag <tags> --exclude-tag <tags>`: keep only the requests whose tags
 * (`item.apilix.tags`, folders' tags included) match. Works alone or on top of --preset.
 */

const { applyInheritedAuth, parseTagFilter, hasTagFilter, selectRequestsByTags } = require('@apilix/core');
const { withRequestIds } = require('./request-ids');

/**
 * @param {object} collection  the normalised collection
 * @param {string[]|string|undefined} include  --tag values
 * @param {string[]|string|undefined} exclude  --exclude-tag values
 * @param {{ items: object[]|null, allItems: object[]|null }|null} presetPlan  selection of --preset, if any
 * @returns {null | { filter, items: object[], allItems: object[] }} null when no tag was given.
 * Throws an Error (usage error, exit code 2) for an invalid tag or when no request matches.
 */
function planTags(collection, include, exclude, presetPlan) {
  const filter = parseTagFilter(include, exclude);
  if (filter.invalid.length > 0) {
    throw new Error(`Invalid tag${filter.invalid.length === 1 ? '' : 's'}: ${filter.invalid.map(t => `"${t}"`).join(', ')} (letters, digits and . _ : / -, max 40 characters)`);
  }
  if (!hasTagFilter(filter)) return null;

  // A preset's tree already has an id on every request (see ./request-ids).
  const allItems = presetPlan && presetPlan.allItems
    ? presetPlan.allItems
    : withRequestIds(applyInheritedAuth(collection.item, collection.auth));
  const matching = selectRequestsByTags(allItems, filter);
  let items = matching;
  if (presetPlan && presetPlan.items) {
    const kept = new Set(matching);
    items = presetPlan.items.filter(item => kept.has(item));
  }
  if (items.length === 0) {
    const parts = [];
    if (filter.include.length > 0) parts.push(`--tag ${filter.include.join(',')}`);
    if (filter.exclude.length > 0) parts.push(`--exclude-tag ${filter.exclude.join(',')}`);
    throw new Error(`No request matches ${parts.join(' ')}${presetPlan && presetPlan.items ? ' in the preset' : ''}.`);
  }
  return { filter, items, allItems };
}

module.exports = { planTags };
