import { describe, it, expect } from 'vitest';
import { redactDoc, restoreSecrets, revisionOf, dirtyTabConflicts, secretValuesOf, PLACEHOLDER } from './mcpBridge';
import type { WorkspaceData } from '../types';

const doc = (): WorkspaceData => ({
  collections: [{ _id: 'c1', info: { name: 'A' }, item: [], variable: [{ key: 'tok', value: 'S3', type: 'secret' }, { key: 'host', value: 'h' }] }],
  environments: [{ id: 'e1', name: 'E', values: [{ key: 'pw', value: 'hunter2', enabled: true, secret: true }, { key: 'u', value: 'bob', enabled: true }] }],
  activeEnvironmentId: null, databases: [],
  collectionVariables: { c1: { tok: 'S3', host: 'h' } },
  globalVariables: { g: 'secret-g', k: 'plain' }, globalVariableMeta: { g: { secret: true } },
  cookieJar: {}, mockCollections: [], mockRoutes: [], mockPort: 3002, responseSchemas: [],
} as unknown as WorkspaceData);

describe('mcpBridge', () => {
  it('redacts every secret value and nothing else', () => {
    const r = JSON.stringify(redactDoc(doc()));
    for (const s of ['hunter2', 'S3', 'secret-g']) expect(r).not.toContain(s);
    expect(r).toContain('bob'); expect(r).toContain('plain');
  });
  it('does not touch the input', () => {
    const d = doc(); redactDoc(d);
    expect(d.environments[0].values[0].value).toBe('hunter2');
  });
  it('puts the real secrets back, and never accepts a value from outside', () => {
    const cur = doc();
    const back = redactDoc(cur) as any;
    back.environments[0].values.push({ key: 'new', value: 'x'.concat(PLACEHOLDER), enabled: true, secret: true });
    back.environments[0].values.push({ key: 'fresh', value: PLACEHOLDER, enabled: true, secret: true });
    back.globalVariables.k = 'changed';
    const out = restoreSecrets(back, cur) as any;
    expect(out.environments[0].values[0].value).toBe('hunter2');
    expect(out.environments[0].values.find((v: any) => v.key === 'fresh').value).toBe('');
    expect(out.collections[0].variable[0].value).toBe('S3');
    expect(out.collectionVariables.c1.tok).toBe('S3');
    expect(out.globalVariables.g).toBe('secret-g');
    expect(out.globalVariables.k).toBe('changed');
  });
  it('gives a stable revision', async () => {
    const a = await revisionOf(redactDoc(doc()));
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(await revisionOf(redactDoc(doc()))).toBe(a);
  });

  it('lists the secret values by owner, and only those', () => {
    const s = secretValuesOf(doc());
    expect(s.environments).toEqual({ e1: { pw: 'hunter2' } });
    expect(s.collections).toEqual({ c1: { tok: 'S3' } });
    expect(s.globals).toEqual({ g: 'secret-g' });
  });

  describe('dirtyTabConflicts', () => {
    const withItems = (): WorkspaceData => {
      const d = doc() as any;
      d.collections[0].item = [{ id: 'r1', name: 'One', request: { method: 'GET', url: 'a' } }, { id: 'r2', name: 'Two', request: { method: 'GET', url: 'b' } }];
      return d as WorkspaceData;
    };
    const tab = (id: string, itemId: string, name: string) => ({ id, collectionId: 'c1', item: { id: itemId, name }, response: null, isLoading: false }) as any;
    const tabs = [tab('t1', 'r1', 'One'), tab('t2', 'r2', 'Two'), { ...tab('t3', 'draft', 'Draft') }];
    const dirty = new Set(['t1', 't2', 't3']);

    it('flags only the dirty tabs whose request changes', () => {
      const cur = withItems(); const next = JSON.parse(JSON.stringify(cur)) as any;
      next.collections[0].item[0].request.url = 'changed';
      expect(dirtyTabConflicts(tabs, dirty, cur, next)).toEqual(['One']);
    });
    it('flags a deleted request, ignores clean tabs and drafts', () => {
      const cur = withItems(); const next = JSON.parse(JSON.stringify(cur)) as any;
      next.collections[0].item.splice(1, 1);
      expect(dirtyTabConflicts(tabs, dirty, cur, next)).toEqual(['Two']);
      expect(dirtyTabConflicts(tabs, new Set(['t3']), cur, next)).toEqual([]);
      expect(dirtyTabConflicts(tabs, new Set(), cur, next)).toEqual([]);
    });
    it('does not flag unrelated changes', () => {
      const cur = withItems(); const next = JSON.parse(JSON.stringify(cur)) as any;
      next.globalVariables.k = 'x';
      expect(dirtyTabConflicts(tabs, dirty, cur, next)).toEqual([]);
    });
  });
});
