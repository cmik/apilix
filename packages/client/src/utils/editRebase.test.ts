import { expect, it } from 'vitest';
import { rebaseEdit } from './editRebase';

const before = { method: 'GET', bodyRaw: '', url: '/a', queryParams: [] as unknown[], authType: 'bearer', authBearer: 't', testScript: 'old()', headers: [{ key: 'x' }], timeout: undefined as number | undefined };
const after = { ...before, url: '/a?y=2', queryParams: [{ y: 2 }], authType: 'basic', testScript: '', headers: [{ key: 'y' }], timeout: 5 };

it('keeps the edited fields and takes the new value of the others', () => {
  expect(rebaseEdit({ ...before, headers: [{ key: 'mine' }] }, before, after)).toEqual({ ...after, headers: [{ key: 'mine' }] });
});

it('keeps fields that go together together', () => {
  expect(rebaseEdit({ ...before, url: '/a2' }, before, after)).toEqual({ ...after, url: '/a2', queryParams: [] });
  expect(rebaseEdit({ ...before, authBearer: 'mine' }, before, after)).toEqual({ ...after, authType: 'bearer', authBearer: 'mine' });
});

it('looks inside the MongoDB configuration, script included', () => {
  const mongo = (cfg: object) => ({ method: 'MONGO', bodyRaw: JSON.stringify(cfg) });
  const was = mongo({ operation: 'script', script: 's1', maxTimeMS: 1 });
  const now = mongo({ operation: 'script', apilixPendingScript: 's2', apilixPendingSync: true, maxTimeMS: 1 });
  expect(JSON.parse(rebaseEdit(mongo({ operation: 'script', script: 's1', maxTimeMS: 9 }), was, now).bodyRaw))
    .toEqual({ operation: 'script', apilixPendingScript: 's2', apilixPendingSync: true, maxTimeMS: 9 });
  expect(JSON.parse(rebaseEdit(mongo({ operation: 'script', script: 'mine', maxTimeMS: 1 }), was, now).bodyRaw))
    .toEqual({ operation: 'script', script: 'mine', maxTimeMS: 1 });
  expect(rebaseEdit({ method: 'MONGO', bodyRaw: '{ half' }, was, now).bodyRaw).toBe('{ half');
});
