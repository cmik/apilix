// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkHealth, getMockStatus } from './api';

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('api.ts in the web version', () => {
  it('server calls fail at once, before any request leaves the page', async () => {
    vi.stubEnv('VITE_APILIX_LIGHT', '1');
    const open = vi.fn();
    vi.stubGlobal('XMLHttpRequest', open);
    vi.stubGlobal('fetch', open);
    expect(await checkHealth()).toBe(false);
    await expect(getMockStatus()).rejects.toThrow(/not available in the web version/);
    expect(open).not.toHaveBeenCalled();
  });
});
