import { checkConformance, type ConformanceResponse, type ConformanceResultInput } from '../api';
import type { SavedRunnerRun } from '../types';
import { parseSpecText } from './openApiCoverage';

/** The server checks at most this many responses at once (see packages/server/conformance-routes.js). */
export const MAX_CONFORMANCE_RESULTS = 500;

/** What the server needs from a run: the responses that have a status and a body. */
export function resultsForConformance(run: SavedRunnerRun): { results: ConformanceResultInput[]; left: number } {
  const all: ConformanceResultInput[] = [];
  for (const it of run.iterations) {
    for (const r of it.results) {
      if (typeof r.status !== 'number' || r.status <= 0 || typeof r.body !== 'string' || r.body === '') continue;
      all.push({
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
  return { results: all.slice(0, MAX_CONFORMANCE_RESULTS), left: Math.max(0, all.length - MAX_CONFORMANCE_RESULTS) };
}

export async function conformanceOfRun(specText: string, run: SavedRunnerRun): Promise<ConformanceResponse & { left: number }> {
  const spec = parseSpecText(specText);
  const { results, left } = resultsForConformance(run);
  const response = await checkConformance(spec, results);
  return { ...response, left };
}
