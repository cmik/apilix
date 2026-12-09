// @vitest-environment jsdom

import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import RunComparePanel from './RunComparePanel';
import type { RunnerIteration, SavedRunnerRun } from '../types';

afterEach(cleanup);

const res = (id: string, name: string, passed: boolean, ms = 100, status = passed ? 200 : 500) =>
  ({ requestId: id, name, method: 'GET', url: `http://x/${name}`, status, responseTime: ms, testResults: [{ name: 'is ok', passed }] });

const iterations = (...results: ReturnType<typeof res>[]): RunnerIteration[] =>
  [{ iteration: 1, dataRow: {}, results }] as unknown as RunnerIteration[];

const baseRun = (its: RunnerIteration[]): SavedRunnerRun =>
  ({ id: 'r1', name: 'Baseline', iterations: its }) as unknown as SavedRunnerRun;

describe('RunComparePanel', () => {
  it('shows regressions, fixes and slower requests, and hides unchanged ones by default', async () => {
    const base = baseRun(iterations(res('a', 'Login', true), res('b', 'Profile', false), res('c', 'List', true, 100), res('d', 'Same', true)));
    const head = iterations(res('a', 'Login', false), res('b', 'Profile', true), res('c', 'List', true, 900), res('d', 'Same', true));
    const user = userEvent.setup();
    render(<RunComparePanel base={base} head={head} onClose={() => {}} />);

    expect(screen.getByText(/with “Baseline”/)).toBeInTheDocument();
    expect(screen.getByText('Regression')).toBeInTheDocument();
    expect(screen.getAllByText('Fixed')).toHaveLength(2); // counter + badge
    expect(screen.getByText(/Slower: 100 ms → 900 ms/)).toBeInTheDocument();
    expect(screen.getByText('Login')).toBeInTheDocument();
    expect(screen.queryByText('Same')).not.toBeInTheDocument();

    await user.click(screen.getByLabelText('Only differences'));
    expect(screen.getByText('Same')).toBeInTheDocument();
  });

  it('says so when the two runs are identical', () => {
    const its = iterations(res('a', 'Login', true));
    render(<RunComparePanel base={baseRun(its)} head={its} onClose={() => {}} />);
    expect(screen.getByText('No difference between the two runs.')).toBeInTheDocument();
  });

  it('lists tests that now fail, and closes', async () => {
    const base = baseRun(iterations(res('a', 'Login', true)));
    const head = iterations({ ...res('a', 'Login', true), testResults: [{ name: 'is ok', passed: false }] } as never);
    const onClose = vi.fn();
    render(<RunComparePanel base={base} head={head} onClose={onClose} />);
    expect(screen.getByText('Test now failing: is ok')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByLabelText('Close comparison'));
    expect(onClose).toHaveBeenCalled();
  });

  it('renders names as text, not markup', () => {
    const base = baseRun(iterations(res('a', '<img src=x onerror=alert(1)>', true)));
    const head = iterations(res('a', '<img src=x onerror=alert(1)>', false));
    const { container } = render(<RunComparePanel base={base} head={head} onClose={() => {}} />);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
  });
});
