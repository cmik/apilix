'use strict';

/**
 * Database pools shared by queries that can run at the same time. The settings of a connection may hold variables: when
 * they change, a new pool takes the place of the one before, which is closed once no query uses it any more.
 * @param {{ open: (key: string, config: object) => Promise<any>, close: (key: string) => Promise<void> }} deps
 *   `open` gives the pool of this key, made if it is not there; two calls at the same time share it
 */
function createPoolLeases({ open, close }) {
  const users = new Map(); // key -> queries using it now
  const retired = new Set(); // replaced, to be closed
  const closing = new Map();

  function closeUnused(key) {
    if (!retired.has(key) || users.get(key)) return;
    retired.delete(key);
    const done = Promise.resolve().then(() => close(key)).catch(() => {}).then(() => { if (closing.get(key) === done) closing.delete(key); });
    closing.set(key, done);
  }

  return {
    /** `active`: the key each connection uses, for one run. `fn` gets the pool. */
    async use(active, connectionId, key, config, fn) {
      const previous = active.get(connectionId);
      active.set(connectionId, key);
      retired.delete(key);
      users.set(key, (users.get(key) || 0) + 1);
      try {
        if (previous && previous !== key) { retired.add(previous); closeUnused(previous); await closing.get(previous); }
        await closing.get(key);
        return await fn(await open(key, config));
      } finally {
        const left = users.get(key) - 1;
        if (left > 0) users.set(key, left); else users.delete(key);
        // another query may have replaced it meanwhile
        closeUnused(key);
      }
    },
  };
}

module.exports = { createPoolLeases };
