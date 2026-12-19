import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from './randomId';

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
afterEach(() => vi.unstubAllGlobals());

describe('randomUUID', () => {
  it('uses crypto.randomUUID when the page is in a secure context', () => {
    vi.stubGlobal('crypto', { randomUUID: () => 'native-id' });
    expect(randomUUID()).toBe('native-id');
  });

  it('falls back to getRandomValues over plain http (no crypto.randomUUID): valid v4, all different', () => {
    vi.stubGlobal('crypto', { getRandomValues: (a: Uint8Array) => { for (let i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256); return a; } });
    const ids = new Set(Array.from({ length: 200 }, () => randomUUID()));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(V4);
  });

  it('sets the version and variant bits whatever the random bytes are', () => {
    vi.stubGlobal('crypto', { getRandomValues: (a: Uint8Array) => { a.fill(0xff); return a; } });
    expect(randomUUID()).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
    vi.stubGlobal('crypto', { getRandomValues: (a: Uint8Array) => { a.fill(0); return a; } });
    expect(randomUUID()).toBe('00000000-0000-4000-8000-000000000000');
  });

  it('still returns a valid id with no crypto at all', () => {
    vi.stubGlobal('crypto', undefined);
    expect(randomUUID()).toMatch(V4);
  });
});
