import { vi, describe, it, expect } from 'vitest';

vi.mock('../api', () => ({ API_BASE: '/api', executeRequest: vi.fn() }));
vi.mock('./storageDriver', () => ({}));
vi.mock('./snapshotEngine', () => ({}));

import { workspaceDataFromState } from './workspaceDataFromState';
import { initialState } from '../store';

describe('workspaceDataFromState', () => {
  it('keeps the response schemas and the database connections of the workspace', () => {
    const schema = { id: 's1', name: 'User', schema: { type: 'object' }, createdAt: '', updatedAt: '', version: 1 } as never;
    const db = { id: 'd1', name: 'db' } as never;
    const data = workspaceDataFromState({ ...initialState, responseSchemas: [schema], databases: [db], activeDatabaseId: 'd1' }, []);
    expect(data.responseSchemas).toEqual([schema]);
    expect(data.databases).toEqual([db]);
    expect(data.activeDatabaseId).toBe('d1');
  });

  it('has a key for every field the state keeps in a workspace', () => {
    const keys = Object.keys(workspaceDataFromState(initialState, [])).sort();
    expect(keys).toEqual(['activeDatabaseId', 'activeEnvironmentId', 'collectionVariables', 'collections', 'cookieJar', 'databases',
      'environments', 'flows', 'globalVariableMeta', 'globalVariables', 'mockCollections', 'mockPort', 'mockRoutes', 'responseSchemas']);
  });
});

describe('workspaceDataForSync', () => {
  it('leaves out the open database, a choice of this device, and keeps the rest', async () => {
    const { workspaceDataForSync } = await import('./workspaceDataFromState');
    const data = workspaceDataForSync({ ...initialState, activeDatabaseId: 'd1' }, []);
    expect('activeDatabaseId' in data).toBe(false);
    expect(data.responseSchemas).toBeDefined();
    expect(data.databases).toBeDefined();
  });
});
