/**
 * Scripts that come from an imported file, or that sync brings and this computer does not know, are set aside until
 * the user has reviewed them: they move to a separate field that nothing executes (not the app, the runner, the CLI
 * or an agent), and travel with their item when it is moved or copied. Enabling them moves them back. The sandbox
 * limits what a script can reach, but within the apx API it still acts for the user: sends requests, uses databases.
 * The AI blocks of flows wait too: they send data to the AI of the user, at the user's cost. Their texts stay in place,
 * the engine refuses a block that is marked.
 *
 * Sync: setting a script aside is a choice of this computer, so it never leaves it. The remote, the merge and the
 * comparisons only see the scripts as they were received (`toWire`); `receiveSynced` makes the local copy.
 */
import { nodeLabel, readFlows } from '@apilix/core/flow-model';
import type { ApilixFlow, AppCollection, CollectionEvent, CollectionItem, MockRoute, WorkspaceData } from '../types';

export interface PendingScript { where: string; kind: string; code: string }

const codeOf = (e: CollectionEvent): string => {
  const exec = e?.script?.exec;
  return Array.isArray(exec) ? exec.join('\n') : String(exec ?? '');
};
const written = (events: CollectionEvent[] | undefined) => (events ?? []).filter((e) => codeOf(e).trim() !== '');

/** Two scripts of the same place, each in its own block scope: neither is lost. */
const joined = (first: string, second: string) => `{\n${first}\n}\n{\n${second}\n}`;
const both = (first?: string, second?: string) => (!first?.trim() ? second : !second?.trim() ? first : joined(first, second));

/** Both lists, one entry per kind. */
function mergeEvents(first: CollectionEvent[], second: CollectionEvent[]): CollectionEvent[] {
  const out = [...first];
  for (const e of second) {
    const i = out.findIndex((o) => o.listen === e.listen);
    if (i < 0) out.push(e);
    else out[i] = { ...out[i], script: { ...out[i].script, exec: joined(codeOf(out[i]), codeOf(e)).split('\n') } };
  }
  return out;
}

type Node = { event?: CollectionEvent[]; apilixPendingEvent?: CollectionEvent[]; item?: CollectionItem[]; request?: CollectionItem['request'] };

// ─── Sync ───────────────────────────────────────────────────────────────────

/** Puts the scripts a sync set aside back where they were (this node only, always a copy). */
function restoreNode(node: Node): Node {
  const next: Node = { ...node };
  // the mark only means something on a waiting script
  if (next.event?.some((e) => e?.apilixSyncAt !== undefined)) next.event = next.event.map(({ apilixSyncAt: _mark, ...e }) => { void _mark; return e; });
  const held = (next.apilixPendingEvent ?? []).filter((e) => e.apilixSyncAt !== undefined);
  if (held.length) {
    const rest = next.apilixPendingEvent!.filter((e) => e.apilixSyncAt === undefined);
    if (rest.length) next.apilixPendingEvent = rest;
    else delete next.apilixPendingEvent;
    const kinds = new Set(held.map((e) => e.listen));
    const events = (next.event ?? []).filter((e) => !kinds.has(e.listen));
    for (const { apilixSyncAt, ...e } of [...held].sort((a, b) => a.apilixSyncAt! - b.apilixSyncAt!)) events.splice(apilixSyncAt!, 0, e);
    // a script of the same kind written here meanwhile is kept, after the received one
    next.event = written(next.event).filter((e) => kinds.has(e.listen)).reduce((all, mine) => mergeEvents(all, [mine]), events);
  }
  const mongo = next.request?.mongodb;
  if (mongo?.apilixPendingSync) next.request = { ...next.request!, mongodb: restoreRoute(mongo) };
  return next;
}

type Held = { script?: string; apilixPendingScript?: string; apilixPendingSync?: true; apilixPendingImport?: string };

function restoreRoute<T extends Held>(route: T): T {
  if (!route.apilixPendingSync) return route;
  const { apilixPendingScript, apilixPendingSync: _mark, apilixPendingImport, ...rest } = route;
  void _mark;
  return { ...rest, script: both(apilixPendingScript, rest.script), ...(apilixPendingImport !== undefined ? { apilixPendingScript: apilixPendingImport } : {}) } as unknown as T;
}

/** The flow with each of its Script blocks passed through `fn`: their `data` holds a script like a mock route does. */
function mapScripts(flow: ApilixFlow, fn: (data: Held, kind: string) => Held): ApilixFlow {
  if (!flow.nodes.some((n) => n?.type === 'script')) return flow;
  // the same code in another collection may reach other domains, secrets and variables: it is not the one that was reviewed
  return { ...flow, nodes: flow.nodes.map((n) => (n?.type === 'script' && n.data && typeof n.data === 'object' ? { ...n, data: fn(texts(n.data as Held), `flow ${String(n.data.collectionId ?? '')}`) as Record<string, unknown> } : n)) };
}
/** A file can hold anything under these names. */
function texts(data: Held): Held {
  const wrong = (['script', 'apilixPendingScript', 'apilixPendingImport'] as const).filter((k) => data[k] !== undefined && typeof data[k] !== 'string');
  if (wrong.length === 0) return data;
  const out = { ...data };
  for (const k of wrong) delete out[k];
  return out;
}

type AiData = Record<string, unknown>;
const MARKS = ['apilixPendingScript', 'apilixPendingSync', 'apilixPendingImport'];
const without = (data: AiData, keys: string[]): AiData => (keys.some((k) => k in data) ? Object.fromEntries(Object.entries(data).filter(([k]) => !keys.includes(k))) : data);
const filled = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';
/** The mark of a block that waits: the engine looks for a text. */
const WAITS = 'review';

/** The flow with the data of each of its AI blocks passed through `fn`. */
function mapAi(flow: ApilixFlow, fn: (data: AiData) => AiData): ApilixFlow {
  if (!flow.nodes.some((n) => n?.type === 'ai')) return flow;
  return { ...flow, nodes: flow.nodes.map((n) => (n?.type === 'ai' && n.data && typeof n.data === 'object' ? { ...n, data: fn(n.data) } : n)) };
}
const aiWaits = (d: AiData): boolean => filled(d.apilixPendingScript) || filled(d.apilixPendingImport);
/** A block with nothing to send, and that calls nothing, is no risk: a saved answer is a value like another. */
const aiSends = (d: AiData): boolean => d.mode !== 'saved' || filled(d.prompt) || filled(d.system);
const fieldsOf = (d: AiData): Array<AiData | null> => (Array.isArray(d.fields) ? d.fields : []);
/** What the user reviews: what is sent. */
const aiKey = (d: AiData): string => `ai ${JSON.stringify([d.mode === 'saved', d.system ?? '', d.prompt ?? '', d.attach === true ? [d.from ?? '', d.pick ?? '', d.path ?? '', d.header ?? ''] : null, d.output === 'json' ? fieldsOf(d).map((f) => [f?.name ?? '', f?.type ?? 'text', f?.description ?? '']) : null])}`;
/** The mark of a sync is a choice of this computer; the one of an import goes with the block. */
const aiToWire = (d: AiData): AiData => without(d, d.apilixPendingSync ? ['apilixPendingScript', 'apilixPendingSync'] : []);
const aiAside = (d: AiData): AiData => { const clean = without(d, MARKS); return aiSends(clean) ? { ...clean, apilixPendingImport: WAITS } : clean; };

const PICKED: Record<string, string> = { status: 'the status', body: 'the whole body' };
/** What an AI block sends, for the review window. */
function aiText(d: AiData, flow: ApilixFlow): string {
  const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v));
  const pick = str(d.pick) || 'json';
  const source = d.from ? flow.nodes.find((n) => n?.id === d.from) : undefined;
  const from = !d.from ? 'the last request sent' : source ? `"${nodeLabel({ ...source, data: source.data ?? {} })}"` : 'a request that is no longer there';
  return [
    d.mode === 'saved' && 'Uses its saved answer: nothing is sent, unless it is set to ask the AI.',
    filled(d.system) && `Instructions:\n${str(d.system)}`,
    `Message:\n${str(d.prompt) || '(empty)'}`,
    d.attach === true && `With ${pick === 'json' ? `the field "${str(d.path)}"` : pick === 'header' ? `the header "${str(d.header)}"` : PICKED[pick] ?? pick} of the response of ${from}`,
    d.output === 'json' && `Fields of the answer:\n${fieldsOf(d).map((f) => `${str(f?.name)} (${str(f?.type) || 'text'})${f?.description ? `: ${str(f.description)}` : ''}`).join('\n')}`,
    filled(d.saved) && `Saved answer:\n${str(d.saved)}`,
  ].filter(Boolean).join('\n\n');
}

function restoreTree<T extends Node>(node: T): T {
  const next = restoreNode(node);
  if (next.item) next.item = next.item.map(restoreTree);
  return next as T;
}

/** The workspace as the other computers must see it: scripts waiting here since a sync are back in their place. */
export function toWire(data: WorkspaceData): WorkspaceData {
  return {
    ...data,
    ...(data.collections ? { collections: data.collections.map((c) => restoreTree(c as AppCollection & Node)) } : {}),
    ...(data.mockRoutes ? { mockRoutes: data.mockRoutes.map(restoreRoute) } : {}),
    ...(data.flows ? { flows: readFlows(data.flows).map((f) => mapAi(mapScripts(f, restoreRoute), aiToWire)) } : {}),
  };
}

const eventKey = (e: CollectionEvent) => `event ${codeOf(e)}`;

/**
 * The code of every script that can run in this workspace. `mixed`: a script waiting here and one written here in the
 * same place are sent as one; when that one comes back, the part written here goes on running.
 */
function runnableScripts(data: WorkspaceData): { known: Set<string>; mixed: Map<string, { theirs: string; mine: string }> } {
  const known = new Set<string>();
  const mixed = new Map<string, { theirs: string; mine: string }>();
  const mix = (kind: string, theirs?: string, mine?: string) => { if (theirs?.trim() && mine?.trim()) mixed.set(`${kind} ${joined(theirs, mine)}`, { theirs, mine }); };
  const walk = (node: Node) => {
    for (const e of written(node.event)) {
      known.add(eventKey(e));
      for (const held of node.apilixPendingEvent ?? []) if (held.apilixSyncAt !== undefined && held.listen === e.listen) mix('event', codeOf(held), codeOf(e));
    }
    const mongo = node.request?.mongodb;
    if (mongo?.script) known.add(`mongo ${mongo.script}`);
    if (mongo?.apilixPendingSync) mix('mongo', mongo.apilixPendingScript, mongo.script);
    node.item?.forEach(walk);
  };
  (data.collections ?? []).forEach((c) => walk(c as AppCollection & Node));
  for (const r of data.mockRoutes ?? []) {
    if (r.script) known.add(`mock ${r.script}`);
    if (r.apilixPendingSync) mix('mock', r.apilixPendingScript, r.script);
  }
  for (const f of data.flows ?? []) {
    mapScripts(f, (d, kind) => {
      if (d.script) known.add(`${kind} ${d.script}`);
      if (d.apilixPendingSync) mix(kind, d.apilixPendingScript, d.script);
      return d;
    });
    mapAi(f, (d) => { if (!aiWaits(d)) known.add(aiKey(d)); return d; });
  }
  return { known, mixed };
}

/**
 * The local copy of what a sync brought: a script already enabled in `local` (same code, wherever it is) stays
 * enabled, any other one waits for the user's review.
 */
export function receiveSynced(received: WorkspaceData, local: WorkspaceData): WorkspaceData {
  const { known, mixed } = runnableScripts(local);
  const holdScript = <T extends Held>(kind: string, route: T): T => {
    if (!route.script?.trim() || known.has(`${kind} ${route.script}`)) return route;
    const { script, apilixPendingScript: imported, ...rest } = route;
    const mix = mixed.get(`${kind} ${script}`);
    return { ...rest, ...(mix ? { script: mix.mine } : {}), apilixPendingScript: mix?.theirs ?? script, apilixPendingSync: true, ...(imported !== undefined ? { apilixPendingImport: imported } : {}) } as unknown as T;
  };
  const hold = <T extends Node>(node: T): T => {
    const next: Node = { ...node };
    const kinds = new Set(written(next.event).filter((e) => !known.has(eventKey(e))).map((e) => e.listen));
    if (kinds.size) {
      const withCode = (e: CollectionEvent, code: string) => ({ ...e, script: { ...e.script, exec: code.split('\n') } });
      const first = (e: CollectionEvent) => next.event!.find((o) => o.listen === e.listen) === e; // the one a script written here joins
      const mixOf = (e: CollectionEvent) => (kinds.has(e.listen) && first(e) ? mixed.get(eventKey(e)) : undefined);
      const held = next.event!.flatMap((e, i) => (kinds.has(e.listen) ? [{ ...(mixOf(e) ? withCode(e, mixOf(e)!.theirs) : e), apilixSyncAt: i }] : []));
      const rest = next.event!.flatMap((e) => (!kinds.has(e.listen) ? [e] : mixOf(e) ? [withCode(e, mixOf(e)!.mine)] : []));
      next.apilixPendingEvent = [...(next.apilixPendingEvent ?? []), ...held];
      if (rest.length) next.event = rest;
      else delete next.event;
    }
    const mongo = next.request?.mongodb;
    if (mongo) next.request = { ...next.request!, mongodb: holdScript('mongo', mongo) };
    if (next.item) next.item = next.item.map(hold);
    return next as T;
  };
  const holdAi = (d: AiData): AiData => (aiSends(d) && !aiWaits(d) && !known.has(aiKey(d)) ? { ...d, apilixPendingScript: WAITS, apilixPendingSync: true } : d);
  const wire = toWire(received);
  return {
    ...wire,
    ...(wire.collections ? { collections: wire.collections.map((c) => hold(c as AppCollection & Node)) } : {}),
    ...(wire.mockRoutes ? { mockRoutes: wire.mockRoutes.map((r) => holdScript('mock', r)) } : {}),
    ...(wire.flows ? { flows: wire.flows.map((f) => mapAi(mapScripts(f, (d, kind) => holdScript(kind, d)), holdAi)) } : {}),
  };
}

/**
 * The next sync base when nothing was sent: the remote version, so that local changes still count as such. Cookies and
 * the open environment are not changes to send.
 */
export const unsentBase = (remote: WorkspaceData, local: WorkspaceData): WorkspaceData =>
  ({ ...receiveSynced(remote, local), cookieJar: local.cookieJar, activeEnvironmentId: local.activeEnvironmentId });

const isAi = (s: PendingScript) => s.kind === 'AI';
/** "2 scripts", "1 AI block", "2 scripts and 1 AI block". */
export function countWaiting(waiting: PendingScript[], fresh = ''): string {
  const blocks = waiting.filter(isAi).length;
  const say = (n: number, one: string) => (n > 0 ? [`${n} ${fresh}${one}${n === 1 ? '' : 's'}`] : []);
  return [...say(waiting.length - blocks, 'script'), ...say(blocks, 'AI block')].join(' and ');
}

/** Added to the message of a sync: what waits for a review in what it brought, '' for nothing. */
export function pendingAfterSync(data: WorkspaceData): string {
  const waiting = [...(data.collections ?? []).flatMap((c) => pendingScripts(c, '')), ...pendingRouteScripts(data.mockRoutes ?? []), ...pendingFlowScripts(data.flows ?? [])];
  return waiting.length === 0 ? '' : ` — ${countWaiting(waiting)} disabled until you review ${waiting.length === 1 ? 'it' : 'them'}`;
}

// ─── Import and review ──────────────────────────────────────────────────────

function setAside<T extends Node>(node: T): T {
  const next: Node = restoreNode(node); // a file cannot keep the mark of a sync
  const found = written(next.event);
  if (found.length) {
    next.apilixPendingEvent = mergeEvents(written(next.apilixPendingEvent), found);
    delete next.event;
  }
  const mongo = next.request?.mongodb;
  if (mongo?.script?.trim()) {
    const { script, ...rest } = mongo;
    next.request = { ...next.request!, mongodb: { ...rest, apilixPendingScript: both(rest.apilixPendingScript, script) } };
  }
  if (next.item) next.item = next.item.map(setAside);
  return next as T;
}

function enable<T extends Node>(node: T): T {
  const next: Node = restoreNode(node);
  if (next.apilixPendingEvent) {
    const merged = mergeEvents(next.apilixPendingEvent, written(next.event));
    if (merged.length) next.event = merged;
    delete next.apilixPendingEvent;
  }
  const mongo = next.request?.mongodb;
  if (mongo?.apilixPendingScript !== undefined) {
    const { apilixPendingScript, ...rest } = mongo;
    next.request = { ...next.request!, mongodb: { ...rest, script: both(apilixPendingScript, rest.script) } };
  }
  if (next.item) next.item = next.item.map(enable);
  return next as T;
}

export const quarantineItems = (items: CollectionItem[]): CollectionItem[] => items.map(setAside);
export const quarantineCollection = <T extends AppCollection>(col: T): T => setAside(col as T & Node);
export const approveItem = (item: CollectionItem): CollectionItem => enable(item);
export const approveCollection = <T extends AppCollection>(col: T): T => enable(col as T & Node);

function enableHeld<T extends Held>(route: T): T {
  const r = restoreRoute(route);
  if (r.apilixPendingScript === undefined) return r;
  const { apilixPendingScript, ...rest } = r;
  return { ...rest, script: both(apilixPendingScript, rest.script) } as unknown as T;
}
function setHeldAside<T extends Held>(route: T): T {
  const r = restoreRoute(route);
  if (!r.script?.trim()) return r;
  const { script, ...rest } = r;
  return { ...rest, apilixPendingScript: both(rest.apilixPendingScript, script) } as unknown as T;
}

export const approveRoutes = (routes: MockRoute[]): MockRoute[] => routes.map(enableHeld);
export const approveFlow = (flow: ApilixFlow): ApilixFlow => mapAi(mapScripts(flow, enableHeld), (d) => without(d, MARKS));
export const quarantineFlow = (flow: ApilixFlow): ApilixFlow => mapAi(mapScripts(flow, setHeldAside), aiAside);

/** An imported workspace file: the scripts of its collections, of its mock routes and of its flows. */
export function quarantineWorkspaceData(data: WorkspaceData): WorkspaceData {
  return {
    ...data,
    collections: (data.collections ?? []).map(quarantineCollection),
    mockRoutes: (data.mockRoutes ?? []).map(setHeldAside),
    ...(data.flows ? { flows: readFlows(data.flows).map(quarantineFlow) } : {}),
  };
}

type EditorScripts = { method: string; testScript: string; preRequestScript: string; bodyRaw: string };

/** The MongoDB editor holds its whole configuration as text: enable the script inside it. */
function approveMongoText(text: string): string {
  try {
    const mongodb = JSON.parse(text);
    if (mongodb?.apilixPendingScript === undefined) return text;
    return JSON.stringify(approveItem({ name: '', request: { mongodb } } as unknown as CollectionItem).request!.mongodb, null, 2);
  } catch {
    return text; // being edited: not valid JSON yet
  }
}

/**
 * Bring scripts just enabled into an editor that is already open, or saving it would drop them. `enabled` is the
 * editor state of the enabled item; unsaved edits (`dirty`) are kept.
 */
export function enableInEditor<T extends EditorScripts>(edit: T, enabled: EditorScripts, dirty: boolean): T {
  const join = (mine: string, theirs: string) => (!dirty || !mine.trim() ? theirs : !theirs.trim() || theirs.includes(mine) ? theirs : joined(theirs, mine));
  return {
    ...edit,
    testScript: join(edit.testScript, enabled.testScript),
    preRequestScript: join(edit.preRequestScript, enabled.preRequestScript),
    ...(edit.method === 'MONGO' ? { bodyRaw: approveMongoText(edit.bodyRaw) } : {}),
  };
}

const waitingCode = (held?: Held): string[] => [held?.apilixPendingImport, held?.apilixPendingScript].filter((c): c is string => !!c);

const KINDS: Record<string, string> = { prerequest: 'pre-request', test: 'test' };

/** Everything set aside in a collection (or a list of items), for the review window. */
export function pendingScripts(root: Node, name: string): PendingScript[] {
  const out: PendingScript[] = [];
  const walk = (node: Node, where: string) => {
    for (const e of written(node.apilixPendingEvent)) out.push({ where, kind: KINDS[e.listen] ?? e.listen, code: codeOf(e) });
    for (const code of waitingCode(node.request?.mongodb)) out.push({ where, kind: 'MongoDB', code });
    for (const child of node.item ?? []) walk(child, `${where} › ${child.name}`);
  };
  walk(root, name);
  return out;
}

export const pendingRouteScripts = (routes: MockRoute[]): PendingScript[] =>
  routes.flatMap((r) => waitingCode(r).map((code) => ({ where: `${r.method} ${r.path}`, kind: 'mock route', code })));

export const pendingFlowScripts = (flows: readonly ApilixFlow[]): PendingScript[] => flows.flatMap((f) => {
  const out: PendingScript[] = [];
  for (const n of f.nodes) {
    if (!n?.data || typeof n.data !== 'object') continue;
    if (n.type === 'script') for (const code of waitingCode(texts(n.data as Held))) out.push({ where: `${f.name} › ${n.label || 'Script'}`, kind: 'flow', code });
    if (n.type === 'ai' && aiWaits(n.data)) out.push({ where: `${f.name} › ${n.label || 'AI'}`, kind: 'AI', code: aiText(n.data, f) });
  }
  return out;
});

/** Whether every script waiting in `item` is among the ones shown for review. */
export function allReviewed(item: CollectionItem, shown: PendingScript[]): boolean {
  const codes = new Set(shown.map((s) => `${s.kind} ${s.code}`));
  return pendingScripts(item, '').every((s) => codes.has(`${s.kind} ${s.code}`));
}

export const countScripts = (collections: AppCollection[]): number =>
  collections.reduce((n, c) => n + pendingScripts(c, c.info.name).length, 0);
