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
    .toEqual({ operation: 'script', script: 'mine', apilixPendingScript: 's2', apilixPendingSync: true, maxTimeMS: 1 }); // both are kept
  expect(rebaseEdit({ method: 'MONGO', bodyRaw: '{ half' }, was, now).bodyRaw).toBe('{ half');
});

it('ignores what a save would not keep', () => {
  // the raw body left after a switch to a form is not an edit
  const saved = (e: { method: string; bodyRaw: string; bodyMode: string; form: string }) => ({ ...e, bodyRaw: e.bodyMode === 'raw' ? e.bodyRaw : '' });
  const was = { method: 'POST', bodyMode: 'form', bodyRaw: '', bodyForm: 'a', form: '' };
  const now = { ...was, bodyForm: 'b' };
  expect(rebaseEdit({ ...was, bodyRaw: 'left' }, was, now, { saved: saved as never })).toEqual(now);
  expect(rebaseEdit({ ...was, bodyForm: 'mine' }, was, now, { saved: saved as never }).bodyForm).toBe('mine');
});

it('takes a request that became another type whole', () => {
  const kindOf = (m: string) => (m === 'MONGO' ? m : 'http');
  const was = { method: 'POST', bodyRaw: '{}', testScript: '' };
  const now = { method: 'MONGO', bodyRaw: '{"operation":"find"}', testScript: '' };
  expect(rebaseEdit({ method: 'POST', bodyRaw: '{"a":1}', testScript: 'mine()' }, was, now, { kindOf })).toEqual({ ...now, testScript: 'mine()' });
  expect(rebaseEdit({ ...was, bodyRaw: '{"a":1}' }, was, { ...was, method: 'PUT' }, { kindOf })).toEqual({ ...was, method: 'PUT', bodyRaw: '{"a":1}' });
});
