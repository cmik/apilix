// @vitest-environment jsdom

import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import RunBudgetPanel from './RunBudgetPanel';
import type { RunnerIteration } from '../types';

afterEach(cleanup);

const res = (name: string, ms: number, over = false) => ({
  name, method: 'GET', url: `http://x/${name}`, status: 200, responseTime: ms,
  testResults: [{ name: 'Budget: response time <= 300 ms', budget: true, synthetic: true, passed: !over }],
});
const its = (...results: ReturnType<typeof res>[]) => [{ iteration: 1, dataRow: {}, results }] as unknown as RunnerIteration[];

describe('RunBudgetPanel', () => {
  it('lists the slow requests and the p95', () => {
    render(<RunBudgetPanel results={its(res('Fast', 20), res('Slow', 900, true))} maxMs={300} p95Ms={500} />);
    expect(screen.getByText('Performance budget exceeded')).toBeInTheDocument();
    expect(screen.getByText(/1 request slower than 300 ms/)).toBeInTheDocument();
    expect(screen.getByText(/Slow: 900 ms/)).toBeInTheDocument();
    expect(screen.getByText(/p95 900 ms, budget 500 ms — exceeded\./)).toBeInTheDocument();
  });

  it('says the budgets are met', () => {
    render(<RunBudgetPanel results={its(res('Fast', 20), res('Also', 40))} maxMs={300} p95Ms={500} />);
    expect(screen.getByText('Performance budgets met')).toBeInTheDocument();
    expect(screen.getByText('Every request answered within 300 ms.')).toBeInTheDocument();
  });

  it('shows nothing when no budget is set', () => {
    const { container } = render(<RunBudgetPanel results={its(res('A', 20))} maxMs={0} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders names as text', () => {
    const { container } = render(<RunBudgetPanel results={its(res('<img src=x onerror=alert(1)>', 900, true))} maxMs={300} />);
    expect(container.querySelector('img')).toBeNull();
  });
});
