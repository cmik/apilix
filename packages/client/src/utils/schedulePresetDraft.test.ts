import { describe, it, expect } from 'vitest';
import type { AppCollection } from '../types';
import { addPresetToCollection, listRequestChoices, removePresets } from './schedulePresetDraft';
import { presetsOf } from './runPresets';

const req = (id: string, name: string) => ({ id, name, request: { method: 'GET', url: { raw: '/' } } });
const col = (extra: Partial<AppCollection> = {}): AppCollection => ({
  _id: 'c1', info: { name: 'Shop', schema: '' },
  item: [req('a', 'List'), { id: 'f1', name: 'Admin', item: [req('b', 'Ban'), { id: 'f2', name: 'Deep', item: [req('c', 'Purge')] }] }, req('d', 'Health')],
  ...extra,
} as unknown as AppCollection);

describe('listRequestChoices', () => {
  it('lists requests in tree order with their folders', () => {
    expect(listRequestChoices(col().item)).toEqual([
      { id: 'a', name: 'List', folder: '' },
      { id: 'b', name: 'Ban', folder: 'Admin' },
      { id: 'c', name: 'Purge', folder: 'Admin / Deep' },
      { id: 'd', name: 'Health', folder: '' },
    ]);
  });
});

describe('addPresetToCollection', () => {
  it('stores the chosen requests in tree order, whatever the pick order, with the options', () => {
    const res = addPresetToCollection(col(), { name: ' Smoke ', requestIds: ['d', 'b'], iterations: 3, delay: 200 }, 'p1');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.preset).toMatchObject({ id: 'p1', name: 'Smoke', requestIds: ['b', 'd'], iterations: 3, delay: 200 });
    expect(presetsOf(res.collection).map(p => p.id)).toEqual(['p1']);
  });

  it('leaves requestIds out when every request is picked, so later requests run too', () => {
    const res = addPresetToCollection(col(), { name: 'All', requestIds: ['a', 'b', 'c', 'd'], iterations: 1, delay: 0 }, 'p1');
    expect(res.ok && res.preset.requestIds).toBeFalsy();
  });

  it('refuses an empty name, a taken name (any case), no request, and ids that are not in the collection', () => {
    const first = addPresetToCollection(col(), { name: 'Smoke', requestIds: ['a'], iterations: 1, delay: 0 }, 'p1');
    if (!first.ok) throw new Error('setup');
    const again = (name: string, requestIds: string[]) => addPresetToCollection(first.collection, { name, requestIds, iterations: 1, delay: 0 }, 'p2');
    expect(again('  ', ['a'])).toMatchObject({ ok: false });
    expect(again('smoke', ['a'])).toMatchObject({ ok: false, error: expect.stringContaining('name') });
    expect(again('Other', [])).toMatchObject({ ok: false, error: 'Select at least one request.' });
    expect(again('Other', ['ghost'])).toMatchObject({ ok: false, error: 'Select at least one request.' });
  });

  it('clamps iterations and delay to what the runner accepts', () => {
    const res = addPresetToCollection(col(), { name: 'X', requestIds: ['a'], iterations: 9999, delay: -5 }, 'p1');
    expect(res.ok && res.preset).toMatchObject({ iterations: 100 });
    expect(res.ok && res.preset.delay).toBeFalsy();
    const nan = addPresetToCollection(col(), { name: 'Y', requestIds: ['a'], iterations: NaN, delay: NaN }, 'p2');
    expect(nan.ok).toBe(true);
  });

  it('does not change the collection it is given', () => {
    const c = col();
    addPresetToCollection(c, { name: 'Z', requestIds: ['a'], iterations: 1, delay: 0 }, 'p1');
    expect(presetsOf(c)).toEqual([]);
  });
});

describe('stored presets are kept as they are', () => {
  it('appends to the stored list, extra fields and odd entries included', () => {
    const odd = { id: 'x', name: 'Odd', requestIds: ['a'], futureField: 42 };
    const c = col({ apilix: { presets: [odd, { id: 'y', name: 'Odd' }] } } as never);
    const res = addPresetToCollection(c, { name: 'New', requestIds: ['a'], iterations: 1, delay: 0 }, 'p1');
    expect(res.ok && (res.collection.apilix!.presets as unknown[]).length).toBe(3);
    expect(res.ok && (res.collection.apilix!.presets as unknown[])[0]).toEqual(odd);
  });

  it('removePresets takes out only the given ids, and drops the apilix key when none is left', () => {
    const one = addPresetToCollection(col(), { name: 'A', requestIds: ['a'], iterations: 1, delay: 0 }, 'p1');
    if (!one.ok) throw new Error('setup');
    const two = addPresetToCollection(one.collection, { name: 'B', requestIds: ['d'], iterations: 1, delay: 0 }, 'p2');
    if (!two.ok) throw new Error('setup');
    expect(presetsOf(removePresets(two.collection, new Set(['p2']))).map(p => p.id)).toEqual(['p1']);
    expect(removePresets(one.collection, new Set(['p1'])).apilix).toBeUndefined();
    expect(removePresets(one.collection, new Set(['nope']))).toBe(one.collection);
  });
});
