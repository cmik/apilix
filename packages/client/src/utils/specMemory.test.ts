// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { forgetSpec, getSpecSlot, MAX_REMEMBERED_CHARS, pruneSpecs, readSpecSlots, rememberSpec } from './specMemory';

const WS = 'ws1';
beforeEach(() => localStorage.clear());

describe('specMemory', () => {
  it('remembers a specification per collection', () => {
    expect(rememberSpec(WS, 'c1', { name: 'v1.yaml', text: 'openapi: 3.0.3' }, 100)).toBe('saved');
    expect(rememberSpec(WS, 'c2', { name: 'other', text: 'swagger: "2.0"' })).toBe('saved');
    expect(getSpecSlot(WS, 'c1')).toEqual({ current: { name: 'v1.yaml', text: 'openapi: 3.0.3', savedAt: 100 } });
    expect(getSpecSlot(WS, 'c2')?.current.text).toBe('swagger: "2.0"');
    expect(getSpecSlot(WS, 'nope')).toBeUndefined();
    expect(getSpecSlot('another-workspace', 'c1')).toBeUndefined();
  });

  it('keeps the specification it replaces as the previous one, and nothing when the text is the same', () => {
    rememberSpec(WS, 'c1', { name: 'v1', text: 'a' }, 1);
    expect(rememberSpec(WS, 'c1', { name: 'v1', text: 'a' }, 2)).toBe('unchanged');
    expect(rememberSpec(WS, 'c1', { name: 'v2', text: 'b' }, 3)).toBe('saved');
    expect(rememberSpec(WS, 'c1', { name: 'v3', text: 'c' }, 4)).toBe('saved');
    const slot = getSpecSlot(WS, 'c1')!;
    expect(slot.current).toMatchObject({ name: 'v3', text: 'c' });
    expect(slot.previous).toMatchObject({ name: 'v2', text: 'b' }); // v1 is gone: one step back only
  });

  it('only renames when the same text comes with another name', () => {
    rememberSpec(WS, 'c1', { name: '', text: 'a' }, 1);
    expect(rememberSpec(WS, 'c1', { name: 'file.yaml', text: 'a' }, 2)).toBe('saved');
    expect(getSpecSlot(WS, 'c1')).toEqual({ current: { name: 'file.yaml', text: 'a', savedAt: 1 } });
  });

  it('does not keep what would fill the browser storage', () => {
    expect(rememberSpec(WS, 'c1', { name: 'big', text: 'x'.repeat(MAX_REMEMBERED_CHARS + 1) })).toBe('too-large');
    expect(getSpecSlot(WS, 'c1')).toBeUndefined();
  });

  it('reports a storage that refuses the write', () => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); };
    try { expect(rememberSpec(WS, 'c1', { name: 'a', text: 'a' })).toBe('unavailable'); } finally { Storage.prototype.setItem = original; }
  });

  it('forgets everything, or only the previous version', () => {
    rememberSpec(WS, 'c1', { name: 'v1', text: 'a' }); rememberSpec(WS, 'c1', { name: 'v2', text: 'b' });
    forgetSpec(WS, 'c1', 'previous');
    expect(getSpecSlot(WS, 'c1')).toMatchObject({ current: { text: 'b' } });
    expect(getSpecSlot(WS, 'c1')?.previous).toBeUndefined();
    forgetSpec(WS, 'c1');
    expect(getSpecSlot(WS, 'c1')).toBeUndefined();
    expect(localStorage.length).toBe(0); // the key itself is removed
  });

  it('drops the specifications of collections that no longer exist', () => {
    rememberSpec(WS, 'c1', { name: '', text: 'a' }); rememberSpec(WS, 'c2', { name: '', text: 'b' });
    pruneSpecs(WS, ['c2']);
    expect(getSpecSlot(WS, 'c1')).toBeUndefined();
    expect(getSpecSlot(WS, 'c2')).toBeDefined();
  });

  it('ignores damaged storage', () => {
    localStorage.setItem(`apilix_collection_specs_${WS}`, '{nope');
    expect(getSpecSlot(WS, 'c1')).toBeUndefined();
    expect(rememberSpec(WS, 'c1', { name: '', text: 'a' })).toBe('saved');
    expect(readSpecSlots(null)).toEqual({});
    expect(readSpecSlots([1])).toEqual({});
    expect(readSpecSlots({ a: 5, b: { current: { text: '' } }, c: { current: { text: 'ok' }, previous: { text: 7 } } })).toEqual({ c: { current: { name: '', text: 'ok', savedAt: 0 } } });
  });
});
