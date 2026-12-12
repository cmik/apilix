import { load as yamlLoad } from 'js-yaml';
import { analyzeCoverage } from '@apilix/core/openapi-coverage';
import type { AppCollection, CollectionItem, SavedRunnerRun } from '../types';
import { assignFreshIds, filterOpenApiItemsByRequestIds, parseOpenApiSpecWithPreview } from './openApiUtils';
import { buildRunReport } from './runReportExport';

export interface CoverageOperation {
  method: string;
  path: string;
  operationId?: string;
  summary?: string;
  tags: string[];
  deprecated: boolean;
  documentedStatuses: string[];
  covered: boolean;
  requests: { id?: string; name: string }[];
  testedStatuses: string[];
  untestedStatuses: string[];
}

export interface CoverageResult {
  spec: { title?: string; version?: string; format: string };
  operations: CoverageOperation[];
  unmatchedRequests: { id?: string; name: string; method: string; url: string }[];
  undocumentedResponses: { method: string; path: string; status: number; count: number; requests: string[] }[];
  summary: {
    operations: number;
    covered: number;
    uncovered: number;
    coveragePct: number;
    responsesDocumented: number;
    responsesTested: number;
    unmatchedRequests: number;
    undocumentedResponses: number;
  };
}

/** A specification can be large and comes from outside: refuse what cannot be a spec file. */
export const MAX_SPEC_CHARS = 5_000_000;

/** Parses a JSON or YAML OpenAPI / Swagger document. Throws a readable error. */
export function parseSpecText(text: string): Record<string, unknown> {
  if (text.length > MAX_SPEC_CHARS) throw new Error('The specification is too large (over 5 MB).');
  const trimmed = text.trimStart();
  let spec: unknown;
  try {
    spec = trimmed.startsWith('{') || trimmed.startsWith('[') ? JSON.parse(text) : yamlLoad(text);
  } catch (e) {
    throw new Error(`The specification is neither valid JSON nor valid YAML: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('The specification must be an object.');
  return spec as Record<string, unknown>;
}

/** The latest saved run of a collection, if any, to know which statuses were really returned. */
export function latestRunOf(collectionId: string, runs: SavedRunnerRun[]): SavedRunnerRun | undefined {
  let best: SavedRunnerRun | undefined;
  for (const r of runs) {
    if (r.collectionId !== collectionId) continue;
    if (!best || (r.executedAt ?? r.timestamp) > (best.executedAt ?? best.timestamp)) best = r;
  }
  return best;
}

export function analyzeCollectionCoverage(
  specText: string,
  collection: AppCollection,
  opts: { run?: SavedRunnerRun; ignoreDeprecated?: boolean; appVersion?: string } = {},
): CoverageResult {
  const spec = parseSpecText(specText);
  const report = opts.run ? buildRunReport(opts.run, opts.appVersion ?? '') : undefined;
  return analyzeCoverage(spec, collection, { report, ignoreDeprecated: opts.ignoreDeprecated }) as CoverageResult;
}

/** Methods the OpenAPI importer builds a request for (it has no TRACE). */
const CREATABLE_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
export const canCreateRequest = (method: string): boolean => CREATABLE_METHODS.includes(method.toUpperCase());

/**
 * The request the specification describes for an operation, as a ready-to-add item (fresh id).
 * Returns undefined when the importer does not produce one for this operation.
 */
export function requestForOperation(specText: string, method: string, path: string): CollectionItem | undefined {
  const parsed = parseOpenApiSpecWithPreview(specText);
  const wanted = `oa:${method.toUpperCase()}:${path}`;
  const kept = assignFreshIds(filterOpenApiItemsByRequestIds(parsed.items, [wanted]));
  const first = (nodes: CollectionItem[]): CollectionItem | undefined => {
    for (const n of nodes) {
      if (n.item) {
        const f = first(n.item);
        if (f) return f;
      } else if (n.request) {
        return n;
      }
    }
    return undefined;
  };
  return first(kept);
}

/** Adds the request at the root of the collection (the user moves it where it belongs). */
export function withAddedRequest(collection: AppCollection, item: CollectionItem): AppCollection {
  return { ...collection, item: [...collection.item, item] };
}
