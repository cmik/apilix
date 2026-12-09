'use strict';

/**
 * Give each request the authentication it inherits, with the same rule as the app (client utils/treeHelpers.ts):
 * a folder's own authentication replaces what comes from above ("noauth" included, which stops inheritance), and a
 * request takes it when it has none or says "inherit". Returns copies; the input is not modified.
 */
const unset = (auth) => !auth || auth.type === 'inherit';

function applyInheritedAuth(items, inherited, depth = 0) {
  if (!Array.isArray(items) || depth > 64) return items;
  return items.map((item) => {
    if (!item || typeof item !== 'object') return item;
    if (Array.isArray(item.item)) {
      return { ...item, item: applyInheritedAuth(item.item, unset(item.auth) ? inherited : item.auth, depth + 1) };
    }
    if (item.request && typeof item.request === 'object' && unset(item.request.auth) && !unset(inherited)) {
      return { ...item, request: { ...item.request, auth: inherited } };
    }
    return item;
  });
}

module.exports = { applyInheritedAuth };
