// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { baseOf, forgetSpec, markSpecSynced, getSpecSlot, MAX_REMEMBERED_CHARS, onSpecSlotsChanged, pruneSpecs, readSpecSlots, rememberSpec, setPendingSpec, setSpecSource } from './specMemory';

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

describe('specMemory: source and pending version', () => {
  it('keeps the source and an unapplied newer version across a new current specification', () => {
    rememberSpec(WS, 'c1', { name: 'v1', text: 'a' }, 1);
    setSpecSource(WS, 'c1', { url: 'https://example.com/api.json', hostReplacements: [{ from: 'https://x', to: '{{base}}' }], checkOnStart: true });
    setPendingSpec(WS, 'c1', { name: 'v2', text: 'b' }, 2);
    rememberSpec(WS, 'c1', { name: 'other', text: 'c' }, 3);
    const slot = getSpecSlot(WS, 'c1')!;
    expect(slot.source).toEqual({ url: 'https://example.com/api.json', hostReplacements: [{ from: 'https://x', to: '{{base}}' }], checkOnStart: true });
    expect(slot.pending?.text).toBe('b'); // another text became current: the pending one is still newer news
    expect(slot.current.text).toBe('c');
  });

  it('drops the pending version once it becomes the current one', () => {
    rememberSpec(WS, 'c1', { name: 'v1', text: 'a' }, 1);
    setPendingSpec(WS, 'c1', { name: 'v2', text: 'b' }, 2);
    rememberSpec(WS, 'c1', { name: 'v2', text: 'b' }, 3);
    expect(getSpecSlot(WS, 'c1')?.pending).toBeUndefined();
  });

  it('needs a remembered specification to attach a source or a pending version to', () => {
    expect(setSpecSource(WS, 'none', { url: 'https://example.com/x' })).toBe(false);
    expect(setPendingSpec(WS, 'none', { name: '', text: 'b' })).toBe(false);
    rememberSpec(WS, 'c1', { name: 'v1', text: 'a' });
    expect(setPendingSpec(WS, 'c1', { name: '', text: 'x'.repeat(MAX_REMEMBERED_CHARS + 1) })).toBe(false);
  });

  it('clears the source and the pending version, and Forget previous keeps them', () => {
    rememberSpec(WS, 'c1', { name: 'v1', text: 'a' });
    rememberSpec(WS, 'c1', { name: 'v2', text: 'b' });
    setSpecSource(WS, 'c1', { url: 'https://example.com/x' });
    setPendingSpec(WS, 'c1', { name: '', text: 'c' });
    forgetSpec(WS, 'c1', 'previous');
    const slot = getSpecSlot(WS, 'c1')!;
    expect(slot.previous).toBeUndefined();
    expect(slot.source?.url).toBe('https://example.com/x');
    expect(slot.pending?.text).toBe('c');
    setSpecSource(WS, 'c1', undefined);
    setPendingSpec(WS, 'c1', undefined);
    expect(getSpecSlot(WS, 'c1')).toEqual({ current: expect.objectContaining({ text: 'b' }) });
  });

  it('reads a damaged source defensively', () => {
    const cur = { name: 'n', text: 'a', savedAt: 1 };
    const slots = readSpecSlots({
      ok: { current: cur, source: { url: 'javascript:alert(1)', hostReplacements: [{ from: 1, to: 'x' }, { from: 'a', to: 'b' }], selectedRequestIds: ['oa:GET:/x', 5], checkOnStart: 'yes' } },
      bad: { current: cur, source: 'nope' },
    });
    expect(slots.ok.source).toEqual({ hostReplacements: [{ from: 'a', to: 'b' }], selectedRequestIds: ['oa:GET:/x'] });
    expect(slots.bad.source).toBeUndefined();
  });

  it('tells listeners when something is saved', () => {
    let n = 0;
    const off = onSpecSlotsChanged(() => { n++; });
    rememberSpec(WS, 'c1', { name: 'v1', text: 'a' });
    setPendingSpec(WS, 'c1', { name: '', text: 'b' });
    off();
    rememberSpec(WS, 'c1', { name: 'v3', text: 'z' });
    expect(n).toBe(2);
  });

  it('keeps the version an imported collection was built from as its base while other files are looked at', () => {
    rememberSpec(WS, 'c1', { name: 'v1', text: 'a' }, 1);
    setSpecSource(WS, 'c1', { url: 'https://example.com/x', fromImport: true });
    rememberSpec(WS, 'c1', { name: 'look', text: 'b' }, 2);
    rememberSpec(WS, 'c1', { name: 'look2', text: 'c' }, 3);
    const slot = getSpecSlot(WS, 'c1')!;
    expect(slot.current.text).toBe('c');
    expect(slot.base?.text).toBe('a');
    expect(baseOf(slot).text).toBe('a');
  });

  it('has no separate base for a specification that was only loaded in the window', () => {
    rememberSpec(WS, 'c1', { name: 'v1', text: 'a' }, 1);
    rememberSpec(WS, 'c1', { name: 'v2', text: 'b' }, 2);
    const slot = getSpecSlot(WS, 'c1')!;
    expect(slot.base).toBeUndefined();
    expect(baseOf(slot).text).toBe('b');
  });

  it('reads the stored text again only when it changed', () => {
    rememberSpec(WS, 'c1', { name: 'v1', text: 'a' }, 1);
    const first = getSpecSlot(WS, 'c1');
    expect(getSpecSlot(WS, 'c1')).toBe(first); // same object: nothing was parsed again
    rememberSpec(WS, 'c1', { name: 'v2', text: 'b' }, 2);
    expect(getSpecSlot(WS, 'c1')).not.toBe(first);
    localStorage.clear();
    expect(getSpecSlot(WS, 'c1')).toBeUndefined();
  });

  it('marks the pending version as handled: it becomes the reference and the old reference the previous version', () => {
    rememberSpec(WS, 'c1', { name: 'v1', text: 'a' }, 1);
    setSpecSource(WS, 'c1', { url: 'https://example.com/x', fromImport: true });
    rememberSpec(WS, 'c1', { name: 'look', text: 'b' }, 2); // base is now 'a'
    setPendingSpec(WS, 'c1', { name: 'v2', text: 'c' }, 3);
    expect(markSpecSynced(WS, 'c1')).toBe(true);
    const slot = getSpecSlot(WS, 'c1')!;
    expect(slot.current.text).toBe('c');
    expect(slot.previous?.text).toBe('a');
    expect(slot.base).toBeUndefined();
    expect(slot.pending).toBeUndefined();
    expect(slot.source?.url).toBe('https://example.com/x');
    expect(markSpecSynced(WS, 'c1')).toBe(false); // nothing pending any more
  });
});
