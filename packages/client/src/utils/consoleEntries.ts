import type { ConsoleEntry, RunnerIterationResult } from '../types';
import { inRunOrder } from './childRequests';

/** What the console shows for a request of a run: the requests its scripts sent (before, after), and itself, in the order they ran. */
export function consoleEntries(data: RunnerIterationResult): ConsoleEntry[] {
  const at = Date.now();
  const out: ConsoleEntry[] = [];
  const add = (method: string, url: string, r: Omit<Partial<RunnerIterationResult>, 'url' | 'method' | 'status'> & { status?: number | null }) => {
    out.push({
      id: (at + out.length).toString(36) + Math.random().toString(36).slice(2),
      timestamp: at + out.length,
      method,
      url,
      requestHeaders: Object.entries(r.requestHeaders ?? {}).map(([key, value]) => ({ key, value: String(value) })),
      requestBody: r.requestBody,
      scriptLogs: r.scriptLogs ?? [],
      response: {
        status: (method === 'SCRIPT' ? 0 : r.status) as number, // the script of a flow has none
        statusText: r.statusText ?? '',
        responseTime: r.responseTime ?? 0,
        headers: r.headers ?? {},
        body: r.body ?? '',
        size: r.size ?? 0,
        testResults: r.testResults ?? [],
        error: r.error ?? null,
      },
    });
  };
  const order = inRunOrder(data);
  for (const child of order.before) add(child.method, child.result.resolvedUrl ?? child.name, child.result as Partial<RunnerIterationResult>);
  add(data.method, data.method === 'SCRIPT' ? data.name : data.resolvedUrl ?? data.url, data);
  for (const child of order.after) add(child.method, child.result.resolvedUrl ?? child.name, child.result as Partial<RunnerIterationResult>);
  return out;
}
