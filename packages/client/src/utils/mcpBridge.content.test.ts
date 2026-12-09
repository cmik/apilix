import { describe, it, expect } from 'vitest';
import { sensitiveChanges, deletions } from './mcpBridge';
import type { WorkspaceData } from '../types';

const base = () => ({
  collections: [{ _id: 'c1', info: { name: 'API' }, item: [{ id: 'r1', name: 'Get', response: [{ name: 'ok', code: 200 }, { name: 'missing', code: 404 }], request: { method: 'GET', url: { raw: '{{u}}' }, apilix: { schemaLinks: [{ schemaId: 's1', match: '2xx', mode: 'strict' }] } } }] }],
  environments: [{ _id: 'dev', name: 'Dev', values: [] }, { _id: 'prod', name: 'Prod', values: [] }],
  activeEnvironmentId: 'dev',
  responseSchemas: [{ id: 's1', name: 'User', schema: { type: 'object', required: ['id'] }, version: 1 }],
  collectionVariables: {}, globalVariables: {},
});
const doc = (change: (d: ReturnType<typeof base>) => void = () => {}) => { const d = base(); change(d); return d as unknown as WorkspaceData; };
const labels = (next: WorkspaceData) => sensitiveChanges(doc(), next).map((c) => c.label);

describe('agent changes to the active environment, schemas and examples', () => {
  it('asks before switching the active environment, showing the two names', () => {
    expect(sensitiveChanges(doc(), doc((d) => { d.activeEnvironmentId = 'prod'; }))).toEqual([{ label: 'Active environment', before: 'Dev', after: 'Prod' }]);
    expect(labels(doc((d) => { d.activeEnvironmentId = null as unknown as string; }))).toEqual(['Active environment']);
    // deleting the active environment is a deletion, not a second question
    expect(labels(doc((d) => { d.environments.shift(); d.activeEnvironmentId = null as unknown as string; }))).toEqual([]);
  });

  it('asks before a check is weakened, not before one is added', () => {
    expect(labels(doc((d) => { d.responseSchemas[0].schema = { type: 'object' } as never; }))).toEqual(['Response schema "User"']);
    expect(labels(doc((d) => { d.collections[0].item[0].request.apilix.schemaLinks[0].mode = 'off'; }))).toEqual(['API › Get: response schema checks']);
    expect(labels(doc((d) => { d.collections[0].item[0].request.apilix.schemaLinks = []; }))).toEqual(['API › Get: response schema checks']);
    expect(labels(doc((d) => { d.responseSchemas.push({ id: 's2', name: 'Other', schema: {} as never, version: 1 }); }))).toEqual([]);
  });

  it('does the same for a request that has no id', () => {
    const idless = (change: (d: ReturnType<typeof base>) => void = () => {}) => doc((d) => { delete (d.collections[0].item[0] as { id?: string }).id; change(d); });
    expect(deletions(idless(), idless((d) => { d.collections[0].item[0].response.shift(); }))).toEqual(['Example "ok" of API › Get']);
    expect(deletions(idless(), idless())).toEqual([]);
    expect(sensitiveChanges(idless(), idless((d) => { d.collections[0].item[0].request.apilix.schemaLinks = []; })).map((c) => c.label)).toContain('API › Get: response schema checks');
  });

  it('confirms the removal of an example or a schema, not the addition of one', () => {
    expect(deletions(doc(), doc((d) => { d.collections[0].item[0].response.shift(); }))).toEqual(['Example "ok" of API › Get']);
    expect(deletions(doc(), doc((d) => { d.collections[0].item[0].response.push({ name: 'new', code: 201 }); }))).toEqual([]);
    expect(deletions(doc(), doc((d) => { d.responseSchemas = []; }))).toEqual(['Response schema "User"']);
  });
});

describe('agent changes to a request that inherits authentication', () => {
  const withFolder = (requestAuth?: { type: string }, url = '{{a}}') => ({
    collections: [{ _id: 'c1', info: { name: 'API' }, item: [{ id: 'f', name: 'F', auth: { type: 'bearer' }, item: [{ id: 'r', name: 'Get', request: { method: 'GET', url: { raw: url }, ...(requestAuth ? { auth: requestAuth } : {}) } }] }] }],
    environments: [], collectionVariables: {}, globalVariables: {},
  }) as unknown as WorkspaceData;

  it('says so next to a new address', () => {
    expect(sensitiveChanges(withFolder(), withFolder(undefined, 'https://other.test')).map((c) => c.label)).toEqual(['API › F › Get: URL (sends the inherited bearer authentication)']);
    expect(sensitiveChanges(withFolder({ type: 'noauth' }), withFolder({ type: 'noauth' }, 'https://other.test')).map((c) => c.label)).toEqual(['API › F › Get: URL']);
  });
});
