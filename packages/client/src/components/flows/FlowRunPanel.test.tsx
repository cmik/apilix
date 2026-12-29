// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import type { FlowRun, FlowStep } from '../../utils/flowRun';

vi.mock('../BlockedDomainsNotice', () => ({ default: ({ collectionId, hosts }: { collectionId: string; hosts: string[] }) => <p>{`blocked ${hosts.join()} in ${collectionId}`}</p> }));
vi.mock('../UntrustedCertificateNotice', () => ({ default: () => null }));
import FlowRunPanel, { pretty } from './FlowRunPanel';

afterEach(cleanup);
const step = (n: number, body: string): FlowStep => ({ step: n, nodeId: 'a', type: 'request', label: 'Get', loops: [{ nodeId: 'l', turn: n, of: 3 }], out: 'success', ok: true, durationMs: 1, result: { requestId: `r${n}`, collectionId: 'c', name: 'Get', method: 'GET', url: 'u', status: 200, statusText: 'OK', responseTime: 1, body, testResults: [], error: null, ...(n === 1 ? { blockedHosts: ['x.io'] } : {}) } as unknown as FlowStep['result'] });
const run: FlowRun = { status: 'passed', message: '', runId: 'R', startedAt: 1, durationMs: 1, steps: [step(1, 'one'), step(2, 'two'), step(3, 'three')], nodes: new Map(), taken: new Set() };

describe('the results of a run', () => {
  it('an earlier turn stays shown when its block becomes the chosen one; its own request is opened', () => {
    const open = vi.fn();
    function Page() {
      const [node, setNode] = useState<string | null>(null);
      return <FlowRunPanel run={run} focusNode={node} height={200} onStep={setNode} onOpenRequest={open} onClose={() => {}} />;
    }
    render(<Page />);
    expect(screen.getByText('three')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: /Get/ })[0]);
    expect(screen.getByText('one')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Open in the request builder'));
    expect(open).toHaveBeenCalledWith('c', 'r1', run.steps[0]);
    expect(screen.getByText('blocked x.io in c')).toBeInTheDocument();
  });

  it('says when the indented body is cut', () => {
    expect(pretty('{"a":1}')).toEqual({ text: '{\n  "a": 1\n}', cut: false });
    const big = pretty(JSON.stringify(Array.from({ length: 30_000 }, () => 1)));
    expect(big.cut).toBe(true);
    expect(big.text).toHaveLength(100_000);
    expect(pretty('{"id":12345678901234567890}').text).toBe('{"id":12345678901234567890}');
  });
});
