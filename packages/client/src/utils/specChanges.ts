import { diffSpecs, normalizePath } from '@apilix/core/openapi-diff';
import type { AppCollection } from '../types';
import { analyzeCollectionCoverage, canCreateRequest, parseSpecText } from './openApiCoverage';

export type ChangeSeverity = 'breaking' | 'warning' | 'info';

export interface SpecChange {
  severity: ChangeSeverity;
  code: string;
  method?: string;
  path?: string;
  location?: string;
  message: string;
}

export interface SpecDiffResult {
  old: { title?: string; version?: string; format: string };
  new: { title?: string; version?: string; format: string };
  changes: SpecChange[];
  summary: { breaking: number; warning: number; info: number; total: number; operationsOld: number; operationsNew: number };
}

/** Both texts are parsed here so the error says which one is wrong. */
export function diffSpecTexts(oldText: string, newText: string): SpecDiffResult {
  let before: Record<string, unknown>;
  let after: Record<string, unknown>;
  try { before = parseSpecText(oldText); } catch (e) { throw new Error(`The older version: ${e instanceof Error ? e.message : String(e)}`); }
  try { after = parseSpecText(newText); } catch (e) { throw new Error(`The newer version: ${e instanceof Error ? e.message : String(e)}`); }
  return diffSpecs(before, after) as SpecDiffResult;
}

const opKey = (method: string, path: string) => `${method.toUpperCase()} ${normalizePath(path)}`;

export interface RequestRef { id?: string; name: string }

/**
 * For each change that concerns an operation of the older version, the requests of the collection that call it:
 * "this breaking change touches 2 of your requests". Index-aligned with `diff.changes`.
 */
export function impactOnCollection(diff: SpecDiffResult, oldText: string, collection: AppCollection): RequestRef[][] {
  const coverage = analyzeCollectionCoverage(oldText, collection);
  const byOperation = new Map<string, RequestRef[]>();
  for (const op of coverage.operations) byOperation.set(opKey(op.method, op.path), op.requests);
  return diff.changes.map(c => (c.method && c.path ? byOperation.get(opKey(c.method, c.path)) ?? [] : []));
}

export interface AddedOperation { method: string; path: string; covered: boolean }

/** Operations the newer version adds, and whether the collection already has a request for them. */
export function addedOperations(diff: SpecDiffResult, newText: string, collection: AppCollection): AddedOperation[] {
  const added = diff.changes.filter(c => c.code === 'operation-added' && c.method && c.path);
  if (!added.length) return [];
  const coverage = analyzeCollectionCoverage(newText, collection);
  const covered = new Map(coverage.operations.map(o => [opKey(o.method, o.path), o.covered]));
  return added
    .filter(c => canCreateRequest(c.method as string))
    .map(c => ({ method: c.method as string, path: c.path as string, covered: covered.get(opKey(c.method as string, c.path as string)) === true }));
}

const oneLine = (text: string) => text.split('\n').join(' ').trim();

/** The comparison as Markdown, for a release note or a pull request. */
export function changesToMarkdown(diff: SpecDiffResult, impacts?: RequestRef[][]): string {
  const label = (s: SpecDiffResult['old']) => `${s.title || 'API'}${s.version ? ` ${s.version}` : ''}`;
  const lines = [`# ${label(diff.old)} → ${label(diff.new)}`, '', `${diff.summary.breaking} breaking, ${diff.summary.warning} warning(s), ${diff.summary.info} other change(s).`];
  for (const [severity, title] of [['breaking', 'Breaking changes'], ['warning', 'Warnings'], ['info', 'Other changes']] as const) {
    const list = diff.changes.map((c, i) => ({ c, i })).filter(x => x.c.severity === severity);
    if (!list.length) continue;
    lines.push('', `## ${title} (${list.length})`, '');
    for (const { c, i } of list) {
      const where = c.method ? `\`${c.method} ${c.path}\`` : 'API';
      const loc = c.location && c.location !== 'operation' ? ` ${oneLine(c.location)}` : '';
      const hit = impacts?.[i]?.length ? ` — used by: ${impacts[i].map(r => oneLine(r.name)).join(', ')}` : '';
      lines.push(`- ${where}${loc}: ${oneLine(c.message)}${hit}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
