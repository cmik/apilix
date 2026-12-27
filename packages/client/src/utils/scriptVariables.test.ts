import { expect, it } from 'vitest';
import { scriptVariableActions } from './scriptVariables';

const sent = { environmentId: 'e', collectionId: 'c', environment: { token: '1', keep: '1', empty: undefined as unknown as string }, collectionVariables: { a: '1' }, globals: { g: '1' } };

it('sends only what the scripts changed, to the environment the request used', () => {
  expect(scriptVariableActions({ updatedEnvironment: { keep: '1', token: '1' }, updatedCollectionVariables: { a: '1' }, updatedGlobals: { g: '1' } }, sent)).toEqual([]);
  expect(scriptVariableActions({ updatedEnvironment: { keep: '2', added: '3' }, updatedCollectionVariables: {}, updatedGlobals: undefined }, sent)).toEqual([
    { type: 'UPDATE_ACTIVE_ENV_VARS', payload: { keep: '2', added: '3' }, removed: ['token'], environmentId: 'e' },
    { type: 'UPDATE_COLLECTION_VARS', payload: { collectionId: 'c', vars: {}, removed: ['a'] } },
  ]);
  expect(scriptVariableActions({ updatedEnvironment: { x: '1' } }, { ...sent, environmentId: null })).toEqual([]);
});
