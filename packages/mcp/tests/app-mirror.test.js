'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAppMirror } = require('../src/app-mirror');

test('concurrent calls can refresh and read the copy of the app workspace', async () => {
  let version = 0;
  let changing = false;
  const call = async (dir, method) => {
    if (method === 'workspace.list') return [{ id: 'w1', name: 'W', active: true }];
    if (changing) version += 1;
    return { name: 'W', doc: { collections: [{ _id: 'c1', info: { name: `C${version}` }, item: [] }], environments: [] } };
  };
  const mirror = await createAppMirror({ dataDir: '/unused', maxFileBytes: 1024 * 1024, call });
  try {
    await mirror.refresh();
    const oneCall = async () => {
      await mirror.refresh();
      const entry = await mirror.provider.loadCollection('W.workspace.json#0');
      assert.match(entry.value.info.name, /^C\d+$/);
    };
    for (const withChanges of [false, true]) {
      changing = withChanges;
      for (let round = 0; round < 10; round += 1) await Promise.all(Array.from({ length: 12 }, oneCall));
    }
  } finally { mirror.cleanupTmpSync(); }
});
