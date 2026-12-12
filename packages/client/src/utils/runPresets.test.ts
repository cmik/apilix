import { describe, it, expect } from 'vitest';
import { presetsOf, presetNameTaken, buildPreset, resolvePreset, withPresets, DEFAULT_PRESET_OPTIONS } from './runPresets';
import type { AppCollection, RunPreset } from '../types';

const req = (id: string) => ({ id, name: id, request: { method: 'GET', url: `http://x/${id}` } });
const collection = (apilix?: AppCollection['apilix']): AppCollection => ({
  _id: 'c1',
  info: { name: 'C', schema: '' },
  item: [req('a'), { id: 'f', name: 'F', item: [req('b'), req('c')] }],
  ...(apilix ? { apilix } : {}),
}) as unknown as AppCollection;

describe('runPresets', () => {
  it('reads sanitised presets, without duplicates', () => {
    const col = collection({ presets: [
      { id: 'p1', name: 'Smoke', iterations: 500 },
      { id: 'p2', name: 'smoke' },
      { id: '', name: 'x' },
    ] as unknown as RunPreset[] });
    expect(presetsOf(col)).toEqual([{ id: 'p1', name: 'Smoke' }]);
    expect(presetsOf(undefined)).toEqual([]);
  });

  it('checks names case-insensitively, ignoring the preset being renamed', () => {
    const presets = [{ id: 'p1', name: 'Smoke' }];
    expect(presetNameTaken(presets, ' smoke ')).toBe(true);
    expect(presetNameTaken(presets, 'SMOKE', 'p1')).toBe(false);
    expect(presetNameTaken(presets, 'Full')).toBe(false);
  });

  it('leaves requestIds out when every request runs in tree order', () => {
    const p = buildPreset('p1', 'All', collection(), ['a', 'b', 'c'], DEFAULT_PRESET_OPTIONS)!;
    expect(p.requestIds).toBeUndefined();
    expect(p.budgetMaxMs).toBeUndefined();
    expect(p.iterations).toBe(1);
  });

  it('stores a partial or reordered selection and the options, keeping fields the Runner does not show', () => {
    const p = buildPreset('p1', 'Some', collection(), ['c', 'a'],
      { ...DEFAULT_PRESET_OPTIONS, iterations: 3, budgetMaxMs: 800, retryOn: 'errors' },
      { id: 'p1', name: 'Old', bail: true })!;
    expect(p).toMatchObject({ id: 'p1', name: 'Some', requestIds: ['c', 'a'], iterations: 3, budgetMaxMs: 800, retryOn: 'errors', bail: true });
    expect(buildPreset('p2', 'Reordered', collection(), ['b', 'a', 'c'], DEFAULT_PRESET_OPTIONS)!.requestIds).toEqual(['b', 'a', 'c']);
  });

  it('resolves a preset: existing requests in order, missing count, defaults for absent options', () => {
    const r = resolvePreset({ id: 'p', name: 'P', requestIds: ['c', 'gone', 'a'], delay: 50 }, collection());
    expect(r.order).toEqual(['c', 'a']);
    expect(r.missing).toBe(1);
    expect(r.options).toEqual({ ...DEFAULT_PRESET_OPTIONS, delay: 50 });
    expect(resolvePreset({ id: 'p', name: 'P' }, collection()).order).toEqual(['a', 'b', 'c']);
  });

  it('replaces the presets and keeps the rest of the apilix extension', () => {
    const schemas = [{ id: 's' }] as unknown as NonNullable<AppCollection['apilix']>['schemas'];
    const col = collection({ schemas, presets: [{ id: 'p1', name: 'A' }] });
    expect(withPresets(col, [{ id: 'p2', name: 'B' }]).apilix).toEqual({ schemas, presets: [{ id: 'p2', name: 'B' }] });
    expect(withPresets(col, []).apilix).toEqual({ schemas });
    expect('apilix' in withPresets(collection({ presets: [{ id: 'p1', name: 'A' }] }), [])).toBe(false);
  });

  it('stores a tag filter instead of the requests, so later tagged requests run too', () => {
    const col = collection();
    const tagged = { ...col, item: [{ ...req('a'), apilix: { tags: ['smoke'] } }, ...col.item.slice(1)] } as AppCollection;
    const p = buildPreset('p1', 'Smoke', tagged, ['a'], DEFAULT_PRESET_OPTIONS, { id: 'p1', name: 'Old', requestIds: ['x'], tags: ['old'] },
      { include: ['smoke'], exclude: ['slow'] })!;
    expect(p.requestIds).toBeUndefined();
    expect(p.tags).toEqual(['smoke']);
    expect(p.excludeTags).toEqual(['slow']);
    // no filter: stale tags of the base preset are dropped
    const plain = buildPreset('p1', 'Smoke', tagged, ['c'], DEFAULT_PRESET_OPTIONS, { id: 'p1', name: 'Old', tags: ['old'] })!;
    expect(plain.tags).toBeUndefined();
    expect(plain.requestIds).toEqual(['c']);
  });

  it('resolves a preset with tags: tree order, or the preset order narrowed by the tags', () => {
    const col = {
      ...collection(),
      item: [
        { ...req('a'), apilix: { tags: ['smoke'] } },
        { id: 'f', name: 'F', apilix: { tags: ['slow'] }, item: [{ ...req('b'), apilix: { tags: ['smoke'] } }, req('c')] },
      ],
    } as unknown as AppCollection;
    const byTags = resolvePreset({ id: 'p', name: 'P', tags: ['smoke'], excludeTags: ['slow'] }, col);
    expect(byTags.order).toEqual(['a']);
    expect(byTags.tagFilter).toEqual({ include: ['smoke'], exclude: ['slow'] });
    const narrowed = resolvePreset({ id: 'p', name: 'P', requestIds: ['c', 'b', 'a', 'gone'], tags: ['smoke'] }, col);
    expect(narrowed.order).toEqual(['b', 'a']);
    expect(narrowed.missing).toBe(1);
    expect(narrowed.tagFilter).toEqual({ include: [], exclude: [] });
  });

  it('builds a filter-only preset even when the filter matches no request today', () => {
    const p = buildPreset('p1', 'Later', collection(), [], DEFAULT_PRESET_OPTIONS, undefined, { include: ['nightly'], exclude: [] })!;
    expect(p.tags).toEqual(['nightly']);
    expect(p.requestIds).toBeUndefined();
    const r = resolvePreset(p, collection());
    expect(r.order).toEqual([]);
    expect(r.tagFilter).toEqual({ include: ['nightly'], exclude: [] });
  });
});
