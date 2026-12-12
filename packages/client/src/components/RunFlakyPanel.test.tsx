// @vitest-environment jsdom

import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import RunFlakyPanel from './RunFlakyPanel';
import type { FlakyAnalysis, FlakyItem } from '../utils/runHistory';

afterEach(cleanup);

const item = (over: Partial<FlakyItem>): FlakyItem => ({
  requestId: 'a', name: 'Login', method: 'POST', url: 'u', observations: 6, passes: 4, failures: 2, retriedPasses: 0,
  failRate: 1 / 3, lastOutcome: 'pass', status: 'flaky', tests: [], ...over,
});
const analysis = (items: FlakyItem[], runs = 6): FlakyAnalysis => ({
  runs, minRuns: 3, items,
  summary: { requests: items.length, flaky: items.filter(i => i.status === 'flaky').length, regressed: 0, fixed: items.filter(i => i.status === 'fixed').length, stableFail: 0, stablePass: 0, insufficient: 0 },
});

describe('RunFlakyPanel', () => {
  it('lists the unstable requests with their failure rate and unstable tests', () => {
    render(<RunFlakyPanel mode="full" analysis={analysis([item({ retriedPasses: 1, tests: [{ name: 'is ok', observations: 6, failures: 2, failRate: 1 / 3, status: 'flaky' }] })])} />);
    expect(screen.getByText('Unstable requests')).toBeInTheDocument();
    expect(screen.getByText('Login')).toBeInTheDocument();
    expect(screen.getAllByText(/failed 2\/6 \(33%\)/)).toHaveLength(2);
    expect(screen.getByText(/passed after a retry 1×/)).toBeInTheDocument();
    expect(screen.getByText(/is ok: failed 2\/6/)).toBeInTheDocument();
  });

  it('says so when nothing is unstable', () => {
    render(<RunFlakyPanel mode="full" analysis={analysis([item({ status: 'stable-pass', failures: 0 })])} />);
    expect(screen.getByText('No unstable request.')).toBeInTheDocument();
  });

  it('hides the fixed requests until asked', async () => {
    render(<RunFlakyPanel mode="full" analysis={analysis([item({ name: 'Healed', status: 'fixed' })])} />);
    expect(screen.queryByText('Healed')).not.toBeInTheDocument();
    await userEvent.click(screen.getByText('Show 1 fixed'));
    expect(screen.getByText('Healed')).toBeInTheDocument();
  });

  it('explains when there are not enough runs, and points to the setting in simple mode only', () => {
    const { rerender } = render(<RunFlakyPanel mode="simple" analysis={analysis([], 2)} />);
    expect(screen.getByText(/2 runs remembered, at least 3 are needed/)).toBeInTheDocument();
    expect(screen.getByText(/Complete keeps more/)).toBeInTheDocument();
    rerender(<RunFlakyPanel mode="full" analysis={analysis([], 1)} />);
    expect(screen.getByText(/1 run remembered/)).toBeInTheDocument();
    expect(screen.queryByText(/Complete keeps more/)).not.toBeInTheDocument();
  });
});
