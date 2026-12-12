import { summarizeRun, buildJsonReport, buildJUnitReport } from '@apilix/core/runner-reporters';
import { buildHtmlReport, redactReport } from '@apilix/core/run-report-html';
import { evaluateBudgets } from '@apilix/core/budgets';
import type { SavedRunnerRun } from '../types';
import type { FlakyAnalysis } from './runHistory';

export type ReportFormat = 'json' | 'junit' | 'html';

export const REPORT_FORMATS: Array<{ format: ReportFormat; label: string; hint: string }> = [
  { format: 'html', label: 'HTML report', hint: 'One file to open or share: summary, filters, request and response details' },
  { format: 'json', label: 'JSON report', hint: 'Same format as "apilix run --reporter json": usable with --rerun-failed and apilix compare' },
  { format: 'junit', label: 'JUnit XML', hint: 'For CI dashboards' },
];

export interface ExportedReport {
  content: string;
  mime: string;
  extension: string;
}

/**
 * The JSON report of a run recorded by the Runner, in the format of `apilix run --reporter json`
 * (so it can be re-run with `--rerun-failed` and compared with `apilix compare`).
 * Fields the Runner does not record (start time, duration, file paths) are left out rather than invented.
 */
export function buildRunReport(run: SavedRunnerRun, appVersion: string): Record<string, unknown> {
  const c = run.config;
  const iterations = run.iterations as unknown[];
  const summary = summarizeRun(iterations);
  const budgets = (c.budgetMaxMs ?? 0) > 0 || (c.budgetP95Ms ?? 0) > 0
    ? evaluateBudgets(iterations, {
        ...((c.budgetMaxMs ?? 0) > 0 ? { maxMs: c.budgetMaxMs } : {}),
        ...((c.budgetP95Ms ?? 0) > 0 ? { p95Ms: c.budgetP95Ms } : {}),
      })
    : undefined;
  const finishedAt = new Date(run.timestamp).toISOString();
  const report = buildJsonReport({
    version: appVersion,
    runId: run.id,
    startedAt: finishedAt,
    finishedAt,
    collectionName: run.collectionName,
    environmentName: c.environmentName ?? null,
    summary,
    iterations,
    errors: run.errors ?? [],
    stopped: run.stopped === true,
    budgets,
    config: {
      ...(c.rerunOf ? { rerunOf: c.rerunOf.id } : {}),
      maxRetries: c.maxRetries,
      retryDelay: c.retryDelay,
      retryBackoff: c.retryBackoff,
      retryOn: c.retryOn,
      iterations: c.iterations,
      delay: c.delay,
      executeChildRequests: c.executeChildRequests,
      conditionalExecution: c.conditionalExecution,
    },
  }) as Record<string, unknown>;
  // The Runner does not time the run: do not claim a duration.
  delete report.durationMs;
  delete report.startedAt;
  return report;
}

/** Render a run as a file. Credentials are masked in the JSON and HTML reports unless `includeCredentials`. */
export function exportRunReport(run: SavedRunnerRun, format: ReportFormat, opts: { appVersion: string; includeCredentials?: boolean; flaky?: FlakyAnalysis }): ExportedReport {
  const include = opts.includeCredentials === true;
  const report = buildRunReport(run, opts.appVersion);
  if (format === 'html') {
    return { content: buildHtmlReport(report, { includeCredentials: include, flaky: opts.flaky }), mime: 'text/html', extension: 'html' };
  }
  if (format === 'junit') {
    return {
      content: `${buildJUnitReport({ collectionName: run.collectionName, iterations: run.iterations, errors: run.errors ?? [] })}\n`,
      mime: 'application/xml',
      extension: 'junit.xml',
    };
  }
  return { content: `${JSON.stringify(redactReport(report, include), null, 2)}\n`, mime: 'application/json', extension: 'json' };
}

/**
 * File name for an exported run: collection and run name, safe on every file system.
 * A run name that starts with the collection name (the automatic "Shop – 21:33:42") is not repeated.
 */
export function reportFileName(run: SavedRunnerRun, extension: string): string {
  const safe = (s: string) => s.replace(/[^a-z0-9_\-. ]/gi, '_').trim().slice(0, 60) || 'run';
  const collection = (run.collectionName ?? '').trim();
  let label = (run.name ?? '').trim();
  const SEPARATORS = ' -\u2013\u2014:|';
  if (collection && label.toLowerCase().startsWith(collection.toLowerCase())
    && (label.length === collection.length || SEPARATORS.includes(label[collection.length]))) {
    // what follows the collection name, without the separator the app puts between them
    let i = collection.length;
    while (i < label.length && SEPARATORS.includes(label[i])) i++;
    label = label.slice(i);
  }
  return label ? `${safe(collection)} - ${safe(label)}.${extension}` : `${safe(collection)}.${extension}`;
}
