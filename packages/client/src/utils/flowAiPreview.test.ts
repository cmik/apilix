// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { ApilixFlow } from '../types';
import { initialState } from '../store';
import { flowAiPreviewPayload } from './flowAiPreview';
import type { FlowRun, FlowStep } from './flowRun';

const node = (id: string, type: string, data = {}) => ({ id, type, x: 0, y: 0, data });
const flow = { id: 'f', name: 'F', version: 1, nodes: [node('s', 'start', { environmentId: '', inputs: [{ name: 'lang', value: 'en' }] }), node('r', 'request', { collectionId: 'c', requestId: 'q' }), node('i', 'ai', { mode: 'saved', prompt: '{{x}}', attach: true, from: 'r' })], edges: [{ id: 'a', from: 's', out: 'next', to: 'r' }, { id: 'b', from: 'r', out: 'success', to: 'i' }] } as unknown as ApilixFlow;
const step = (nodeId: string, variables: FlowStep['variables']) => ({ step: 1, nodeId, type: 'request', label: '', path: [], out: 'success', ok: true, durationMs: 1, variables }) as FlowStep;

describe('the preview of an AI block', () => {
  it('sends that block alone, with the values of the last run; what a run does not tell is hidden', () => {
    const state = { ...initialState, collections: [{ _id: 'c', info: { name: 'C' }, item: [], variable: [{ key: 'base', value: 'v' }, { key: 'pw', value: 'S3cret-1', type: 'secret' }] }] } as unknown as typeof initialState;
    const run = { steps: [step('r', [{ name: 'x', scope: 'flow', text: 'one' }, { name: 'tok', scope: 'flow', text: '••••••' }, { name: 'gone', scope: 'flow', change: 'removed', was: 'y' }]), step('i', [{ name: 'x', scope: 'flow', text: 'after' }])] } as unknown as FlowRun;
    const sent = flowAiPreviewPayload(flow, flow.nodes[2], state, run, { lang: 'fr' }, undefined) as Record<string, any>;
    expect(sent.flow.nodes.map((n: { type: string }) => n.type)).toEqual(['start', 'ai']);
    expect(sent.flow.nodes[1].data).toMatchObject({ mode: 'live', attach: false, from: '' });
    expect(sent.variables).toEqual({ base: 'v', pw: 'S3cret-1', lang: 'fr', x: 'one', tok: '••••••' });
    expect(sent.hiddenKeys).toEqual(expect.arrayContaining(['pw', 'tok']));
    expect([sent.collections, sent.flows]).toEqual([[], []]);
    expect(flowAiPreviewPayload(flow, flow.nodes[2], state, undefined, {}, { body: 'b' } as FlowStep['result'])).toMatchObject({ lastResponse: { body: 'b' }, flow: { nodes: [{}, { data: { attach: true } }] } });
  });
});
