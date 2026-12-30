import { subFlows } from '@apilix/core/flow-model';
import { isSensitiveName, isVarRefOnly, redactBodyText, redactUrlsInText } from '@apilix/core/redact';
import type { ApilixFlow, AppState } from '../types';
import { flowCollections } from './flowPayload';
import { flowInputs } from './schedules';
import { buildAllSecretValues } from './secretMask';
import { LS_FLOW_INPUTS as key } from './storageDriver';

// The values given to the inputs of a flow when it is run from the editor. The last ones are kept on this device only
// (never in the flow, an export or the sync), and never one that looks like a secret.

const MAX_FLOWS = 50;
const MAX_VALUE = 2000;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** What a credential looks like, whatever the name of the input: a scheme and its token, a JWT, a known kind of key, or a long mix of letters and digits. */
function looksLikeCredential(value: string): boolean {
  return /^\s*(?:bearer|basic|token|digest|apikey)\s+\S{6}/i.test(value) || /(?:^|[^\w-])(?:eyJ[\w-]{8}|(?:sk|pk|rk)[-_][\w-]{8}|gh[a-z]_\w{8}|github_pat_|glpat-|xox[a-z]-|AKIA[0-9A-Z]{8}|AIza[\w-]{8}|-----BEGIN )/.test(value)
    || value.split(/[^A-Za-z0-9_+/=]+/).some(w => w.length >= 32 && /\d/.test(w) && /[A-Za-z]/.test(w))
    || redactBodyText(value) !== value || redactUrlsInText(value) !== value;
}

/** Is the value of this input hidden while it is typed, and in the results? */
export const isSecretInput = (name: string): boolean => isSensitiveName(name);

/** A credential, or a value that holds a secret variable. A reference such as `{{password}}` is not one. */
function mayKeep(name: string, value: string, secrets: ReadonlySet<string>): boolean {
  if (value === '' || value.length > MAX_VALUE) return false;
  if (isVarRefOnly(value)) return true;
  return !isSecretInput(name) && ![...secrets].some(s => value.includes(s)) && !looksLikeCredential(value);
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

/** The names of the secret inputs of a flow and of the flows it runs. */
export function secretInputNames(flow: ApilixFlow, flows: readonly ApilixFlow[]): string[] {
  return [...new Set([flow, ...subFlows(flow, flows).flows].flatMap(f => flowInputs(f)).map(i => i.name).filter(isSecretInput))];
}

/** The values written in the secret inputs of a flow, to hide them in its results. */
export function secretInputValues(flow: ApilixFlow): string[] {
  return flowInputs(flow).filter(i => isSecretInput(i.name) && i.value.length >= 4 && !isVarRefOnly(i.value)).map(i => i.value);
}

/** Every secret value a typed one can hold: those of the environments, the globals and the collections the flow uses. */
export function knownSecrets(flow: ApilixFlow, state: Pick<AppState, 'environments' | 'globalVariables' | 'globalVariableMeta' | 'collections' | 'collectionVariables' | 'flows'>): Set<string> {
  const secrets = buildAllSecretValues(state.environments, state.globalVariables, state.globalVariableMeta);
  for (const c of flowCollections(flow, state.collections, state.flows)) {
    for (const v of (c.variable ?? []) as Array<{ key: string; value: string; secret?: boolean; type?: string }>) {
      if (v.secret || v.type === 'secret') for (const value of [v.value, state.collectionVariables[c._id]?.[v.key]]) if (typeof value === 'string' && value.length >= 4) secrets.add(value);
    }
  }
  return secrets;
}

export function forgetInputs(workspaceId: string, flowId: string): void { rememberInputs(workspaceId, flowId, {}, new Set()); }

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
