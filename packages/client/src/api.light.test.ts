// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkHealth, getMockStatus, pauseRun, runFlowStream, stopRun } from './api';

const web = vi.hoisted(() => ({ runFlowInBrowser: vi.fn(), pauseWebRun: vi.fn(), stopWebRun: vi.fn() }));
vi.mock('./light/webRunner', () => web);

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

  it('a run of the page is paused and stopped there, even once an agent is connected', async () => {
    vi.stubEnv('VITE_APILIX_LIGHT', '1');
    web.runFlowInBrowser.mockImplementation(async (_p: unknown, onEvent: (e: string, d: unknown) => void) => onEvent('run-id', { runId: 'r1' }));
    await runFlowStream({}, () => {});
    vi.stubEnv('VITE_APILIX_LIGHT', '');
    await pauseRun('r1'); await stopRun('r1');
    expect([web.pauseWebRun.mock.calls, web.stopWebRun.mock.calls]).toEqual([[['r1']], [['r1']]]);
  });
});
