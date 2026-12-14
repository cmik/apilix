// @vitest-environment jsdom

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { LoadReport } from '../utils/loadTest';

const runLoadStream = vi.fn();
const stopLoad = vi.fn(async () => undefined);

vi.mock('../api', () => {
  class LoadRefusal extends Error {
    status: number; code?: string; details?: unknown;
    constructor(message: string, status: number, code?: string, details?: unknown) { super(message); this.status = status; this.code = code; this.details = details; }
  }
  return { runLoadStream: (...a: unknown[]) => runLoadStream(...a), stopLoad: (...a: unknown[]) => (stopLoad as unknown as (...x: unknown[]) => unknown)(...a), LoadRefusal };
});

const collection = {
  _id: 'c1', info: { name: 'Shop', schema: 'x' },
  item: [{ id: 'f1', name: 'Users', item: [{ id: 'r1', name: 'List', request: { method: 'GET', url: 'http://localhost:3000/users', header: [] } }] }, { id: 'r2', name: 'Health', request: { method: 'GET', url: 'http://localhost:3000/health', header: [] } }],
};

vi.mock('../store', () => ({
  useApp: () => ({
    state: { collections: [collection], globalVariables: { g: '1' } },
    getEnvironmentVars: () => ({ baseUrl: 'http://localhost:3000' }),
    getCollectionVars: () => ({ cv: '2' }),
  }),
}));

import LoadTestPanel from './LoadTestPanel';
import { LoadRefusal } from '../api';

const pt = (t: number) => ({ t, users: 3, requests: 30, errors: 0, avgMs: 20, p95Ms: 40, maxMs: 60 });
const report = (over: Partial<LoadReport> = {}): LoadReport => ({
  version: 1, startedAt: '2026-12-14T10:00:00.000Z', durationMs: 3000, profile: { type: 'constant', maxUsers: 3, plannedDurationMs: 3000 }, stopReason: 'completed',
  hosts: [{ host: 'localhost', kind: 'local' }],
  totals: { requests: 90, errors: 2, errorRatePct: 2.22, assertionFailures: 0, bytes: 4096, requestsPerSecond: 30 },
  latency: { count: 88, min: 5, mean: 20, p50: 18, p90: 35, p95: 40, p99: 70, max: 90 },
  statuses: { '200': 88, '500': 2 }, byRequest: [{ name: 'List', method: 'GET', count: 90, errors: 2, latency: { count: 88, p50: 18, p95: 40, p99: 70 } }],
  series: [pt(0), pt(1), pt(2)], warnings: ['careful'], ...over,
});

beforeEach(() => { runLoadStream.mockReset(); stopLoad.mockClear(); });
afterEach(cleanup);

function pick() {
  fireEvent.change(screen.getByLabelText('Collection'), { target: { value: 'c1' } });
}

describe('LoadTestPanel', () => {
  it('cannot start without a collection, and shows what is wrong in the form', () => {
    render(<LoadTestPanel />);
    expect(screen.getByText('Start load test')).toBeDisabled();
    pick();
    expect(screen.getByText('Start load test')).toBeEnabled();
    fireEvent.change(screen.getByLabelText('Users'), { target: { value: '0' } });
    expect(screen.getByTestId('load-form-error')).toHaveTextContent(/Users/);
    expect(screen.getByText('Start load test')).toBeDisabled();
  });

  it('sends the profile, the variables and the selected folder, then shows the report', async () => {
    runLoadStream.mockImplementation(async (_p, _f, cb) => {
      cb.onLoadId({ loadId: 'L1', hosts: [], profile: { type: 'constant', maxUsers: 3, plannedDurationMs: 3000 } });
      cb.onProgress({ elapsedMs: 1000, users: 3, requests: 30, errors: 0, p95Ms: 40, last: pt(0) });
      cb.onProgress({ elapsedMs: 2000, users: 3, requests: 60, errors: 0, p95Ms: 41, last: pt(1) });
      cb.onReport(report());
    });
    render(<LoadTestPanel />);
    pick();
    fireEvent.change(screen.getByLabelText('What to load'), { target: { value: 'f1' } });
    fireEvent.change(screen.getByLabelText('Users'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Duration'), { target: { value: '3s' } });
    fireEvent.change(screen.getByLabelText('Fail if p95 above (ms)'), { target: { value: '300' } });
    fireEvent.click(screen.getByLabelText(/No scripts/));
    fireEvent.click(screen.getByText('Start load test'));
    await waitFor(() => expect(screen.getByTestId('load-report')).toBeInTheDocument());
    const payload = runLoadStream.mock.calls[0][0];
    expect(payload.profile).toEqual({ type: 'constant', users: 3, duration: '3s' });
    expect(payload.thresholds).toEqual({ p95Ms: 300 });
    expect(payload.noScripts).toBe(true);
    expect(payload.environment).toEqual({ baseUrl: 'http://localhost:3000' });
    expect(payload.collectionVariables).toEqual({ cv: '2' });
    expect(payload.globals).toEqual({ g: '1' });
    expect(payload.collection.item.map((i: { id: string }) => i.id)).toEqual(['r1']);
    expect(payload.confirm).toEqual({});
    expect(screen.getByTestId('load-report')).toHaveTextContent('90');
    expect(screen.getByTestId('load-report')).toHaveTextContent('2.22 %');
    expect(screen.getByTestId('load-report')).toHaveTextContent('careful');
    expect(screen.getAllByRole('img').length).toBe(3);
    expect(screen.getByText('Start load test')).toBeEnabled();
  });

  it('shows the live figures while it runs, and Stop asks the server to stop', async () => {
    let release: () => void = () => {};
    runLoadStream.mockImplementation((_p, _f, cb) => new Promise<void>((resolve) => {
      cb.onLoadId({ loadId: 'L9', hosts: [], profile: { type: 'constant', maxUsers: 3, plannedDurationMs: 3000 } });
      cb.onProgress({ elapsedMs: 2000, users: 3, requests: 60, errors: 1, p95Ms: 41, last: pt(1) });
      release = () => { cb.onReport(report({ stopReason: 'stopped' })); resolve(); };
    }));
    render(<LoadTestPanel />);
    pick();
    fireEvent.click(screen.getByText('Start load test'));
    await waitFor(() => expect(screen.getByTestId('load-progress')).toHaveTextContent('3 user(s) · 60 requests · 1 error(s) · p95 41 ms'));
    fireEvent.click(screen.getByText('Stop'));
    expect(stopLoad).toHaveBeenCalledWith('L9');
    release();
    await waitFor(() => expect(screen.getByTestId('load-report')).toHaveTextContent('Stopped before the planned end'));
  });

  it('a refusal for the limits asks, and Run it anyway starts again with the confirmation', async () => {
    runLoadStream.mockRejectedValueOnce(new LoadRefusal('above the limits', 409, 'limits', { over: { users: 60 } }));
    runLoadStream.mockImplementationOnce(async (_p, _f, cb) => { cb.onReport(report()); });
    render(<LoadTestPanel />);
    pick();
    fireEvent.change(screen.getByLabelText('Users'), { target: { value: '60' } });
    expect(screen.getByText(/you will be asked to confirm/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Start load test'));
    await screen.findByText('Above the default limits');
    fireEvent.click(screen.getByText('Run it anyway'));
    await waitFor(() => expect(screen.getByTestId('load-report')).toBeInTheDocument());
    expect(runLoadStream.mock.calls[1][0].confirm).toEqual({ large: true });
  });

  it('a host that is not yours is named, can be declined, and the two confirmations add up', async () => {
    runLoadStream.mockRejectedValueOnce(new LoadRefusal('hosts', 409, 'hosts', { hosts: [{ host: 'api.example.com', kind: 'public' }, { host: '{{x}}', kind: 'unknown' }] }));
    render(<LoadTestPanel />);
    pick();
    fireEvent.click(screen.getByText('Start load test'));
    await screen.findByText('Host that is not yours?');
    expect(screen.getByText(/api\.example\.com, \{\{x\}\} \(not known before the run\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Cancel'));
    expect(screen.queryByText('Host that is not yours?')).not.toBeInTheDocument();
    expect(runLoadStream).toHaveBeenCalledTimes(1);

    runLoadStream.mockRejectedValueOnce(new LoadRefusal('hosts', 409, 'hosts', { hosts: [{ host: 'api.example.com', kind: 'public' }] }));
    fireEvent.click(screen.getByText('Start load test'));
    await screen.findByText('Host that is not yours?');
    runLoadStream.mockRejectedValueOnce(new LoadRefusal('limits', 409, 'limits', { over: { users: 60 } }));
    fireEvent.click(screen.getByText('I own this target, start'));
    await screen.findByText('Above the default limits');
    runLoadStream.mockImplementationOnce(async (_p, _f, cb) => { cb.onReport(report()); });
    fireEvent.click(screen.getByText('Run it anyway'));
    await waitFor(() => expect(screen.getByTestId('load-report')).toBeInTheDocument());
    const last = runLoadStream.mock.calls[runLoadStream.mock.calls.length - 1][0];
    expect(last.confirm).toEqual({ hosts: true, large: true });
  });

  it('shows another refusal or a failure as a message', async () => {
    runLoadStream.mockRejectedValueOnce(new LoadRefusal('A load test is already running', 409, 'busy'));
    render(<LoadTestPanel />);
    pick();
    fireEvent.click(screen.getByText('Start load test'));
    await waitFor(() => expect(screen.getByTestId('load-error')).toHaveTextContent('already running'));
    runLoadStream.mockRejectedValueOnce(new Error('network down'));
    fireEvent.click(screen.getByText('Start load test'));
    await waitFor(() => expect(screen.getByTestId('load-error')).toHaveTextContent('network down'));
    runLoadStream.mockImplementationOnce(async () => undefined);
    fireEvent.click(screen.getByText('Start load test'));
    await waitFor(() => expect(screen.getByTestId('load-error')).toHaveTextContent('ended without a report'));
  });

  it('a breached threshold and a breaker stop are shown', async () => {
    runLoadStream.mockImplementation(async (_p, _f, cb) => cb.onReport(report({ stopReason: 'circuit-breaker', thresholds: { passed: false, breached: [{ metric: 'p95', message: 'p95 latency 40 ms is above the 30 ms limit' }] } })));
    render(<LoadTestPanel />);
    pick();
    fireEvent.click(screen.getByText('Start load test'));
    await waitFor(() => expect(screen.getByTestId('load-thresholds')).toHaveTextContent('above the 30 ms limit'));
    expect(screen.getByTestId('load-report')).toHaveTextContent('circuit breaker');
  });
});

describe('LoadTestPanel review fixes', () => {
  it('the cause sent by the server is kept, not replaced by a generic message', async () => {
    runLoadStream.mockImplementation(async (_p, _f, cb) => { cb.onError('Out of memory'); });
    render(<LoadTestPanel />);
    pick();
    fireEvent.click(screen.getByText('Start load test'));
    await waitFor(() => expect(screen.getByTestId('load-error')).toHaveTextContent('Out of memory'));
    await new Promise(r => setTimeout(r, 30));
    expect(screen.getByTestId('load-error')).toHaveTextContent('Out of memory');
    expect(screen.getByTestId('load-error')).not.toHaveTextContent('without a report');
  });

  it('tells its parent while a load runs, so the mode switch can wait', async () => {
    const seen: boolean[] = [];
    let release: () => void = () => {};
    runLoadStream.mockImplementation((_p, _f, cb) => new Promise<void>((resolve) => { release = () => { cb.onReport(report()); resolve(); }; }));
    render(<LoadTestPanel onRunningChange={(r) => seen.push(r)} />);
    pick();
    fireEvent.click(screen.getByText('Start load test'));
    await waitFor(() => expect(seen[seen.length - 1]).toBe(true));
    release();
    await waitFor(() => expect(seen[seen.length - 1]).toBe(false));
  });

  it('closes the confirmation as soon as it is accepted, even when the run cannot start', async () => {
    runLoadStream.mockRejectedValueOnce(new LoadRefusal('limits', 409, 'limits', { over: { users: 60 } }));
    render(<LoadTestPanel />);
    pick();
    fireEvent.change(screen.getByLabelText('What to load'), { target: { value: 'f1' } });
    fireEvent.click(screen.getByText('Start load test'));
    await screen.findByText('Above the default limits');
    fireEvent.change(screen.getByLabelText('Collection'), { target: { value: '' } }); // the collection goes away
    fireEvent.click(screen.getByText('Run it anyway'));
    await waitFor(() => expect(screen.queryByText('Above the default limits')).not.toBeInTheDocument());
  });
});
