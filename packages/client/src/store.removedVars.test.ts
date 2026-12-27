// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { appReducer, initialState } from './store';

it('variables a script removed leave the store, others stay', () => {
  const row = (key: string, enabled = true) => ({ key, value: '1', enabled });
  let s = { ...initialState, activeEnvironmentId: 'e', environments: [{ _id: 'e', name: 'E', values: [row('token'), row('token', false), row('mine')] }],
    globalVariables: { g: '1', h: '1' }, globalVariableMeta: { g: { secret: true } }, collectionVariables: { c: { a: '1', b: '1' } } };
  s = appReducer(s, { type: 'UPDATE_ACTIVE_ENV_VARS', payload: { mine: '2' }, removed: ['token'] }) as typeof s;
  expect(s.environments[0].values).toEqual([row('token', false), { ...row('mine'), value: '2' }]);
  const before = s.environments;
  s = appReducer({ ...s, activeEnvironmentId: 'other' }, { type: 'UPDATE_ACTIVE_ENV_VARS', payload: {}, removed: ['mine'], environmentId: 'e' }) as typeof s;
  expect(s.environments[0].values).toEqual(before[0].values.slice(0, 1));
  s = appReducer(s, { type: 'UPDATE_GLOBAL_VARS', payload: { h: '1' }, removed: ['g'] }) as typeof s;
  expect([s.globalVariables, s.globalVariableMeta]).toEqual([{ h: '1' }, {}]);
  s = appReducer(s, { type: 'UPDATE_COLLECTION_VARS', payload: { collectionId: 'c', vars: {}, removed: ['a'] } }) as typeof s;
  expect(s.collectionVariables.c).toEqual({ b: '1' });
});
