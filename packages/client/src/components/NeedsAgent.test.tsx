// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { RequiresAgent, OPEN_LOCAL_AGENT_EVENT } from './NeedsAgent';
import { setAgent } from '../light/agent';

afterEach(() => { cleanup(); localStorage.clear(); sessionStorage.clear(); vi.unstubAllEnvs(); });

describe('feature that needs the local agent', () => {
  it('shows the screen when this is not the web build', () => {
    render(<RequiresAgent feature="Databases" why="x"><div>the panel</div></RequiresAgent>);
    expect(screen.getByText('the panel')).toBeTruthy();
  });

  it('web build without agent: a clear message and a way to the settings; with an agent: the screen', () => {
    vi.stubEnv('VITE_APILIX_LIGHT', '1');
    const opened = vi.fn();
    window.addEventListener(OPEN_LOCAL_AGENT_EVENT, opened);
    render(<RequiresAgent feature="Databases" why="A browser cannot open database connections."><div>the panel</div></RequiresAgent>);
    expect(screen.queryByText('the panel')).toBeNull();
    expect(screen.getByText('Databases needs the local agent')).toBeTruthy();
    fireEvent.click(screen.getByText('Set up the local agent'));
    expect(opened).toHaveBeenCalledTimes(1);
    act(() => setAgent({ url: 'http://127.0.0.1:3001', token: 'tok' }));
    expect(screen.getByText('the panel')).toBeTruthy();
    window.removeEventListener(OPEN_LOCAL_AGENT_EVENT, opened);
  });
});
