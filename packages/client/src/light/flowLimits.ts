import { nodeLabel, sendsRequest, subFlows } from '@apilix/core/flow-model';
import type { ApilixFlow, AppState, FlowNode } from '../types';
import { drawable } from '../utils/flowEdit';
import { findItemInTree, resolveInheritedAuth } from '../utils/treeHelpers';
import { SERVER_ONLY_METHODS } from './serverMethods';

type Sources = Pick<AppState, 'collections' | 'flows' | 'cookieJar'>;
const SENT_AUTH = new Set(['noauth', 'inherit', 'bearer', 'basic', 'apikey']);

/** What the browser cannot do of one block, or null. */
function limitOf(node: FlowNode, collections: Sources['collections']): string | null {
  if (node.type === 'script') return /\.\s*db\b/.test(String(node.data.script ?? '')) ? 'its script asks a database, which a browser cannot do' : null;
  if (node.type === 'ai') return node.data.mode === 'saved' ? null : 'a browser does not call the AI (a saved answer works)';
  if (!sendsRequest(node)) return null;
  const collection = collections.find(c => c._id === node.data.collectionId);
  const request = collection && findItemInTree(collection.item, String(node.data.requestId))?.request;
  if (!collection || !request) return null; // told by checkFlow
  const typed = request as unknown as Record<string, unknown>;
  const kind = typed.requestType;
  if ((kind && kind !== 'http') || typed.mongodb || typed.database || typed.grpc || typed.sql || SERVER_ONLY_METHODS.has(String(request.method).toUpperCase()) || String(request.method).toUpperCase() === 'WS') return 'a browser cannot send this kind of request';
  const auth = request.auth && request.auth.type !== 'inherit' ? request.auth : resolveInheritedAuth(collection.item, String(node.data.requestId), collection.auth);
  if (auth?.type && !SENT_AUTH.has(auth.type)) return `it is sent without its authentication (${auth.type})`;
  const body = request.body as { mode?: string; formdata?: Array<{ type?: string; disabled?: boolean }> } | undefined;
  if (body?.mode === 'file' || (body?.mode === 'formdata' && body.formdata?.some(f => f.type === 'file' && !f.disabled))) return 'it is sent without its file';
  return null;
}

/** What will not work when the browser runs this flow by itself, in the form of the notes of `checkFlow`. */
export function webFlowNotes(flow: ApilixFlow, sources: Sources): Array<{ level: 'warning'; nodeId?: string; message: string }> {
  const { collections, flows } = sources;
  const notes: ReturnType<typeof webFlowNotes> = [];
  for (const node of drawable(flow.nodes)) {
    const own = limitOf(node, collections);
    if (own) notes.push({ level: 'warning', nodeId: node.id, message: `"${nodeLabel(node)}" needs the local agent: ${own}` });
    if (node.type !== 'flow') continue;
    for (const inner of subFlows({ ...flow, nodes: [node] }, flows).flows) {
      for (const n of drawable(inner.nodes)) {
        const why = limitOf(n, collections);
        if (why) notes.push({ level: 'warning', nodeId: node.id, message: `"${nodeLabel(n)}" of the flow "${inner.name}" needs the local agent: ${why}` });
      }
    }
  }
  const sending = [flow, ...subFlows(flow, flows).flows].flatMap(f => drawable(f.nodes)).filter(n => sendsRequest(n) || (n.type === 'script' && /executeRequest/.test(String(n.data.script ?? '')))).length;
  const hasCookies = Object.values(sources.cookieJar ?? {}).some(list => Array.isArray(list) && list.length > 0);
  if (sending > 1 || (sending > 0 && hasCookies)) notes.push({ level: 'warning', message: 'Cookies are neither sent nor kept from one request to the next in the web version: an API that signs in with a cookie needs the local agent' });
  return notes;
}
