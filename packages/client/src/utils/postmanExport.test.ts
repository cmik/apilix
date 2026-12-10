// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { buildPostmanExport } from './postmanExport';
import { parseCollectionFile } from '../store';
import type { AppCollection } from '../types';

const collection = (apilix?: AppCollection['apilix']): AppCollection => ({
  _id: 'c1',
  info: { name: 'Shop', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
  item: [{ id: 'r1', name: 'Login', request: { method: 'GET', url: 'http://x/login' } }],
  ...(apilix ? { apilix } : {}),
} as unknown as AppCollection);

const presets = [{ id: 'p1', name: 'Smoke', requestIds: ['r1'], iterations: 2 }];

describe('buildPostmanExport apilix extension', () => {
  it('exports run presets even when no response schema is used', () => {
    const out = buildPostmanExport(collection({ presets }));
    expect(out.apilix).toEqual({ presets });
  });

  it('has no apilix field when there is nothing to carry', () => {
    expect('apilix' in buildPostmanExport(collection())).toBe(false);
  });

  it('presets survive an export followed by an import', async () => {
    const exported = buildPostmanExport(collection({ presets }));
    const { collection: imported } = await parseCollectionFile(JSON.parse(JSON.stringify(exported)));
    expect(imported.apilix?.presets).toEqual(presets);
    expect(imported.item[0].id).toBe('r1');
  });
});
