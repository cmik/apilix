'use strict';

/**
 * Copy of a collection tree where every request has an id.
 *
 * The runner orders the selected requests (`collection.item`) by id and always appends the
 * requests of `allCollectionItems` that have no id. Any CLI selection (--preset, --tag) must
 * therefore give every request an id, or an id-less request outside the selection would still run.
 */
function withRequestIds(items, counter = { n: 0 }) {
  return (items || []).map(item => {
    if (!item || typeof item !== 'object') return item;
    if (Array.isArray(item.item)) return { ...item, item: withRequestIds(item.item, counter) };
    if (item.request && !item.id) return { ...item, id: `apilix-cli-request-${++counter.n}` };
    return item;
  });
}

module.exports = { withRequestIds };
