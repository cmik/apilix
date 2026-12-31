/**
 * Pure helpers of the agent channel (MCP). The MCP server computes changes on a copy of the workspace; the app stays
 * the only writer. Secret values never leave the app: the copy it hands out carries a placeholder, and the placeholder
 * is replaced by the real value again when the changes come back.
 */
import { checkFlow, flowContent, nodeLabel, readFlows, subFlows } from '@apilix/core/flow-model';
import { sha256 } from './webCrypto';
import type { RequestTab, WorkspaceData } from '../types';
import { findItemInTree } from './treeHelpers';
import { deepEqual } from './merge/workspaceDiffer';
import { takeLatestTokens } from './oauthTokens';

export const PLACEHOLDER = '<redacted>';
const VAR_REF = /^\{\{[^{}]{1,200}\}\}$/;
/** A connection URI with a password that is not a {{variable}} (mongodb://user:pass@host). */
const hasLiteralCredentials = (uri: string): boolean => {
  // the credentials end at the LAST "@": a password may itself hold "@", "/", "?" or "#" (the server masks the same span)
  const m = /^[a-z+]+:\/\/(.*)@/i.exec(uri);
  return !!m && m[1].includes(':') && !VAR_REF.test(m[1].slice(m[1].indexOf(':') + 1));
};

/** Secret fields of a MongoDB connection's `auth` settings. */
const AUTH_SECRETS = ['password', 'oidcAccessToken'];

type Row = Record<string, unknown>;
const isSecretRow = (r: unknown): boolean => !!r && typeof r === 'object' && ((r as Row).secret === true || (r as Row).type === 'secret');
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
/** The app identifies an environment by `_id`. `id` comes from Postman files: it can be missing or repeated. */
const envKey = (e: any): string | undefined => e?._id ?? e?.id;
const sameEnv = (a: any, b: any): boolean => envKey(a) !== undefined && envKey(a) === envKey(b);

/** What the user writes in a flow; the rest is ids and choices, which must stay as they are. */
const FLOW_TEXTS = new Set(['name', 'label', 'note', 'description', 'message', 'value', 'count', 'path', 'header', 'script', 'system', 'prompt', 'saved', 'apilixPendingScript', 'apilixPendingImport']);
/** The forms a secret can be written in: as it is, in JSON, in a URL, in base64 (those the MCP server looks for in a file). */
function formsOf(secret: string): string[] {
  const base64 = btoa(new TextEncoder().encode(secret).reduce((s, b) => s + String.fromCharCode(b), ''));
  let url = secret;
  try { url = encodeURIComponent(secret); } catch { /* half a character */ }
  return [secret, JSON.stringify(secret).slice(1, -1), url, base64, base64.replace(/=+$/, '')];
}
/** The text without the secrets, also inside a base64 word ("user:secret" of a Basic authentication). */
function withoutSecrets(text: string, secrets: readonly string[]): string {
  const out = secrets.reduce((s, secret) => s.split(secret).join(PLACEHOLDER), text);
  if (secrets.length === 0) return out;
  return out.replace(/[A-Za-z0-9+/_-]{12,}={0,2}/g, word => {
    try {
      const decoded = new TextDecoder().decode(Uint8Array.from(atob(word.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '')), c => c.charCodeAt(0)));
      return secrets.some(s => decoded.includes(s)) ? PLACEHOLDER : word;
    } catch { return word; }
  });
}
/** A flow whose texts do not quote a secret value. */
function maskFlowTexts(v: any, secrets: readonly string[], key = '', depth = 0): any {
  if (typeof v === 'string' || typeof v === 'number') {
    if (!FLOW_TEXTS.has(key)) return v;
    const masked = withoutSecrets(String(v), secrets);
    return masked === String(v) ? v : masked;
  }
  if (!v || typeof v !== 'object' || depth > 20) return v;
  if (Array.isArray(v)) return v.map(x => maskFlowTexts(x, secrets, key, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskFlowTexts(x, secrets, k, depth + 1)]));
}
const refused = (message: string) => Object.assign(new Error(message), { code: 'EREFUSED' });
/** A text that holds a hidden value and was not handed out like that: it must not be written over the real one. */
function noPlaceholder<T>(v: T, depth = 0): T {
  if (typeof v === 'string' ? v.includes(PLACEHOLDER) : depth > 20 && !!v && typeof v === 'object') throw refused('A hidden value of a flow came back changed, or in another place: nothing was written. Use a {{variable}}, or change it in the app.');
  if (v && typeof v === 'object') for (const x of Object.values(v)) noPlaceholder(x, depth + 1);
  return v;
}
/** A row with only what the runner reads of it: the server sends it back like that. */
function cleanRow(row: any): unknown {
  if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.id === 'string') return row;
  const isRule = 'assertion' in row || 'op' in row;
  if (!isRule && !('name' in row)) return row;
  const node = isRule ? { id: 'x', type: 'condition', data: { rules: [row] } } : { id: 'x', type: 'end', data: { values: [row] } };
  const data = checkFlow({ id: 'x', name: '', nodes: [node], edges: [] } as never).flow?.nodes[0]?.data as { rules?: unknown[]; values?: unknown[] } | undefined;
  return (isRule ? data?.rules : data?.values)?.[0] ?? row;
}
/** A row as the server may send it back: names trimmed, empty settings left out, keys in another order. */
function rowKey(v: any, depth = 0): any {
  if (typeof v === 'string' || typeof v === 'number') return String(v).trim();
  if (!v || typeof v !== 'object' || depth > 20) return v;
  if (Array.isArray(v)) return v.map(x => rowKey(x, depth + 1));
  return Object.entries(v).map(([k, x]) => [k, rowKey(x, depth + 1)]).filter(([, x]) => x !== '' && x !== undefined && x !== null).sort(([a], [b]) => (a < b ? -1 : 1));
}
/** Put back the texts that come as they were handed out. */
function restoreFlowTexts(next: any, handed: any, real: any): any {
  if (typeof next === 'string') {
    if (typeof real !== 'string' && typeof real !== 'number') return noPlaceholder(next);
    if (next === handed) return real;
    return next.includes(PLACEHOLDER) && typeof handed === 'string' && next === handed.trim() ? String(real).trim() : noPlaceholder(next);
  }
  if (!next || typeof next !== 'object' || !handed || typeof handed !== 'object' || !real || typeof real !== 'object') return noPlaceholder(next);
  if (Array.isArray(next)) {
    if (!Array.isArray(handed) || !Array.isArray(real)) return noPlaceholder(next);
    // a block by its id, another row by its content: the agent can add, remove or move some before it
    const used = new Set<number>();
    const keyOf = (x: unknown) => JSON.stringify(rowKey(cleanRow(x)));
    const texts = handed.map(keyOf);
    const same = next.map(keyOf);
    for (const [n, x] of next.entries()) {
      // rows that look the same once masked: which one went away cannot be told
      const alike = typeof x?.id === 'string' || !JSON.stringify(x)?.includes(PLACEHOLDER) ? [] : texts.flatMap((t, i) => (t === same[n] ? [keyOf(real[i])] : []));
      if (new Set(alike).size > 1 && same.filter(y => y === same[n]).length !== alike.length) throw refused('Rows of a flow look the same because their values are secret: one of them can only be removed or added in the app.');
    }
    return next.map((x, n) => {
      const text = typeof x?.id === 'string' ? undefined : same[n];
      const at = handed.findIndex((h, i) => !used.has(i) && (text === undefined ? h?.id === x.id : texts[i] === text));
      if (at < 0) return noPlaceholder(x);
      used.add(at);
      return restoreFlowTexts(x, handed[at], real[at]);
    });
  }
  return Object.fromEntries(Object.entries(next).map(([k, x]) => [k, Object.hasOwn(real, k) ? restoreFlowTexts(x, handed[k], real[k]) : noPlaceholder(x)]));
}
/** The secret values of a workspace, the longest first; one too short would be found everywhere. */
function secretTexts(doc: Record<string, any>): string[] {
  const found: unknown[] = [];
  // every row, not one value per name: a name can be there twice, and a collection variable has an initial and a current value
  for (const env of doc.environments ?? []) for (const v of env?.values ?? []) if (isSecretRow(v)) found.push(v.value);
  for (const col of doc.collections ?? []) for (const v of col?.variable ?? []) if (isSecretRow(v)) found.push(v.value, doc.collectionVariables?.[col._id]?.[v.key]);
  for (const [k, v] of Object.entries(doc.globalVariables ?? {})) if (doc.globalVariableMeta?.[k]?.secret) found.push(v);
  const all = found.filter(v => typeof v === 'string' || typeof v === 'number').map(String).filter(v => v.length >= 4 && v !== PLACEHOLDER);
  return [...new Set(all.flatMap(formsOf))].filter(f => f.length >= 4).sort((a, b) => b.length - a.length);
}

/** A copy of the workspace without any secret value. */
export function redactDoc(data: WorkspaceData): WorkspaceData {
  const doc = clone(data) as unknown as Record<string, any>;
  if (Array.isArray(doc.flows) && doc.flows.length > 0) { const secrets = secretTexts(doc); doc.flows = doc.flows.map((f: unknown) => maskFlowTexts(f, secrets)); }
  for (const env of doc.environments ?? []) {
    for (const v of env.values ?? []) if (isSecretRow(v) && v.value) v.value = PLACEHOLDER;
  }
  for (const col of doc.collections ?? []) {
    const secretKeys = new Set<string>();
    for (const v of col.variable ?? []) {
      if (isSecretRow(v)) { secretKeys.add(v.key); if (v.value) v.value = PLACEHOLDER; }
    }
    const vars = col._id ? doc.collectionVariables?.[col._id] : undefined;
    if (vars) for (const k of secretKeys) if (vars[k]) vars[k] = PLACEHOLDER;
  }
  const meta = doc.globalVariableMeta ?? {};
  for (const k of Object.keys(doc.globalVariables ?? {})) if (meta[k]?.secret && doc.globalVariables[k]) doc.globalVariables[k] = PLACEHOLDER;
  for (const db of doc.databases ?? []) {
    if (typeof db.password === 'string' && db.password && !VAR_REF.test(db.password)) db.password = PLACEHOLDER;
    if (typeof db.connectionUri === 'string' && hasLiteralCredentials(db.connectionUri)) db.connectionUri = PLACEHOLDER;
    for (const k of ['sslCert', 'sslKey']) if (typeof db[k] === 'string' && db[k]) db[k] = PLACEHOLDER;
    if (db.auth && typeof db.auth === 'object') {
      for (const k of AUTH_SECRETS) if (typeof db.auth[k] === 'string' && db.auth[k] && !VAR_REF.test(db.auth[k])) db.auth[k] = PLACEHOLDER;
    }
  }
  return doc as unknown as WorkspaceData;
}

/**
 * Put the real secret values back in a document that came back from the agent. A placeholder with no counterpart
 * in `current` (a variable that did not exist) becomes empty; the agent can never supply a value.
 */
export function restoreSecrets(next: WorkspaceData, current: WorkspaceData): WorkspaceData {
  const doc = clone(next) as unknown as Record<string, any>;
  const cur = current as unknown as Record<string, any>;
  const fix = (value: unknown, real: unknown) => (value === PLACEHOLDER ? (typeof real === 'string' ? real : '') : value);

  for (const env of doc.environments ?? []) {
    const before = (cur.environments ?? []).find((e: Row) => sameEnv(e, env));
    for (const v of env.values ?? []) {
      const old = (before?.values ?? []).find((o: Row) => o.key === v.key);
      v.value = fix(v.value, old?.value);
    }
  }
  for (const col of doc.collections ?? []) {
    const before = (cur.collections ?? []).find((c: Row) => c._id === col._id);
    for (const v of col.variable ?? []) {
      const old = (before?.variable ?? []).find((o: Row) => o.key === v.key);
      v.value = fix(v.value, old?.value);
    }
    const vars = col._id ? doc.collectionVariables?.[col._id] : undefined;
    if (vars) for (const k of Object.keys(vars)) vars[k] = fix(vars[k], cur.collectionVariables?.[col._id]?.[k]);
  }
  for (const k of Object.keys(doc.globalVariables ?? {})) doc.globalVariables[k] = fix(doc.globalVariables[k], cur.globalVariables?.[k]);
  if (Array.isArray(doc.flows) && Array.isArray(cur.flows)) {
    const secrets = secretTexts(cur);
    doc.flows = doc.flows.map((f: any) => { const old = cur.flows.find((o: any) => o?.id === f?.id); return old ? restoreFlowTexts(f, maskFlowTexts(old, secrets), old) : f; });
  }
  for (const db of doc.databases ?? []) {
    const old = (cur.databases ?? []).find((o: Row) => o._id === db._id);
    for (const k of ['password', 'connectionUri', 'sslCert', 'sslKey']) if (db[k] === PLACEHOLDER) db[k] = fix(db[k], old?.[k]);
    if (db.auth && typeof db.auth === 'object') for (const k of AUTH_SECRETS) if (db.auth[k] === PLACEHOLDER) db.auth[k] = fix(db.auth[k], old?.auth?.[k]);
  }
  return doc as unknown as WorkspaceData;
}

export interface SensitiveChange { label: string; before: string | null; after: string | null }

const text = (v: unknown): string | null => (v === undefined || v === null ? null : typeof v === 'string' ? v : JSON.stringify(v, null, 1));
const scriptsOf = (event: unknown): string | null => {
  if (!Array.isArray(event) || event.length === 0) return null;
  return event.map((e: any) => `[${e?.listen ?? '?'}]\n${Array.isArray(e?.script?.exec) ? e.script.exec.join('\n') : String(e?.script?.exec ?? '')}`).join('\n\n');
};
/** Scripts waiting for a review, with their sync mark: a push sends the marked ones as they were received. */
const waitingOf = (node: any): string | null => {
  const m = node?.request?.mongodb ?? node;
  const parts = [...(node?.apilixPendingEvent ?? []).map((e: any) => `${scriptsOf([e])}${e?.apilixSyncAt === undefined ? '' : `\n(from sync, ${e.apilixSyncAt})`}`),
    ...(m?.apilixPendingImport ? [String(m.apilixPendingImport)] : []),
    ...(m?.apilixPendingScript || m?.apilixPendingSync ? [`${m.apilixPendingScript ?? ''}${m.apilixPendingSync ? '\n(from sync)' : ''}`] : [])];
  return parts.length ? parts.join('\n\n') : null;
};
const urlOf = (req: any): string | null => (req ? text(typeof req.url === 'string' ? req.url : req.url?.raw) : null);
const rowsText = (rows: unknown): string | null => {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return rows.map((r: any) => `${r.disabled || r.enabled === false ? '# ' : ''}${r.key}${isSecretRow(r) ? ' (secret)' : `: ${r.value ?? ''}`}`).join('\n');
};

/**
 * What the agent's change touches that the user must approve: scripts, URLs, authentication, headers and variables,
 * with the text before and after. Decided HERE, from the two documents: the caller's own opinion is never used.
 * Secret values are placeholders on both sides, so nothing secret is shown.
 */
const countRequests = (items: any[] = []): number => items.reduce((n, i) => n + (Array.isArray(i?.item) ? countRequests(i.item) : i?.request ? 1 : 0), 0);
/** Shown next to a change of a collection or folder: what is set there applies to what it holds. */
const belowText = (items: any[] = []): string => { const n = countRequests(items); return ` (${n} request${n === 1 ? '' : 's'} below)`; };

const isScript = (n: any): boolean => n?.type === 'script' && !!n.data && typeof n.data === 'object';
/** An id or a kind that is not a plain word is quoted: it must not pass for another line. */
const plainId = (v: unknown): string => (typeof v === 'string' && /^[\w-]{1,200}$/.test(v) ? v : JSON.stringify(v) ?? 'undefined');
const findRequest = (items: any[] = [], id: string, depth = 0): any => { for (const i of items) { const hit = i?.id === id && i.request ? i : Array.isArray(i?.item) && depth < 60 ? findRequest(i.item, id, depth + 1) : null; if (hit) return hit; } return null; };
/** What the ids of a block stand for in this workspace: the ids say nothing to the user, and a name in the block could say anything. */
function usesText(data: any, doc: Record<string, any>): string {
  const named = (kind: string, hit: unknown, name: unknown) => `${kind} ${hit ? JSON.stringify(String(name ?? '')) : 'that does not exist'}`;
  const col = (doc.collections ?? []).find((c: any) => c?._id === data?.collectionId);
  const env = (doc.environments ?? []).find((e: any) => e?._id === data?.environmentId);
  const req = data?.requestId ? findRequest(col?.item, data.requestId) : null;
  const inner = (doc.flows ?? []).find((f: any) => f?.id === data?.flowId);
  const uses = [
    ...(data?.environmentId ? [named('environment', env, env?.name)] : []),
    ...(data?.requestId ? [named('request', req, `${typeof req?.request === 'string' ? 'GET' : req?.request?.method ?? 'GET'} ${req?.name}`)] : []),
    ...(data?.collectionId ? [named('collection', col, col?.info?.name)] : []),
    ...(data?.flowId ? [named('flow', inner, inner?.name)] : []),
  ];
  return uses.length > 0 ? ` (uses ${uses.join(', ')})` : '';
}
/** A flow as text: a line for each block and each link, with everything they hold but the scripts and the ids of the links. */
function flowText(flow: unknown, doc?: Record<string, any>): string {
  const { id: _id, name, nodes, edges, ...rest } = flowContent(flow) as Record<string, any>;
  // on one line each, and after what the flow does: a text must not pass for a block
  const texts = Object.entries(rest).filter(([k]) => k !== 'version').map(([k, v]) => `${k}: ${JSON.stringify(v)}`);
  const lines = [`name: ${JSON.stringify(name)}`];
  for (const n of nodes) {
    if (!n || typeof n !== 'object') { lines.push(JSON.stringify(n)); continue; }
    const { id, type, data, ...more } = n;
    const shown = isScript(n) ? { ...data, script: undefined } : data;
    lines.push(`[${plainId(id)}] ${plainId(type)}: ${JSON.stringify(shown)}${doc ? usesText(data, doc) : ''}${Object.keys(more).length > 0 ? ` ${JSON.stringify(more)}` : ''}`);
  }
  for (const e of edges) lines.push(e && typeof e === 'object' ? `${plainId(e.from)} (${plainId(e.out)}) → ${plainId(e.to)}` : JSON.stringify(e));
  return [...lines, ...texts].join('\n');
}

export function sensitiveChanges(
  current: WorkspaceData,
  next: WorkspaceData,
  /** Real secret values per collection id (secretValuesOf). Only compared: both documents mask them. Never shown. */
  collectionSecrets: Record<string, Record<string, string>> = {},
): SensitiveChange[] {
  const secretsOf = (id: string) => JSON.stringify(Object.entries(collectionSecrets[id] ?? {}).sort());
  const out: SensitiveChange[] = [];
  const cmp = (label: string, before: string | null, after: string | null) => { if (before !== after) out.push({ label, before, after }); };
  const cur = current as unknown as Record<string, any>;
  const nxt = next as unknown as Record<string, any>;

  // What an item inherits from where it sits: the nearest authentication, the scripts above it, the collection variables.
  const contextOf = (doc: Record<string, any>, col: any, folders: any[]): string => {
    const chain = [col, ...folders];
    // "noauth" and an empty script (both written when settings are saved in the app) pass nothing on
    const nearest = [...chain].reverse().map((n) => n.auth).find(Boolean);
    const auth = nearest && nearest.type !== 'noauth' ? nearest : undefined;
    const written = (e: any) => String(Array.isArray(e?.script?.exec) ? e.script.exec.join('') : e?.script?.exec ?? '').trim() !== '';
    const scripts = chain.map((n) => scriptsOf((n.event ?? []).filter(written))).filter(Boolean).join('\n\n');
    const vars = [rowsText(col.variable), text(doc.collectionVariables?.[col._id])].filter((v) => v && v !== '{}').join('\n');
    return `authentication: ${auth ? text(auth) : 'none'}\nscripts: ${scripts || 'none'}\nvariables: ${vars || 'none'}`;
  };
  const linksText = (doc: Record<string, any>, links: any[] = []): string | null => (links.length
    ? links.map((l) => `${l.match}: ${(doc.responseSchemas ?? []).find((s: any) => s.id === l.schemaId)?.name ?? l.schemaId}${l.mode ? ` (${l.mode})` : ''}`).join('\n')
    : null);
  // every item of the current document by id: a moved item is the same one, not a new one
  const known = new Map<string, { item: any; col: string; parent: string; context: string }>();
  const index = (col: any, items: any[] = [], folders: any[] = []) => {
    for (const item of items) {
      if (item.id && !known.has(item.id)) known.set(item.id, { item, col: col._id, parent: [col._id, ...folders.map((f) => f.id)].join('/'), context: contextOf(cur, col, folders) });
      if (Array.isArray(item.item)) index(col, item.item, [...folders, item]);
    }
  };
  for (const col of cur.collections ?? []) index(col, col.item);
  // an imported item may have no id: its schema checks are then found by where it sits
  const checksByPath = new Map<string, any[]>();
  const indexChecks = (items: any[] = [], path: string) => {
    for (const item of items) {
      const here = `${path}/${item.name ?? ''}`;
      if (!item.id && item.request?.apilix?.schemaLinks?.length) checksByPath.set(here, item.request.apilix.schemaLinks);
      if (Array.isArray(item.item)) indexChecks(item.item, here);
    }
  };
  for (const col of cur.collections ?? []) indexChecks(col.item, col._id);

  const walk = (col: any, where: string, items: any[] = [], folders: any[] = []) => {
    for (const item of items) {
      const path = [col._id, ...folders.map((f) => f.name ?? ''), item.name ?? ''].join('/');
      const hit = item.id ? known.get(item.id) : undefined;
      const was = hit?.item;
      const here = `${where} › ${item.name ?? '(unnamed)'}`;
      if (hit && hit.parent !== [col._id, ...folders.map((f) => f.id)].join('/')) {
        const after = contextOf(nxt, col, folders);
        // two secrets of the same name look alike once masked, yet the request would send the other one
        if (hit.context === after && secretsOf(hit.col) !== secretsOf(col._id)) {
          out.push({ label: `${here}: inherited from its new place (secret values differ)`, before: hit.context, after });
        } else cmp(`${here}: inherited from its new place`, hit.context, after);
      }
      // compared even when absent now: removing a script or an authentication matters as much as adding one
      const below = Array.isArray(item.item) ? belowText(item.item) : '';
      cmp(`${here}: scripts${below}`, scriptsOf(was?.event), scriptsOf(item.event));
      cmp(`${here}: scripts waiting for review`, waitingOf(was), waitingOf(item));
      cmp(`${here}: MongoDB script`, text(was?.request?.mongodb?.script) || null, text(item.request?.mongodb?.script) || null);
      if (Array.isArray(item.item)) cmp(`${here}: authentication${below}`, text(was?.auth), text(item.auth)); // folder
      if (item.request) {
        // a request without its own authentication sends the one above it, to whatever address it now has
        const above = [col, ...folders].map((n) => n.auth).filter((a) => a && a.type !== 'inherit').pop();
        const inherits = (!item.request.auth || item.request.auth.type === 'inherit') && above && above.type !== 'noauth';
        cmp(`${here}: URL${inherits ? ` (sends the inherited ${above.type} authentication)` : ''}`, urlOf(was?.request), urlOf(item.request));
        cmp(`${here}: authentication`, text(was?.request?.auth), text(item.request.auth));
        cmp(`${here}: headers`, rowsText(was?.request?.header), rowsText(item.request.header));
        // adding a first check only adds a control; changing or removing one can weaken it
        const checks = item.id ? was?.request?.apilix?.schemaLinks : checksByPath.get(path);
        if (checks?.length) cmp(`${here}: response schema checks`, linksText(cur, checks), linksText(nxt, item.request.apilix?.schemaLinks));
      }
      if (Array.isArray(item.item)) walk(col, here, item.item, [...folders, item]);
    }
  };
  for (const col of nxt.collections ?? []) {
    const was = (cur.collections ?? []).find((c: any) => c._id === col._id);
    const name = col.info?.name ?? col._id;
    const below = belowText(col.item);
    cmp(`${name}: scripts${below}`, scriptsOf(was?.event), scriptsOf(col.event));
    cmp(`${name}: scripts waiting for review`, waitingOf(was), waitingOf(col));
    cmp(`${name}: authentication${below}`, text(was?.auth), text(col.auth));
    cmp(`${name}: variables`, rowsText(was?.variable), rowsText(col.variable));
    cmp(`${name}: collection variables`, text(cur.collectionVariables?.[col._id]), text(nxt.collectionVariables?.[col._id]));
    walk(col, name, col.item);
  }
  for (const env of nxt.environments ?? []) {
    const was = (cur.environments ?? []).find((e: any) => sameEnv(e, env));
    cmp(`Environment "${env.name}": variables`, rowsText(was?.values), rowsText(env.values));
  }
  const dbs = (d: Record<string, any>) => new Map<string, any>((d.databases ?? []).map((c: any) => [c._id, c]));
  const curDbs = dbs(cur);
  // every field but the id and the name: an unlisted setting (sslMode, sslRejectUnauthorized, timeouts, auth...) must not slip through
  const dbLine = (c: any) => (c ? Object.keys(c).filter((k) => k !== '_id' && k !== 'name' && c[k] !== undefined).sort().map((k) => `${k}=${typeof c[k] === 'object' ? JSON.stringify(c[k]) : c[k]}`).join(' | ') : null);
  for (const [id, c] of dbs(nxt)) cmp(`Database "${c.name}"`, dbLine(curDbs.get(id)), dbLine(c));
  for (const [id, c] of curDbs) if (!dbs(nxt).has(id)) cmp(`Database "${c.name}"`, dbLine(c), null);
  const routes = (d: Record<string, any>) => new Map<string, any>((d.mockRoutes ?? []).map((r: any) => [r.id, r]));
  const curRoutes = routes(cur);
  for (const [id, r] of routes(nxt)) {
    cmp(`Mock route ${r.method} ${r.path}: script`, text(curRoutes.get(id)?.script) || null, text(r.script) || null);
    cmp(`Mock route ${r.method} ${r.path}: script waiting for review`, waitingOf(curRoutes.get(id)), waitingOf(r));
  }
  // what a flow sends, where, and with which values; blocks that only moved do not count
  // (a script has an entry of its own, to be read as code)
  const scriptBlocks = (f: any) => {
    const found = new Map<string, any>();
    // an id that is there twice: each of its scripts is shown
    for (const n of (f?.nodes ?? []).filter(isScript)) { let key = JSON.stringify(n.id) ?? ''; while (found.has(key)) key += '+'; found.set(key, n); }
    return found;
  };
  const flowsBefore = readFlows(cur.flows);
  for (const now of readFlows(nxt.flows)) {
    const was = flowsBefore.find((f) => f.id === now.id);
    const name = `Flow "${was?.name ?? now.name}"`;
    // compared without the names: renaming a request does not change the flow
    if (!was || flowText(was) !== flowText(now)) cmp(was ? name : `New flow "${now.name}"`, was ? flowText(was, cur) : null, flowText(now, nxt));
    const before = scriptBlocks(was);
    const after = scriptBlocks(now);
    for (const id of new Set([...after.keys(), ...before.keys()])) {
      const [a, b] = [before.get(id), after.get(id)];
      const where = `${name} › ${nodeLabel(b ?? a)}`;
      cmp(`${where}: script`, text(a?.data.script) || null, text(b?.data.script) || null);
      cmp(`${where}: script waiting for review`, waitingOf(a?.data), waitingOf(b?.data));
    }
  }
  const schemaText = (s: any) => `name: ${s.name}\n${JSON.stringify(s.schema, null, 1)}`;
  for (const was of cur.responseSchemas ?? []) {
    const now = (nxt.responseSchemas ?? []).find((s: any) => s.id === was.id);
    if (now) cmp(`Response schema "${was.name}"`, schemaText(was), schemaText(now));
  }
  // the active environment decides which addresses and tokens the user's next requests send
  const activeBefore = cur.activeEnvironmentId ?? null;
  const activeAfter = nxt.activeEnvironmentId ?? null;
  const envOf = (doc: Record<string, any>, key: string | null) => (key === null ? undefined : (doc.environments ?? []).find((e: any) => envKey(e) === key));
  // (an active environment that is deleted leaves none: the deletion confirmation covers that)
  if (activeBefore !== activeAfter && !(activeAfter === null && !envOf(nxt, activeBefore))) {
    out.push({ label: 'Active environment', before: envOf(cur, activeBefore)?.name ?? 'none', after: envOf(nxt, activeAfter)?.name ?? 'none' });
  }
  cmp('Global variables', text(cur.globalVariables), text(nxt.globalVariables));
  cmp('Global variable flags', text(cur.globalVariableMeta), text(nxt.globalVariableMeta));
  return out;
}

/**
 * What the agent's change removes (requests, folders, collections, environments, database connections, mocks), as one
 * line each. Decided from the two documents, like the sensitive changes. Moving or renaming something is not removing it.
 */
export function deletions(current: WorkspaceData, next: WorkspaceData): string[] {
  const cur = current as unknown as Record<string, any>;
  const nxt = next as unknown as Record<string, any>;
  const out: string[] = [];
  const keyOf = (item: any, path: string) => (item.id ? `id:${item.id}` : `path:${path}`);

  const kept = new Set<string>(); // every folder and request still there, wherever it moved
  const index = (items: any[] = [], path = '') => {
    for (const item of items) {
      const here = `${path}/${item.name ?? ''}`;
      kept.add(keyOf(item, here));
      if (Array.isArray(item.item)) index(item.item, here);
    }
  };
  for (const col of nxt.collections ?? []) index(col.item, col._id);

  const lostRequests = (items: any[] = [], path: string): number => items.reduce((n, item) => {
    const here = `${path}/${item.name ?? ''}`;
    return n + (Array.isArray(item.item) ? lostRequests(item.item, here) : (kept.has(keyOf(item, here)) ? 0 : 1));
  }, 0);
  const count = (n: number) => `${n} request${n === 1 ? '' : 's'}`;

  const walk = (items: any[] = [], path: string, where: string) => {
    for (const item of items) {
      const here = `${path}/${item.name ?? ''}`;
      const label = `${where} › ${item.name ?? '(unnamed)'}`;
      const folder = Array.isArray(item.item);
      if (!kept.has(keyOf(item, here))) out.push(folder ? `Folder ${label} (${count(lostRequests(item.item, here))})` : `Request ${label}`);
      else if (folder) walk(item.item, here, label);
    }
  };
  const nextCollections = new Set((nxt.collections ?? []).map((c: any) => c._id));
  for (const col of cur.collections ?? []) {
    const name = col.info?.name ?? col._id;
    if (!nextCollections.has(col._id)) out.push(`Collection "${name}" (${count(lostRequests(col.item, col._id))})`);
    else walk(col.item, col._id, name);
  }
  const gone = (field: string, key: (x: any) => unknown, label: (x: any) => string) => {
    const ids = new Set((nxt[field] ?? []).map(key));
    for (const x of cur[field] ?? []) if (!ids.has(key(x))) out.push(label(x));
  };
  gone('environments', envKey, (e) => `Environment "${e.name}"`);
  gone('databases', (d) => d._id, (d) => `Database connection "${d.name}"`);
  gone('mockCollections', (c) => c.id, (c) => `Mock collection "${c.name}"`);
  gone('mockRoutes', (r) => r.id, (r) => `Mock route ${r.method} ${r.path}`);
  gone('responseSchemas', (s) => s.id, (s) => `Response schema "${s.name}"`);
  // as the store will read them: an entry that is not a flow is dropped there
  const flowsLeft = new Set(readFlows(nxt.flows).map((f) => f.id));
  for (const f of readFlows(cur.flows)) if (!flowsLeft.has(f.id)) {
    const callers = readFlows(cur.flows).filter((c) => flowsLeft.has(c.id) && subFlows(c, cur.flows).flows.some((x) => x.id === f.id)).map((c) => `"${c.name}"`);
    out.push(`Flow "${f.name}"${callers.length > 0 ? ` (run by ${callers.join(', ')})` : ''}`);
  }

  // saved examples of requests that stay: an example replaced by another one is gone too
  const examplesOf = (doc: Record<string, any>) => {
    const out = new Map<string, { label: string; list: any[] }>();
    const walkItems = (items: any[] = [], path: string, where: string) => {
      for (const item of items) {
        const here = `${path}/${item.name ?? ''}`;
        const label = `${where} › ${item.name ?? '(unnamed)'}`;
        if (Array.isArray(item.item)) walkItems(item.item, here, label);
        else if (item.response?.length) {
          const key = keyOf(item, here); // two id-less requests of the same name share a key: their examples add up
          out.set(key, { label, list: [...(out.get(key)?.list ?? []), ...item.response] });
        }
      }
    };
    for (const col of doc.collections ?? []) walkItems(col.item, col._id, col.info?.name ?? col._id);
    return out;
  };
  const nextExamples = examplesOf(nxt);
  for (const [key, { label, list }] of examplesOf(cur)) {
    if (!kept.has(key)) continue; // the request itself is gone: already listed
    const left = (nextExamples.get(key)?.list ?? []).map((r) => JSON.stringify(r));
    for (const r of list) {
      const i = left.indexOf(JSON.stringify(r));
      if (i < 0) out.push(`Example "${r.name ?? ''}" of ${label}`); else left.splice(i, 1);
    }
  }
  return out;
}

/**
 * The secret values of a workspace, by owner, for the MCP server to run requests with. Only what is flagged secret
 * and not empty; the server keeps them in memory and masks them in everything it returns.
 */
export function secretValuesOf(data: WorkspaceData): { environments: Record<string, Record<string, string>>; collections: Record<string, Record<string, string>>; globals: Record<string, string> } {
  const d = data as unknown as Record<string, any>;
  const environments: Record<string, Record<string, string>> = {};
  for (const env of d.environments ?? []) {
    const m: Record<string, string> = {};
    for (const v of env.values ?? []) if (isSecretRow(v) && typeof v.value === 'string' && v.value) m[v.key] = v.value;
    const key = envKey(env);
    if (key !== undefined && Object.keys(m).length) environments[key] = m;
  }
  const collections: Record<string, Record<string, string>> = {};
  for (const col of d.collections ?? []) {
    const m: Record<string, string> = {};
    const secretKeys = new Set<string>();
    for (const v of col.variable ?? []) if (isSecretRow(v)) { secretKeys.add(v.key); if (typeof v.value === 'string' && v.value) m[v.key] = v.value; }
    const vars = d.collectionVariables?.[col._id] ?? {};
    for (const k of secretKeys) if (typeof vars[k] === 'string' && vars[k]) m[k] = vars[k];
    if (Object.keys(m).length) collections[col._id] = m;
  }
  const globals: Record<string, string> = {};
  const meta = d.globalVariableMeta ?? {};
  for (const [k, v] of Object.entries(d.globalVariables ?? {})) if (meta[k]?.secret && typeof v === 'string' && v) globals[k] = v;
  return { environments, collections, globals };
}

/** Same fingerprint as the MCP server computes (sha256 of the JSON text, first 16 hex digits). */
export async function revisionOf(redacted: WorkspaceData): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(redacted));
  const digest = await sha256(bytes);
  return Array.from(digest).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

/**
 * Names of the open tabs with unsaved edits whose request the agent's change would touch (changed, moved away or
 * deleted). Writing over them would silently throw the user's edits away; tabs on other requests are not concerned.
 * `next` must already carry the real secret values (see restoreSecrets) so that only real differences count.
 */
export function dirtyTabConflicts(tabs: RequestTab[], dirtyIds: ReadonlySet<string>, current: WorkspaceData, next: WorkspaceData): string[] {
  const names: string[] = [];
  const applied = takeLatestTokens(next.collections, current.collections); // renewed tokens are kept, not changed back
  for (const tab of tabs) {
    if (!dirtyIds.has(tab.id) || !tab.item.id) continue;
    const before = current.collections.find((c) => c._id === tab.collectionId);
    const was = before ? findItemInTree(before.item, tab.item.id) : null;
    if (!was) continue; // a draft that is not in the workspace yet: nothing to overwrite
    const after = applied.find((c) => c._id === tab.collectionId);
    const now = after ? findItemInTree(after.item, tab.item.id) : null;
    if (!now || !deepEqual(clone(now), clone(was))) names.push(tab.item.name || '(unnamed request)');
  }
  return names;
}
