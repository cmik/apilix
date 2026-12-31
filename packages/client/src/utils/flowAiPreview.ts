import type { ApilixFlow, FlowNode } from '../types';
import { drawable, drawableEdges } from './flowEdit';
import { flowInputs } from './schedules';
import { buildFlowPayload, flowCollections, type FlowRunSources } from './flowPayload';
import { isInner, type FlowRun, type FlowStep } from './flowRun';

const MASKED = '••••••';

/** The variables of the flow when it reached this block for the last time, or else after the block before it. */
function lastVariables(flow: ApilixFlow, node: FlowNode, steps: readonly FlowStep[]): FlowStep['variables'] {
  const before = new Set(drawableEdges(flow.edges, drawable(flow.nodes)).filter(e => e.to === node.id).map(e => e.from));
  const own = [...steps].reverse().filter(s => !isInner(s) && s.variables);
  return (own.find(s => before.has(s.nodeId)) ?? own.find(s => s.nodeId === node.id))?.variables;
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
  const put = (name: string, value: string, secret = false) => { if (name === '__proto__') return; variables[name] = value; if (secret) hidden.push(name); };
  for (const c of flowCollections(flow, state.collections, state.flows)) {
    for (const v of c.variable ?? []) if (v.key) put(v.key, state.collectionVariables[c._id]?.[v.key] ?? v.value ?? '', (v as { secret?: boolean }).secret === true || v.type === 'secret');
  }
  for (const key of Object.keys(payload.environment as object)) delete variables[key]; // the environment wins, and is in the payload
  for (const { name, value } of flowInputs(flow)) put(name, inputs[name] || value);
  // a value that a run does not tell is a secret
  for (const v of lastVariables(flow, node, run?.steps ?? []) ?? []) if (v.text !== undefined && v.scope !== 'collection') put(v.name, v.text, v.text === MASKED);
  const { maxContextTokens, sendResponseBodies } = state.ai.settings;
  return { ...payload, collections: [], variables, hiddenKeys: hidden, aiSettings: { maxContextTokens, sendResponseBodies }, ...(response ? { lastResponse: response } : {}) };
}
