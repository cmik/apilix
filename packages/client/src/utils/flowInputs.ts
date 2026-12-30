import { isSensitiveName, isVarRefOnly, redactBodyText } from '@apilix/core/redact';
import type { ApilixFlow } from '../types';

// The values given to the inputs of a flow when it is run from the editor. The last ones are kept on this device only
// (never in the flow, an export or the sync), and never one that looks like a secret.

const MAX_FLOWS = 50;
const MAX_VALUE = 2000;
const key = (workspaceId: string) => `apilix_flow_inputs_${workspaceId || 'default'}`;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Is the value of this input hidden while it is typed, and in the results? */
export const isSecretInput = (name: string): boolean => isSensitiveName(name);

/** A credential, or a value that holds a secret variable. A reference such as `{{password}}` is not one. */
function mayKeep(name: string, value: string, secrets: ReadonlySet<string>): boolean {
  if (value === '' || value.length > MAX_VALUE) return false;
  if (isVarRefOnly(value)) return true;
  return !isSecretInput(name) && ![...secrets].some(s => value.includes(s)) && redactBodyText(value) === value;
}

function read(workspaceId: string): Array<[string, Record<string, unknown>]> {
  try {
    const all: unknown = JSON.parse(localStorage.getItem(key(workspaceId)) ?? '[]');
    return Array.isArray(all) ? all.filter((e): e is [string, Record<string, unknown>] => Array.isArray(e) && typeof e[0] === 'string' && isObject(e[1])).slice(0, MAX_FLOWS) : [];
  } catch { return []; }
}

export function lastInputs(workspaceId: string, flowId: string): Record<string, string> {
  const saved = read(workspaceId).find(([id]) => id === flowId)?.[1] ?? {};
  return Object.fromEntries(Object.entries(saved).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

export function rememberInputs(workspaceId: string, flowId: string, values: Record<string, string>, secrets: ReadonlySet<string>): void {
  const kept = Object.fromEntries(Object.entries(values).filter(([name, value]) => mayKeep(name, value, secrets)));
  const others = read(workspaceId).filter(([id]) => id !== flowId);
  try { localStorage.setItem(key(workspaceId), JSON.stringify([...(Object.keys(kept).length > 0 ? [[flowId, kept]] : []), ...others].slice(0, MAX_FLOWS))); } catch { /* full or refused: asked again next time */ }
}

/** The flow with these values in its Start block, for one run: `{{variables}}` in them are read as in a default value. An empty one keeps the default. */
export function withInputs(flow: ApilixFlow, values: Record<string, string>): ApilixFlow {
  const given = new Map(Object.entries(values).filter(([, value]) => value !== ''));
  if (given.size === 0) return flow;
  const nodes = flow.nodes.map(n => (isObject(n) && n.type === 'start' && isObject(n.data) && Array.isArray(n.data.inputs)
    ? { ...n, data: { ...n.data, inputs: n.data.inputs.map((i: unknown) => (isObject(i) && typeof i.name === 'string' && given.has(i.name.trim()) ? { ...i, value: given.get(i.name.trim()) } : i)) } }
    : n));
  return { ...flow, nodes };
}
