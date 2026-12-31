// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import type { FlowRun, FlowStep } from '../../utils/flowRun';

vi.mock('../BlockedDomainsNotice', () => ({ default: ({ collectionId, hosts }: { collectionId: string; hosts: string[] }) => <p>{`blocked ${hosts.join()} in ${collectionId}`}</p> }));
vi.mock('../UntrustedCertificateNotice', () => ({ default: () => null }));
const ctx = vi.hoisted(() => ({ settings: {} as { maskSecrets?: boolean } }));
vi.mock('../../store', () => ({ useApp: () => ({ state: { settings: ctx.settings, globalVariables: {}, environments: [{ _id: 'e', name: 'E', values: [{ key: 'k', value: 's3cret-key', secret: true, enabled: true }] }] } }) }));
import FlowRunPanel, { pretty } from './FlowRunPanel';

afterEach(cleanup);
const step = (n: number, body: string): FlowStep => ({ step: n, nodeId: 'a', type: 'request', label: 'Get', path: [{ nodeId: 'l', turn: n, of: 3 }], out: 'success', ok: true, durationMs: 1, result: { requestId: `r${n}`, collectionId: 'c', name: 'Get', method: 'GET', url: 'u', status: 200, statusText: 'OK', responseTime: 1, body, testResults: [], error: null, ...(n === 1 ? { blockedHosts: ['x.io'] } : {}) } as unknown as FlowStep['result'] });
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

  it('the filter on the rows that failed does not stay for the next run', () => {
    const row = (n: number, status: 'passed' | 'failed') => ({ row: n, status, values: [`v${n}`], message: '', durationMs: 1, steps: [step(1, 'one')], count: 1, nodes: new Map(), taken: new Set<string>() });
    const panel = (r: FlowRun) => <FlowRunPanel run={r} focusNode={null} height={200} onStep={() => {}} onOpenRequest={() => {}} onClose={() => {}} />;
    const { rerender } = render(panel({ ...run, data: { file: 'a.csv', columns: ['c'], total: 2, rows: [row(1, 'passed'), row(2, 'failed')] } }));
    fireEvent.click(screen.getByRole('checkbox'));
    expect(screen.queryByText('v1')).toBeNull();
    rerender(panel({ ...run, startedAt: 2, data: { file: 'a.csv', columns: ['c'], total: 2, rows: [row(1, 'passed'), row(2, 'passed')] } }));
    expect(screen.getByText('v1')).toBeInTheDocument();
  });

  it('secret values are masked, unless the user chose to see them', () => {
    const one = { ...run, message: 'no s3cret-key', steps: [{ ...step(1, ''), type: 'parallel' as const, result: undefined, message: 'branch 1: no s3cret-key' }, step(2, 'body s3cret-key')] };
    const page = <FlowRunPanel run={one} focusNode={null} height={200} onStep={() => {}} onOpenRequest={() => {}} onClose={() => {}} />;
    const { container, unmount } = render(page);
    expect(container.innerHTML).not.toContain('s3cret-key');
    unmount();
    const typed = render(<FlowRunPanel run={{ ...run, secrets: ['hopper'], steps: [step(1, 'body hopper')] }} focusNode={null} height={200} onStep={() => {}} onOpenRequest={() => {}} onClose={() => {}} />);
    expect(typed.container.innerHTML).toContain('body ••••••••');
    typed.unmount();
    ctx.settings = { maskSecrets: false };
    expect(render(page).container.innerHTML).toContain('body s3cret-key');
    ctx.settings = {};
  });

  it('an AI block shows its answer in full, what it used and what was sent', () => {
    const ai = { model: 'm-1', sent: { system: 'Be brief', prompt: 'About s3cret-key' }, answer: 'bug, in full', calls: 1, inputTokens: 1200, outputTokens: 3 };
    const one: FlowStep = { ...step(1, ''), type: 'ai', label: 'Sort', result: undefined, value: { name: 'a', text: 'bug…' }, ai };
    const panel = (r: FlowRun) => <FlowRunPanel run={r} focusNode={null} height={200} onStep={() => {}} onOpenRequest={() => {}} onClose={() => {}} />;
    const { container, rerender } = render(panel({ ...run, steps: [one], ai: { calls: 3, inputTokens: 4000, outputTokens: 9 } }));
    expect(screen.getByText('bug, in full')).toBeInTheDocument();
    expect(container.textContent).toContain(`3 calls, ${(4000).toLocaleString()} tokens sent, 9 received`);
    fireEvent.click(screen.getByRole('button', { name: /What was sent/ }));
    expect(screen.getByText('About ••••••••')).toBeInTheDocument();
    // of the history: the total comes from the steps
    rerender(panel({ ...run, past: 'p', steps: [one, { ...one, step: 2 }] }));
    expect(container.textContent).toContain('2 calls');
    rerender(panel({ ...run, startedAt: 3, steps: [{ ...one, ai: { saved: true, calls: 0, inputTokens: 0, outputTokens: 0 } }] }));
    expect(container.textContent).toContain('the AI was not called');
    expect(container.textContent).not.toContain('AI: ');
  });

  it('the steps of a flow it runs can be folded; choosing one chooses the block that runs it', () => {
    const inner = { ...step(3, 'inside'), label: 'Inner', path: [{ nodeId: 'f', flow: 'Sign in', step: 2 }] };
    const block: FlowStep = { ...step(2, ''), nodeId: 'f', type: 'flow', label: 'Sign in', path: [], result: undefined, returned: [{ name: 'token', text: 'abc' }] };
    const chosen = vi.fn();
    render(<FlowRunPanel run={{ ...run, steps: [inner, block] }} focusNode={null} height={200} onStep={chosen} onOpenRequest={() => {}} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /Inner/ }));
    expect(chosen).toHaveBeenCalledWith('f');
    expect(screen.getByText('in Sign in')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Steps of Sign in'));
    expect(screen.queryByRole('button', { name: /Inner/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /✓Sign in/ }));
    expect(screen.getByText('abc')).toBeInTheDocument();
  });

  it('the variables of a step: what it changed first, and the tab stays open on the next step', () => {
    const told = (n: number, variables: FlowStep['variables']): FlowStep => ({ ...step(n, ''), label: `Step ${n}`, path: [], variables });
    const steps = [told(1, [{ name: 'token', scope: 'environment', change: 'changed', was: 's3cret-key', text: 'abc' }, { name: 'user', scope: 'flow', text: 'ada' }]), told(2, []), { ...told(3, undefined), variablesCut: true }];
    const { container } = render(<FlowRunPanel run={{ ...run, steps }} focusNode={null} height={200} onStep={() => {}} onOpenRequest={() => {}} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /Step 1/ }));
    fireEvent.click(screen.getByRole('tab', { name: 'Variables (1 changed)' }));
    expect(screen.getByText('Changed by this step').nextSibling).toHaveTextContent('tokenenvironmentchanged− Before: ••••••••+ After: abc');
    expect(screen.getByText('The other variables of the flow').nextSibling).toHaveTextContent('userada');
    expect(container.innerHTML).not.toContain('s3cret-key');
    fireEvent.click(screen.getByRole('button', { name: /Step 2/ }));
    expect(screen.getByText('The flow has no variable at this step.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Step 3/ }));
    expect(screen.getByText(/Not kept/)).toBeInTheDocument();
  });

  it('a pause: where the run is, with the variables of the moment, until a step is chosen', () => {
    const at = { nodeId: 'a', type: 'request' as const, label: 'Pay', path: [{ nodeId: 'l', turn: 2, of: 3 }], reason: 'breakpoint' as const, variables: [{ name: 'user', scope: 'flow' as const, text: 'ada' }] };
    const paused = { ...run, status: 'paused' as const, at, steps: [{ ...step(1, ''), nodeId: 'b', label: 'Before', path: [] }] };
    const panel = (r: FlowRun) => <FlowRunPanel run={r} focusNode={null} height={200} onStep={() => {}} onOpenRequest={() => {}} onClose={() => {}} />;
    const { rerender } = render(panel(paused));
    expect(screen.getByTestId('flow-pause-detail')).toHaveTextContent('Paused before Payturn 2 of 3Variables of the flowuserada');
    fireEvent.click(screen.getByRole('button', { name: /Before/ }));
    expect(screen.queryByTestId('flow-pause-detail')).toBeNull();
    // back to the pause: its block is chosen on the canvas too, and has a step of the turn before
    const turns = { ...paused, steps: [...paused.steps, { ...step(2, 'first turn'), nodeId: 'a' }] };
    rerender(panel(turns));
    fireEvent.click(screen.getByRole('button', { name: 'Pay' }));
    rerender(<FlowRunPanel run={turns} focusNode="a" height={200} onStep={() => {}} onOpenRequest={() => {}} onClose={() => {}} />);
    expect(screen.getByTestId('flow-pause-detail')).toBeInTheDocument();
    rerender(panel(turns));
    fireEvent.click(screen.getByRole('button', { name: /Before/ }));
    rerender(<FlowRunPanel run={turns} focusNode="a" height={200} onStep={() => {}} onOpenRequest={() => {}} onClose={() => {}} />);
    expect(screen.getByTestId('flow-pause-detail')).toBeInTheDocument();
    rerender(panel({ ...paused, at: { ...at, label: 'Next' } }));
    expect(screen.getByTestId('flow-pause-detail')).toHaveTextContent('Paused before Next');
    rerender(panel({ ...paused, status: 'running', at: undefined }));
    expect(screen.queryByTestId('flow-pause-detail')).toBeNull();
  });

  it('says when the indented body is cut', () => {
    expect(pretty('{"a":1}')).toEqual({ text: '{\n  "a": 1\n}', cut: false });
    const big = pretty(JSON.stringify(Array.from({ length: 30_000 }, () => 1)));
    expect(big.cut).toBe(true);
    expect(big.text).toHaveLength(100_000);
    expect(pretty('{"id":12345678901234567890}').text).toBe('{"id":12345678901234567890}');
  });
});
