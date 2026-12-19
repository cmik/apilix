import { MAX_SPEC_CHARS, parseSpecText } from './openApiCoverage';
import { diffSpecTexts } from './specChanges';
import { baseOf, getSpecSlot, setPendingSpec, type SpecSlot } from './specMemory';

/** What a look at the specification's source found. */
export interface SpecUpdateSummary {
  added: number;
  removed: number;
  /** Other differences the comparison reports (parameters, schemas, servers...). */
  other: number;
  breaking: number;
}

export type SpecCheck =
  | { status: 'no-source' }
  | { status: 'unchanged' }
  /** `known`: the same newer version was already found by an earlier check. */
  | { status: 'changed'; summary: SpecUpdateSummary; known: boolean }
  | { status: 'error'; message: string };

const FETCH_TIMEOUT_MS = 20_000;

/** Downloads a specification. Only http(s), at most MAX_SPEC_CHARS, and it must look like an OpenAPI / Swagger document. */
export async function fetchSpecText(url: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new Error('The source address is not a valid URL.'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('Only http and https addresses can be used.');
  const response = await fetchImpl(parsed.toString(), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: 'follow' });
  if (!response.ok) throw new Error(`HTTP ${response.status}${response.statusText ? `: ${response.statusText}` : ''}`);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_SPEC_CHARS) throw new Error('The specification is too large (over 5 MB).');
  const text = await response.text();
  if (text.length > MAX_SPEC_CHARS) throw new Error('The specification is too large (over 5 MB).');
  const spec = parseSpecText(text);
  if (!spec.openapi && !spec.swagger) throw new Error('The address does not return an OpenAPI or Swagger document.');
  return text;
}

/** Counts of what changed between two versions of a specification. */
export function summarizeChanges(oldText: string, newText: string): SpecUpdateSummary {
  const { changes, summary } = diffSpecTexts(oldText, newText);
  const added = changes.filter(c => c.code === 'operation-added').length;
  const removed = changes.filter(c => c.code === 'operation-removed').length;
  return { added, removed, other: changes.length - added - removed, breaking: summary.breaking };
}

/**
 * Fetches the collection's source again and compares it with the version the collection was built from (the base: the one remembered at import or at the last update).
 * A newer version is kept as "pending" on this device; nothing in the collection is touched.
 * A version that differs only in wording the comparison does not look at counts as unchanged.
 */
export async function checkSpecUpdate(workspaceId: string, collectionId: string, fetchImpl: typeof fetch = fetch): Promise<SpecCheck> {
  const slot: SpecSlot | undefined = getSpecSlot(workspaceId, collectionId);
  const url = slot?.source?.url;
  if (!slot || !url) return { status: 'no-source' };
  try {
    const text = await fetchSpecText(url, fetchImpl);
    // The slot may have changed while the source was being read (another check, a file loaded in the window).
    const fresh = getSpecSlot(workspaceId, collectionId);
    if (!fresh || fresh.source?.url !== url) return { status: 'unchanged' };
    const base = baseOf(fresh);
    if (text === base.text) {
      setPendingSpec(workspaceId, collectionId, undefined);
      return { status: 'unchanged' };
    }
    const summary = summarizeChanges(base.text, text);
    if (summary.added + summary.removed + summary.other === 0) {
      setPendingSpec(workspaceId, collectionId, undefined);
      return { status: 'unchanged' };
    }
    if (fresh.pending?.text === text) return { status: 'changed', summary, known: true };
    if (!setPendingSpec(workspaceId, collectionId, { name: base.name, text })) {
      return { status: 'error', message: 'A newer version exists but could not be kept on this device (too large, or the browser storage is full).' };
    }
    return { status: 'changed', summary, known: false };
  } catch (e) {
    return { status: 'error', message: e instanceof Error ? e.message : String(e) };
  }
}

/** "2 new, 1 removed, 4 changed" for a badge or a message. */
export function describeSummary(s: SpecUpdateSummary): string {
  const parts: string[] = [];
  if (s.added) parts.push(`${s.added} new`);
  if (s.removed) parts.push(`${s.removed} removed`);
  if (s.other) parts.push(`${s.other} other change${s.other === 1 ? '' : 's'}`);
  return parts.join(', ') || 'no change';
}
