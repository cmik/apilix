import { sendsRequest } from '@apilix/core/flow-model';
import type { ApilixFlow, AppState, FlowNode } from '../types';
import { drawable, drawableEdges } from './flowEdit';
import { flowInputs } from './schedules';
import { buildFlowPayload, type FlowRunSources } from './flowPayload';
import { isInner, type FlowRun, type FlowStep } from './flowRun';

const MASKED = '••••••';

/** The variables of the flow when it reached this block for the last time, or else after the block before it. */
function lastVariables(flow: ApilixFlow, node: FlowNode, steps: readonly FlowStep[]): FlowStep['variables'] {
  // by the link it came by: a loop says "each" at each turn and "done" once its item is gone
  const before = new Set(drawableEdges(flow.edges, drawable(flow.nodes)).filter(e => e.to === node.id).map(e => `${e.out} ${e.from}`));
  const own = [...steps].reverse().filter(s => !isInner(s) && s.variables);
  return (own.find(s => before.has(`${s.out} ${s.nodeId}`)) ?? own.find(s => s.nodeId === node.id))?.variables;
}

/** The collection whose variables the block sees: the one of the last block before it that has one. */
function collectionBefore(flow: ApilixFlow, id: string, collections: AppState['collections']): AppState['collections'][number] | undefined {
  const nodes = drawable(flow.nodes);
  const edges = drawableEdges(flow.edges, nodes);
  const seen = new Set([id]);
  for (const at of seen) { // a Set is walked while it grows: nearest first
    const n = at === id ? undefined : nodes.find(x => x.id === at);
    const found = n && (sendsRequest(n) || n.type === 'script') && n.data.collectionId ? collections.find(c => c._id === n.data.collectionId) : undefined;
    if (found) return found;
    for (const e of edges) if (e.to === at) seen.add(e.from);
  }
  return undefined;
}

const uncut = (text: string) => text.replace(/…$/, '');
/** The variables that still hold what an AI block answered: a run sends these as they are, whatever they are called. */
function answersIn(variables: Record<string, string>, steps: readonly FlowStep[]): string[] {
  const told = steps.filter(s => s.ai && s.ok).flatMap(s => [...(s.value ? [s.value] : []), ...(s.returned ?? [])]).filter(v => v.text !== MASKED);
  return [...new Set(told.filter(v => Object.prototype.hasOwnProperty.call(variables, v.name) && variables[v.name].startsWith(uncut(v.text))).map(v => v.name))];
}

/** What the server needs to say what this AI block would send: that block alone, with the values of the last run. */
export function flowAiPreviewPayload(flow: ApilixFlow, node: FlowNode, state: FlowRunSources & { ai: { settings: { maxContextTokens: number; sendResponseBodies: boolean } } }, run: FlowRun | undefined, inputs: Record<string, string>, response: FlowStep['result'] | undefined): Record<string, unknown> {
  const start = drawable(flow.nodes).find(n => n.type === 'start');
  const alone: ApilixFlow = {
    ...flow,
    nodes: [{ id: 'start', type: 'start', x: 0, y: 0, data: { environmentId: start?.data.environmentId ?? '' } }, { ...node, id: 'ai', data: { ...node.data, mode: 'live', from: '', attach: node.data.attach === true && !!response } }],
    edges: [{ id: 'e', from: 'start', out: 'next', to: 'ai' }],
  };
  const payload = buildFlowPayload(alone, state);
  const hidden = [...payload.hiddenKeys as string[]];
  const variables: Record<string, string> = {};
  const put = (name: string, value: string) => { if (name !== '__proto__') variables[name] = value; };
  const c = collectionBefore(flow, node.id, state.collections);
  if (c) {
    const rows = (c.variable ?? []).filter(v => v.key) as Array<{ key: string; value?: string; type?: string; secret?: boolean; disabled?: boolean }>;
    // as in a run: what it was made with, the globals, then what was saved in it
    for (const v of rows) if (!v.disabled && !(v.key in state.globalVariables)) put(v.key, v.value ?? '');
    for (const [key, value] of Object.entries(state.collectionVariables[c._id] ?? {})) put(key, value);
    for (const v of rows) if (v.secret === true || v.type === 'secret') hidden.push(v.key);
  }
  for (const key of Object.keys(payload.environment as object)) delete variables[key]; // the environment wins, and is in the payload
  for (const { name, value } of flowInputs(flow)) put(name, inputs[name] || value);
  // a value that a run does not tell is a secret
  for (const v of lastVariables(flow, node, run?.steps ?? []) ?? []) if (v.text !== undefined && v.scope !== 'collection') { put(v.name, v.text); if (v.text === MASKED) hidden.push(v.name); }
  const { maxContextTokens, sendResponseBodies } = state.ai.settings;
  return { ...payload, collections: [], variables, hiddenKeys: hidden, aiAnswers: answersIn(variables, run?.steps ?? []), aiSettings: { maxContextTokens, sendResponseBodies }, ...(response ? { lastResponse: response } : {}) };
}
