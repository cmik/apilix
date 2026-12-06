import { describe, it, expect } from 'vitest';
import { redactDoc, restoreSecrets, revisionOf, PLACEHOLDER } from './mcpBridge';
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
});
