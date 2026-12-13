import { checkConformance, type ConformanceResponse, type ConformanceResultInput } from '../api';
import type { SavedRunnerRun } from '../types';
import { parseSpecText } from './openApiCoverage';

/** What the server accepts (see packages/server/conformance-routes.js): a number of responses, a size per body. */
export const MAX_CONFORMANCE_RESULTS = 500;
export const MAX_CONFORMANCE_BODY_CHARS = 1_000_000;
/** A whole request stays well under the 50 MB the server reads (a body is escaped inside JSON). */
export const MAX_CONFORMANCE_TOTAL_CHARS = 10_000_000;

/**
 * What the server needs from a run: the responses that have a status and a body. A body over the per-body limit is left
 * out (`tooLarge`) rather than making the server refuse everything; `left` counts the ones that did not fit in the
 * number or the total size of a request.
 */
export function resultsForConformance(run: SavedRunnerRun): { results: ConformanceResultInput[]; left: number; tooLarge: number } {
  const results: ConformanceResultInput[] = [];
  let left = 0;
  let tooLarge = 0;
  let total = 0;
  for (const it of run.iterations) {
    for (const r of it.results) {
      if (typeof r.status !== 'number' || r.status <= 0 || typeof r.body !== 'string' || r.body === '') continue;
      if (r.body.length > MAX_CONFORMANCE_BODY_CHARS) { tooLarge++; continue; }
      if (results.length >= MAX_CONFORMANCE_RESULTS || total + r.body.length > MAX_CONFORMANCE_TOTAL_CHARS) { left++; continue; }
      total += r.body.length;
      results.push({
        ...(r.requestId ? { requestId: r.requestId } : {}),
        name: r.name,
        method: r.method,
        url: r.url, // as in the CLI report: the URL written in the request, not the last redirect hop
        status: r.status,
        ...(r.headers ? { headers: r.headers } : {}),
        body: r.body,
      });
    }
  }
  return { results, left, tooLarge };
}

export async function conformanceOfRun(specText: string, run: SavedRunnerRun): Promise<ConformanceResponse & { left: number; tooLarge: number }> {
  const spec = parseSpecText(specText);
  const { results, left, tooLarge } = resultsForConformance(run);
  const response = await checkConformance(spec, results);
  return { ...response, left, tooLarge };
}
