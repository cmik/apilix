// @vitest-environment jsdom

import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

vi.mock('../store', () => ({
  useApp: () => ({
    state: { consoleLogs: [], terminalSession: { connected: false, sessionId: null }, settings: {}, workspaces: [], ai: {} },
    dispatch: () => {},
    secretSet: new Set<string>(),
  }),
}));
vi.mock('@xterm/xterm', () => ({ Terminal: class {} }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class {} }));
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));
vi.mock('./AgentJournal', () => ({ default: () => <div>journal</div> }));

import ConsolePanel from './ConsolePanel';

type StateCb = (s: { enabled: boolean }) => void;
function desktop(enabled: boolean) {
  const listeners: StateCb[] = [];
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    mcpGetAccess: () => Promise.resolve({ enabled }),
    mcpSetAccess: () => Promise.resolve(enabled),
    mcpOnRequest: () => () => {},
    mcpRespond: () => {},
    mcpOnState: (cb: StateCb) => { listeners.push(cb); return () => {}; },
  };
  return { set: (v: boolean) => act(() => { listeners.forEach(l => l({ enabled: v })); }) };
}

const panel = (mode: 'console' | 'agent', onModeChange = vi.fn()) => (
  <ConsolePanel height={200} onHeightChange={() => {}} onClose={() => {}} theme="dark" mode={mode} onModeChange={onModeChange} />
);

describe('ConsolePanel Agent tab', () => {
  afterEach(() => { cleanup(); delete (window as unknown as { electronAPI?: unknown }).electronAPI; });

  it('is hidden while agent access is off', async () => {
    desktop(false);
    render(panel('console'));
    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'Agent' })).toBeNull();
  });

  it('is shown while agent access is on, and goes away when it is switched off', async () => {
    const d = desktop(true);
    render(panel('console'));
    await act(async () => {});
    expect(screen.getByRole('button', { name: 'Agent' })).toBeInTheDocument();
    d.set(false);
    expect(screen.queryByRole('button', { name: 'Agent' })).toBeNull();
  });

  it('a failed answer counts as off, and the Agent view falls back to the console', async () => {
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      mcpGetAccess: () => Promise.reject(new Error('no channel')), mcpSetAccess: () => Promise.resolve(false),
      mcpOnRequest: () => () => {}, mcpRespond: () => {}, mcpOnState: () => () => {},
    };
    const onModeChange = vi.fn();
    render(panel('agent', onModeChange));
    await act(async () => {});
    expect(onModeChange).toHaveBeenCalledWith('console');
  });

  it('a state event that arrives before the first answer wins over that answer', async () => {
    let push: StateCb = () => {};
    let answer: (v: { enabled: boolean }) => void = () => {};
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      mcpGetAccess: () => new Promise(r => { answer = r; }), mcpSetAccess: () => Promise.resolve(false),
      mcpOnRequest: () => () => {}, mcpRespond: () => {}, mcpOnState: (cb: StateCb) => { push = cb; return () => {}; },
    };
    render(panel('console'));
    act(() => push({ enabled: false }));
    await act(async () => { answer({ enabled: true }); });
    expect(screen.queryByRole('button', { name: 'Agent' })).toBeNull();
  });

  it('is not there in the web app', () => {
    render(panel('console'));
    expect(screen.queryByRole('button', { name: 'Agent' })).toBeNull();
  });

  it('falls back to the console when access is switched off while the Agent view is open', async () => {
    const d = desktop(true);
    const onModeChange = vi.fn();
    render(panel('agent', onModeChange));
    await act(async () => {});
    expect(onModeChange).not.toHaveBeenCalled();
    d.set(false);
    expect(onModeChange).toHaveBeenCalledWith('console');
  });
});
