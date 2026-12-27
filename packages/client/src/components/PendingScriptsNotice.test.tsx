// @vitest-environment jsdom
import { describe, expect, it, afterEach, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import PendingScriptsNotice from './PendingScriptsNotice';
import * as agent from '../light/agent';

afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const scripts = [{ where: 'Col', kind: 'test', code: 'apx.sendRequest("https://example.com")' }];
const open = () => { render(<PendingScriptsNotice scripts={scripts} onEnable={() => {}} />); fireEvent.click(screen.getByText('Review')); };

describe('PendingScriptsNotice', () => {
  it('summarises what the scripts appear to do and says it can miss things', () => {
    open();
    expect(screen.getByText('sends requests of its own (1 of 1)')).toBeTruthy();
    expect(screen.getByText(/can miss things/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('warns when an agent address is saved but its token is not in this tab', () => {
    vi.stubEnv('VITE_APILIX_LIGHT', '1');
    vi.spyOn(agent, 'getAgent').mockReturnValue(null);
    vi.spyOn(agent, 'getSavedAgentUrl').mockReturnValue('http://127.0.0.1:3001');
    open();
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  it('warns when the web version has a local agent connected', () => {
    vi.stubEnv('VITE_APILIX_LIGHT', '1');
    vi.spyOn(agent, 'getAgent').mockReturnValue({ url: 'http://127.0.0.1:3001', token: 't' });
    open();
    expect(screen.getByRole('alert').textContent).toMatch(/local agent is set up/);
  });

  it('does not enable scripts that changed while the window was open', () => {
    const onEnable = vi.fn();
    const next = [{ where: 'Col', kind: 'test', code: 'other()' }];
    const { rerender } = render(<PendingScriptsNotice scripts={scripts} onEnable={onEnable} />);
    fireEvent.click(screen.getByText('Review'));
    rerender(<PendingScriptsNotice scripts={next} onEnable={onEnable} />);
    fireEvent.click(screen.getByText('Enable this script'));
    expect(onEnable).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/read them again/);
    expect(screen.getByText('other()')).toBeTruthy();
    fireEvent.click(screen.getByText('Enable this script'));
    expect(onEnable).toHaveBeenCalledTimes(1);
  });

  it('does not open by itself once its list was emptied', () => {
    const { rerender } = render(<PendingScriptsNotice scripts={scripts} onEnable={() => {}} />);
    fireEvent.click(screen.getByText('Review'));
    rerender(<PendingScriptsNotice scripts={[]} onEnable={() => {}} />);
    rerender(<PendingScriptsNotice scripts={scripts} onEnable={() => {}} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
