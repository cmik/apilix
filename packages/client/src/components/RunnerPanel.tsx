import { RequiresAgent, useWebOnly } from './NeedsAgent';
import BlockedDomainsNotice from './BlockedDomainsNotice';
import UntrustedCertificateNotice from './UntrustedCertificateNotice';
import { useState, useRef, useEffect, useMemo } from 'react';
import { environmentName } from '../utils/activeEnvironment';
import PendingScriptsNotice from './PendingScriptsNotice';
import { pendingScripts } from '../utils/scriptQuarantine';
import { scriptSecretKeys } from '../utils/scriptSecrets';
import { allowedDomainsFor } from '../utils/domains';
import { useApp, generateId } from '../store';
import { saveSchemaRunMode } from '../utils/responseSchemas';
import type { SchemaRunMode } from '../types';
import { runCollectionStream, pauseRun, resumeRun, stopRun } from '../api';
import { planRerun, rerunUnavailableReason, describeRerun } from '../utils/rerunFailed';
import type { RerunPlan } from '../utils/rerunFailed';
import RunComparePanel from './RunComparePanel';
import RunBudgetPanel from './RunBudgetPanel';
import RunReportMenu from './RunReportMenu';
import RunFlakyPanel from './RunFlakyPanel';
import { analyzeCollection, historyModeOf, unstableById, type FlakyItem } from '../utils/runHistory';
import { exportRunReport, reportFileName, type ReportFormat } from '../utils/runReportExport';
import RunPresetBar from './RunPresetBar';
import { presetsOf, buildPreset, resolvePreset, withPresets } from '../utils/runPresets';
import type { PresetRunOptions } from '../utils/runPresets';
import { collectionTags, tagsByRequestId, requestIdsMatching, cycleTagInFilter, hasTagFilter, NO_TAG_FILTER } from '../utils/itemTags';
import type { TagFilter } from '../utils/itemTags';
import type { AppCollection, DataSource, RunnerIteration, RunnerIterationResult, CollectionItem, ConditionalFlowRecord, SavedRunnerRun, RunnerRunSummary, RunnerRunConfig } from '../types';
import { applyInheritedAuth, getAllRequestIds, exportWorkflowCollection, findItemInTree } from '../utils/treeHelpers';
import { useToast } from './Toast';
import { IconDatabase, IconFile } from './Icons';
import DataSourceDialog from './DataSourceDialog';
import { allDescendants, countDescendants, directChildren, inRunOrder, MAX_DEPTH as MAX_CHILD_DEPTH_SHOWN } from '../utils/childRequests';
import { describeDataSource } from '../utils/dataSourceLabel';
import type { ChildRequestLog, DataSourcePreview } from '../api';
import RunSummaryPanel from './RunSummaryPanel';
import LoadTestPanel from './LoadTestPanel';
import DataGenDialog from './DataGenDialog';
import RunResultExplain from './RunResultExplain';
import { runResultFailures } from '../utils/ai/runResultExplain';

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Extract all literal setNextRequest('name') targets from a request's scripts. */
function extractSetNextRequestTargets(item: CollectionItem): string[] {
  const targets: string[] = [];
  for (const ev of item.event ?? []) {
    const exec = ev.script?.exec;
    const code = Array.isArray(exec) ? exec.join('\n') : (exec ?? '');
    for (const m of code.matchAll(/setNextRequest\(\s*['"](.*?)['"]\s*\)/g)) {
      if (m[1]) targets.push(m[1]);
    }
  }
  return [...new Set(targets)];
}

/** Extract all literal setNextRequestById('id') targets from a request's scripts. */
function extractSetNextRequestByIdTargets(item: CollectionItem): string[] {
  const targets: string[] = [];
  for (const ev of item.event ?? []) {
    const exec = ev.script?.exec;
    const code = Array.isArray(exec) ? exec.join('\n') : (exec ?? '');
    for (const m of code.matchAll(/setNextRequestById\(\s*['"](.*?)['"]\s*\)/g)) {
      if (m[1]) targets.push(m[1]);
    }
  }
  return [...new Set(targets)];
}

export interface ChainEntry { item: CollectionItem; autoAdded: boolean; idTarget?: string; unresolvedTerminal?: { via: 'name' | 'id'; attemptedTarget: string }; }

/**
 * Two-level execution model:
 *   Primary  — each entry in `startIds` (user-selected execution order)
 *   Secondary — for each primary start, follow setNextRequest() chains until
 *               no target is found or a cycle within this chain is detected.
 *
 * No deduplication across chains: if T2 is selected and also reachable from T1,
 * it runs twice — once as part of T1's chain, once as its own chain.
 */
function resolveConditionalChain(
  startIds: string[],
  itemMap: Map<string, CollectionItem>,
  allByName: Map<string, CollectionItem>,
  allById: Map<string, CollectionItem>,
): ChainEntry[][] {
  return startIds
    .map(startId => {
      const chain: ChainEntry[] = [];
      const visitedInChain = new Set<string>();
      let currentId: string | null = startId;
      let autoAdded = false;
      while (currentId !== null) {
        if (visitedInChain.has(currentId)) break; // cycle within this chain
        const item = itemMap.get(currentId);
        if (!item) break;
        visitedInChain.add(currentId);
        const idTargets = extractSetNextRequestByIdTargets(item);
        if (idTargets.length > 0) {
          // ID-based jump takes precedence
          const nextItem = allById.get(idTargets[0]);
          chain.push({ item, autoAdded, idTarget: idTargets[0] });
          if (!nextItem) {
            // Statically unresolvable — append a terminal marker and stop
            chain.push({ item: { id: `__unresolved_${idTargets[0]}`, name: idTargets[0] } as CollectionItem, autoAdded: true, unresolvedTerminal: { via: 'id', attemptedTarget: idTargets[0] } });
            break;
          }
          currentId = nextItem.id ?? null;
        } else {
          const targets = extractSetNextRequestTargets(item);
          if (targets.length === 0) {
            chain.push({ item, autoAdded });
            break;
          }
          const nextItem = allByName.get(targets[0]);
          chain.push({ item, autoAdded });
          if (!nextItem) {
            // Statically unresolvable — append a terminal marker and stop
            chain.push({ item: { id: `__unresolved_${targets[0]}`, name: targets[0] } as CollectionItem, autoAdded: true, unresolvedTerminal: { via: 'name', attemptedTarget: targets[0] } });
            break;
          }
          currentId = nextItem.id ?? null;
        }
        autoAdded = true;
      }
      return chain;
    })
    .filter(chain => chain.length > 0);
}

/** Flatten all request items into an id → item map */
function flattenRequestItems(items: CollectionItem[]): Map<string, CollectionItem> {
  const map = new Map<string, CollectionItem>();
  for (const item of items) {
    if (item.item) {
      for (const [k, v] of flattenRequestItems(item.item)) map.set(k, v);
    } else if (item.request && item.id) {
      map.set(item.id, item);
    }
  }
  return map;
}

// ─── Request Selection Tree ───────────────────────────────────────────────────

const METHOD_COLORS: Record<string, string> = {
  GET: 'text-green-400',
  POST: 'text-blue-400',
  PUT: 'text-yellow-400',
  PATCH: 'text-orange-400',
  DELETE: 'text-red-400',
  HEAD: 'text-purple-400',
  OPTIONS: 'text-slate-400',
  MONGO: 'text-emerald-400',
};

interface SelectionNodeProps {
  item: CollectionItem;
  depth: number;
  selectedIds: Set<string>;
  onToggleRequest: (id: string) => void;
  onToggleFolder: (ids: string[], checked: boolean) => void;
  /** Effective tags (own + folders) of each request. */
  tagsById?: Map<string, string[]>;
}

function SelectionNode({ item, depth, selectedIds, onToggleRequest, onToggleFolder, tagsById }: SelectionNodeProps) {
  const [open, setOpen] = useState(true);
  const isFolder = Array.isArray(item.item);
  const indentPx = depth * 16 + 4;

  if (isFolder) {
    const childIds = getAllRequestIds(item.item || []);
    const selectedCount = childIds.filter(id => selectedIds.has(id)).length;
    const allSelected = childIds.length > 0 && selectedCount === childIds.length;
    const someSelected = selectedCount > 0 && !allSelected;
    return (
      <div>
        <div
          className="flex items-center gap-2 py-1 hover:bg-slate-600/30 rounded cursor-pointer"
          style={{ paddingLeft: indentPx }}
        >
          <input
            type="checkbox"
            checked={allSelected}
            ref={el => { if (el) el.indeterminate = someSelected; }}
            onChange={e => onToggleFolder(childIds, e.target.checked)}
            onClick={e => e.stopPropagation()}
            className="accent-orange-500 shrink-0 cursor-pointer"
          />
          <button
            onClick={() => setOpen(o => !o)}
            className="flex items-center gap-1.5 flex-1 min-w-0 text-sm text-slate-300"
          >
            <span className="text-xs text-slate-500 shrink-0">{open ? '▾' : '▸'}</span>
            <span className="shrink-0">📁</span>
            <span className="truncate">{item.name}</span>
            {childIds.length > 0 && (
              <span className="text-xs text-slate-500 ml-1 shrink-0">({selectedCount}/{childIds.length})</span>
            )}
          </button>
        </div>
        {open && (item.item || []).map((child, i) => (
          <SelectionNode
            key={child.id || i}
            item={child}
            depth={depth + 1}
            selectedIds={selectedIds}
            onToggleRequest={onToggleRequest}
            onToggleFolder={onToggleFolder}
            tagsById={tagsById}
          />
        ))}
      </div>
    );
  }
  const tags = (item.id && tagsById?.get(item.id)) || [];

  const method = item.request?.method ?? 'GET';
  const methodColor = METHOD_COLORS[method] ?? 'text-slate-400';
  const usesChildRequests = (item.event ?? []).some(ev => {
    const exec = ev.script?.exec;
    const code = Array.isArray(exec) ? exec.join('\n') : (exec ?? '');
    return code.includes('apx.executeRequest(');
  });
  const usesSetNextRequest = (item.event ?? []).some(ev => {
    const exec = ev.script?.exec;
    const code = Array.isArray(exec) ? exec.join('\n') : (exec ?? '');
    return code.includes('setNextRequest(') || code.includes('setNextRequestById(');
  });
  return (
    <div
      className="flex items-center gap-2 py-1 hover:bg-slate-600/30 rounded cursor-pointer"
      style={{ paddingLeft: indentPx }}
      onClick={() => item.id && onToggleRequest(item.id)}
    >
      <input
        type="checkbox"
        checked={!!item.id && selectedIds.has(item.id)}
        onChange={() => item.id && onToggleRequest(item.id)}
        onClick={e => e.stopPropagation()}
        className="accent-orange-500 shrink-0 cursor-pointer"
      />
      <span className={`text-xs font-bold w-20 shrink-0 truncate ${methodColor}`}>{method}</span>
      <span className="text-sm text-slate-300 truncate">{item.name}</span>
      <span className="ml-auto flex items-center gap-1 shrink-0">
        {tags.slice(0, 3).map(tag => (
          <span key={tag} className="text-[10px] px-1.5 py-0.5 rounded bg-slate-600/50 text-slate-300">{tag}</span>
        ))}
        {tags.length > 3 && (
          <span title={tags.slice(3).join(', ')} className="text-[10px] text-slate-500">+{tags.length - 3}</span>
        )}
        {usesChildRequests && (
          <span title="This request executes child requests via apx.executeRequest()" className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-violet-800/60 text-violet-300 border border-violet-600/50">child</span>
        )}
        {usesSetNextRequest && (
          <span title="This request controls flow via setNextRequest() or setNextRequestById()" className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-amber-800/60 text-amber-300 border border-amber-600/50">next</span>
        )}
      </span>
    </div>
  );
}

// ─── Status helper ────────────────────────────────────────────────────────────

function statusColor(status: number): string {
  // MongoDB status codes
  if (status === 2200) return 'text-green-400';   // MongoDB success
  if (status === 2400) return 'text-yellow-400'; // MongoDB partial/truncated
  if (status === 0) return 'text-red-400';       // Error (could be MongoDB or other)
  // HTTP status codes
  if (status >= 500) return 'text-red-400';
  if (status >= 400) return 'text-yellow-400';
  if (status >= 300) return 'text-blue-400';
  if (status >= 200) return 'text-green-400';
  return 'text-slate-400';
}

type ChildEntry = { tag: 'pre' | 'test'; name: string; method: string; result: ChildRequestLog['result'] };

function ChildRow({ child, isLast, depth = 0 }: { child: ChildEntry; isLast: boolean; depth?: number }) {
  const [expanded, setExpanded] = useState(false);
  // what this child request launched in turn (a request that calls itself shows one level more each time)
  const nested = depth < MAX_CHILD_DEPTH_SHOWN ? directChildren(child.result).map(n => ({ tag: n.tag, name: n.child.name, method: n.child.method, result: n.child.result })) : [];
  const tests = child.result.testResults ?? [];
  const passed = tests.filter(t => t.passed).length;
  const hasFailed = tests.some(t => !t.passed);

  return (
    <div className="relative">
      {/* Tree connector: vertical line at left, horizontal branch going right to content */}
      <div className="absolute left-0 top-0 bottom-0 w-8">
        <div className={`absolute left-1 top-0 w-px bg-slate-600/50 ${isLast ? 'h-1/2' : 'h-full'}`} />
        <div className="absolute top-1/2 left-1 right-0 h-px bg-slate-600/50" style={{ transform: 'translateY(-50%)' }} />
      </div>
      <div
        className={`ml-8 flex items-center gap-3 px-3 py-1.5 text-xs cursor-pointer hover:bg-slate-700/20 transition-colors ${
          child.result.error ? 'bg-red-900/5' : ''
        }`}
        onClick={() => tests.length > 0 && setExpanded(e => !e)}
      >
        <span className={`font-bold w-14 shrink-0 ${statusColor(child.result.status)}`}>
          {child.result.error ? 'ERR' : child.result.status}
        </span>
        <span className="font-medium text-slate-500 w-14 shrink-0">{child.method}</span>
        <span className="flex-1 text-slate-400 truncate">{child.name}</span>
        <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium shrink-0 ${
          child.tag === 'pre' ? 'bg-blue-900/50 text-blue-400' : 'bg-purple-900/50 text-purple-400'
        }`}>{child.tag}</span>
        <span className="text-slate-600 text-xs w-16 text-right shrink-0">{child.result.responseTime} ms</span>
        {tests.length > 0 && (
          <span className={`text-xs px-1.5 py-0.5 rounded font-medium shrink-0 ${
            hasFailed ? 'bg-red-800/60 text-red-300' : 'bg-green-800/60 text-green-300'
          }`}>
            {passed}/{tests.length}
          </span>
        )}
        {tests.length > 0 && (
          <span className="text-slate-600 text-xs ml-1">{expanded ? '▴' : '▾'}</span>
        )}
      </div>
      {expanded && (
        <div className="ml-8 px-3 pb-2 flex flex-col gap-1 bg-slate-800/20">
          {tests.map((t, i) => (
            <div key={i} className="flex items-start gap-2 text-xs py-0.5">
              <span className={t.passed ? 'text-green-400' : 'text-red-400'}>{t.passed ? '✓' : '✗'}</span>
              <span className={t.passed ? 'text-slate-300' : 'text-red-300'}>{t.name}</span>
              {!t.passed && t.error && <span className="text-red-500 font-mono ml-2">{t.error}</span>}
            </div>
          ))}
        </div>
      )}
      {nested.length > 0 && (
        <div className="ml-6">
          {nested.map((n, i) => <ChildRow key={i} child={n} isLast={i === nested.length - 1} depth={depth + 1} />)}
        </div>
      )}
    </div>
  );
}

function ResultRow({ result, collection, unstable }: { result: RunnerIterationResult; collection?: AppCollection; unstable?: FlakyItem }) {
  const { state } = useApp();
  const [expanded, setExpanded] = useState(false);
  const explainable = !!state.ai?.settings?.enabled && runResultFailures(result).length > 0;
  const passed = result.testResults.filter(t => t.passed === true).length;
  const total = result.testResults.filter(t => !t.skipped).length;
  const hasFailed = result.testResults.some(t => t.passed === false);

  const children: ChildEntry[] = directChildren(result).map(n => ({ tag: n.tag, name: n.child.name, method: n.child.method, result: n.child.result }));
  const childTotal = countDescendants(result);
  const hasChildren = children.length > 0;
  const hasMongoBody = result.protocol === 'mongodb' && result.body;
  const canExpand = total > 0 || hasChildren || hasMongoBody || explainable;

  return (
    <div className="border-b border-slate-700">
      <div
        className={`flex items-center gap-3 px-4 py-2 text-sm cursor-pointer hover:bg-slate-700/30 transition-colors ${
          result.error ? 'bg-red-900/10' : ''
        }`}
        onClick={() => canExpand && setExpanded(e => !e)}
      >
        <span className={`font-bold w-16 shrink-0 ${statusColor(result.status)}`}>
          {result.error ? 'ERR' : result.status}
        </span>
        <span
          className="font-medium text-slate-400 w-32 shrink-0 truncate"
          title={result.method}
        >
          {result.method}
        </span>
        <span className="flex-1 text-slate-300 truncate font-medium">{result.name}</span>
        {hasChildren && (
          <span className="text-xs text-slate-500 shrink-0">{childTotal} child{childTotal !== 1 ? 'ren' : ''}</span>
        )}
        <span className="text-slate-500 text-xs w-20 text-right shrink-0">{result.responseTime} ms</span>
        {unstable && (
          <span
            className={`text-xs px-1.5 py-0.5 rounded font-medium shrink-0 ${unstable.status === 'flaky' ? 'bg-amber-800/60 text-amber-300' : 'bg-red-800/60 text-red-300'}`}
            title={`Failed ${unstable.failures} of the last ${unstable.observations} times it ran`}
          >
            {unstable.status}
          </span>
        )}
        {(result.retryAttempts ?? 0) > 0 && (
          <span className="text-xs px-1.5 py-0.5 rounded font-medium shrink-0 bg-amber-800/60 text-amber-300">
            retried ×{result.retryAttempts}
          </span>
        )}
        {total > 0 && (
          <span className={`text-xs px-1.5 py-0.5 rounded font-medium shrink-0 ${
            hasFailed ? 'bg-red-800/60 text-red-300' : 'bg-green-800/60 text-green-300'
          }`}>
            {passed}/{total}
          </span>
        )}
        {canExpand && (
          <span className="text-slate-600 text-xs ml-1">{expanded ? '▴' : '▾'}</span>
        )}
      </div>
      {expanded && (
        <>
          {/* Test results for the parent */}
          {total > 0 && (
            <div className="px-4 pb-2 flex flex-col gap-1 bg-slate-800/30">
              {result.testResults.map((t, i) => (
                <div key={i} className="flex items-start gap-2 text-xs py-0.5">
                  <span className={t.skipped ? 'text-slate-500' : t.schemaSeverity === 'warn' && t.error ? 'text-amber-400' : t.passed ? 'text-green-400' : 'text-red-400'}>
                    {t.skipped ? '~' : t.schemaSeverity === 'warn' && t.error ? '!' : t.passed ? '✓' : '✗'}
                  </span>
                  <span className={t.skipped ? 'text-slate-500 italic' : t.schemaSeverity === 'warn' && t.error ? 'text-amber-300' : t.passed ? 'text-slate-300' : 'text-red-300'}>{t.name}</span>
                  {t.synthetic && <span className="text-[10px] px-1 rounded bg-slate-700 text-slate-400 border border-slate-600">schema</span>}
                  {t.schemaSeverity === 'warn' && t.error && (
                    <span className="text-amber-500 font-mono ml-2">{t.error}</span>
                  )}
                  {t.passed === false && t.error && (
                    <span className="text-red-500 font-mono ml-2">{t.error}</span>
                  )}
                </div>
              ))}
            </div>
          )}
          {explainable && <RunResultExplain result={result} collection={collection} />}
          {/* MongoDB response body viewer */}
          {result.protocol === 'mongodb' && result.body && (
            <div className="px-4 pb-2 bg-slate-900/40">
              <div className="text-xs text-slate-400 font-medium mb-1.5">Response</div>
              <pre className="bg-slate-900 border border-slate-700 rounded p-2 text-xs font-mono text-slate-300 overflow-x-auto max-h-64 overflow-y-auto whitespace-pre-wrap break-words">
                {typeof result.body === 'string' ? result.body : JSON.stringify(result.body, null, 2)}
              </pre>
            </div>
          )}
          {/* Child requests with tree connector */}
          {hasChildren && (
            <div className="relative pl-4 pb-1 bg-slate-900/20">
              {children.map((child, i) => (
                <ChildRow key={i} child={child} isLast={i === children.length - 1} />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function IterationBlock({ iter, collection, unstableIds }: { iter: RunnerIteration; collection?: AppCollection; unstableIds?: Map<string, FlakyItem> }) {
  const [open, setOpen] = useState(true);
  const allChildren = iter.results.flatMap(r => allDescendants(r));
  // a depth-limit failure is copied up to every request above the one that hit it: it counts once
  const countTestResults = (testResults: { passed: boolean | null; skipped?: boolean; propagated?: boolean }[]) => {
    const own = testResults.filter(t => !t.propagated);
    return { passed: own.filter(t => t.passed === true).length, total: own.filter(t => !t.skipped).length };
  };
  const parentCounts = iter.results.reduce(
    (acc, r) => {
      const counts = countTestResults(r.testResults);
      return {
        passed: acc.passed + counts.passed,
        total: acc.total + counts.total,
      };
    },
    { passed: 0, total: 0 },
  );
  const childCounts = allChildren.reduce(
    (acc, c) => {
      const counts = countTestResults(c.result.testResults ?? []);
      return {
        passed: acc.passed + counts.passed,
        total: acc.total + counts.total,
      };
    },
    { passed: 0, total: 0 },
  );
  const passed = parentCounts.passed + childCounts.passed;
  const total = parentCounts.total + childCounts.total;
  const errors = iter.results.filter(r => r.error).length
    + allChildren.filter(c => c.result.error).length;
  const totalRequestCount = iter.results.length + allChildren.length;
  const unresolvedJumps = (iter.conditionalFlowRecords ?? []).filter(r => r.reason === 'target-not-found').length;

  return (
    <div className="shrink-0 mb-2 border border-slate-700 rounded">
      <button
        className="flex items-center gap-3 px-4 py-2 w-full text-left bg-slate-800 hover:bg-slate-750 transition-colors rounded-t"
        onClick={() => setOpen(o => !o)}
      >
        <span className="text-slate-200 font-medium text-sm">Iteration #{iter.iteration}</span>
        {Object.keys(iter.dataRow).length > 0 && (
          <span className="text-xs text-slate-500">
            {Object.entries(iter.dataRow).map(([k, v]) => `${k}=${v}`).join(' | ')}
          </span>
        )}
        <span className={`ml-auto text-xs font-medium px-2 py-0.5 rounded ${
          errors > 0 ? 'text-red-300 bg-red-800/60' :
          total > 0 ? (passed === total ? 'text-green-300 bg-green-800/60' : 'text-yellow-300 bg-yellow-800/60') :
          'text-slate-400'
        }`}>
          {errors > 0 ? `${errors} error(s)` : total > 0 ? `${passed}/${total} tests` : `${totalRequestCount} request${totalRequestCount !== 1 ? 's' : ''}`}
        </span>
        {unresolvedJumps > 0 && (
          <span title={`${unresolvedJumps} unresolved jump target${unresolvedJumps !== 1 ? 's' : ''} — check script for typos or missing requests`} className="text-xs font-medium px-2 py-0.5 rounded text-yellow-300 bg-yellow-800/60 border border-yellow-600/40">
            ⚠ {unresolvedJumps} unresolved
          </span>
        )}
        <span className="text-slate-600 text-xs ml-2">{open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <div className="bg-slate-900/30">
          {iter.results.map((r, i) => {
            const jump = (iter.jumps ?? []).find(j => j.afterName === r.name);
            const flowRecord = (iter.conditionalFlowRecords ?? []).find(rec => rec.afterName === r.name);
            return (
              <div key={i}>
                <ResultRow result={r} collection={collection} unstable={r.requestId ? unstableIds?.get(r.requestId) : undefined} />
                {jump && (
                  <div className="flex items-center gap-2 px-4 py-1 bg-violet-900/20 border-y border-violet-700/30 text-xs text-violet-400 select-none">
                    <span>↪</span>
                    <span className="font-mono">{jump.via === 'id' ? 'setNextRequestById' : 'setNextRequest'}</span>
                    <span className="text-violet-600">→</span>
                    <span className="font-medium text-violet-300">{jump.to}</span>
                    {jump.via === 'id' && jump.targetId && (
                      <span className="text-[10px] text-violet-300/70 font-mono ml-1">{jump.targetId}</span>
                    )}
                  </div>
                )}
                {flowRecord && flowRecord.reason === 'stopped-by-script' && (
                  <div className="flex items-center gap-2 px-4 py-1 bg-slate-800/60 border-y border-slate-600/30 text-xs text-slate-400 select-none">
                    <span>⏹</span>
                    <span className="font-mono">{flowRecord.via === 'id' ? 'setNextRequestById' : 'setNextRequest'}<span className="text-slate-500">(null)</span></span>
                    <span className="text-slate-500">— stopped by script</span>
                  </div>
                )}
                {flowRecord && flowRecord.reason === 'target-not-found' && (
                  <div className="flex items-center gap-2 px-4 py-1 bg-yellow-900/20 border-y border-yellow-700/30 text-xs text-yellow-400 select-none">
                    <span>⚠</span>
                    <span className="font-mono">{flowRecord.via === 'id' ? 'setNextRequestById' : 'setNextRequest'}</span>
                    <span className="text-yellow-600">→</span>
                    <span className="font-medium text-yellow-300 font-mono">{flowRecord.attemptedTarget}</span>
                    <span className="text-yellow-600 ml-1">not found — chain stopped</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ─── Performance Metrics ─────────────────────────────────────────────────────

interface PerfDataPoint {
  name: string;
  method: string;
  time: number;
  isChild?: boolean;
}

interface PerfMetrics {
  min: number;
  max: number;
  avg: number;
  p50: number;
  p95: number;
  p99: number;
  totalRequests: number;
  dataPoints: PerfDataPoint[];
}

function computePerformanceMetrics(results: RunnerIteration[]): PerfMetrics | null {
  const dataPoints: PerfDataPoint[] = [];
  for (const iter of results) {
    for (const r of iter.results) {
      if (!r.error) {
        dataPoints.push({ name: r.name, method: r.method, time: r.responseTime });
      }
      for (const c of allDescendants(r)) {
        if (!c.result.error) {
          dataPoints.push({ name: c.name, method: c.method, time: c.result.responseTime, isChild: true });
        }
      }
    }
  }
  if (dataPoints.length === 0) return null;

  const times = [...dataPoints.map(d => d.time)].sort((a, b) => a - b);
  const sum = times.reduce((a, b) => a + b, 0);
  const percentile = (p: number) => {
    const idx = Math.ceil((p / 100) * times.length) - 1;
    return times[Math.max(0, idx)];
  };

  return {
    min: times[0],
    max: times[times.length - 1],
    avg: Math.round(sum / times.length),
    p50: percentile(50),
    p95: percentile(95),
    p99: percentile(99),
    totalRequests: dataPoints.length,
    dataPoints,
  };
}

function barColor(time: number): string {
  if (time < 200) return '#4ade80';
  if (time < 800) return '#fb923c';
  return '#f87171';
}

function childBarColor(time: number): string {
  if (time < 200) return '#67e8f9';
  if (time < 800) return '#a78bfa';
  return '#f472b6';
}

function ResponseTimeChart({ dataPoints, max }: { dataPoints: PerfDataPoint[]; max: number }) {
  const chartHeight = 100;
  const barWidth = Math.max(6, Math.min(max, Math.floor(560 / Math.max(dataPoints.length, 1)) - 2));
  const gap = 2;
  const svgWidth = Math.max(dataPoints.length * (barWidth + gap), 400);

  return (
    <div>
      <div className="flex items-center gap-4 mb-2 text-xs text-slate-400">
        <span className="text-slate-500">Parent:</span>
        <span className="flex items-center gap-1"><span className="inline-block w-3 h-3 rounded-sm bg-[#4ade80]"></span>&lt;200ms</span>
        <span className="flex items-center gap-1"><span className="inline-block w-3 h-3 rounded-sm bg-[#fb923c]"></span>200–800ms</span>
        <span className="flex items-center gap-1"><span className="inline-block w-3 h-3 rounded-sm bg-[#f87171]"></span>&gt;800ms</span>
        <span className="border-l border-slate-600 pl-4 text-slate-500">Child:</span>
        <span className="flex items-center gap-1"><span className="inline-block w-3 h-3 rounded-sm bg-[#67e8f9]"></span>&lt;200ms</span>
        <span className="flex items-center gap-1"><span className="inline-block w-3 h-3 rounded-sm bg-[#a78bfa]"></span>200–800ms</span>
        <span className="flex items-center gap-1"><span className="inline-block w-3 h-3 rounded-sm bg-[#f472b6]"></span>&gt;800ms</span>
      </div>
      <div className="overflow-x-auto">
      <svg height={chartHeight + 4} width={svgWidth} className="block">
        <line x1={0} y1={chartHeight} x2={svgWidth} y2={chartHeight} stroke="#475569" strokeWidth={1} />
        {dataPoints.map((d, i) => {
          const barH = max > 0 ? Math.max(2, Math.round((d.time / max) * chartHeight)) : 2;
          const x = i * (barWidth + gap);
          const y = chartHeight - barH;
          return (
            <g key={i}>
              <rect x={x} y={y} width={barWidth} height={barH} fill={d.isChild ? childBarColor(d.time) : barColor(d.time)} rx={2} opacity={0.85}>
                <title>{d.name} ({d.method}){d.isChild ? ' [child]' : ''}: {d.time}ms</title>
              </rect>
            </g>
          );
        })}
      </svg>
      </div>
    </div>
  );
}

function PerformanceMetricsPanel({ results }: { results: RunnerIteration[] }) {
  const [open, setOpen] = useState(true);
  const metrics = computePerformanceMetrics(results);
  if (!metrics) return null;

  const statCards = [
    { label: 'Min', value: metrics.min, color: 'text-green-400' },
    { label: 'Avg', value: metrics.avg, color: 'text-slate-200' },
    { label: 'Max', value: metrics.max, color: 'text-red-400' },
    { label: 'P50', value: metrics.p50, color: 'text-blue-400' },
    { label: 'P95', value: metrics.p95, color: 'text-yellow-400' },
    { label: 'P99', value: metrics.p99, color: 'text-orange-400' },
  ];

  return (
    <div className="bg-slate-800 border border-slate-700 rounded-lg shrink-0">
      <button
        onClick={() => setOpen(o => !o)}
        className="flex items-center gap-2 w-full px-4 py-3 text-left hover:bg-slate-700/40 transition-colors rounded-lg"
      >
        <span className="text-sm font-semibold text-slate-200 flex-1">⚡ Performance Metrics</span>
        {!open && (
          <span className="text-xs text-slate-500 font-mono">
            avg {metrics.avg}ms · min {metrics.min}ms · max {metrics.max}ms
          </span>
        )}
        <span className="text-slate-500 text-xs ml-2">{open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <div className="px-4 pb-4 flex flex-col gap-3">
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
            {statCards.map(s => (
              <div key={s.label} className="bg-slate-700/50 rounded p-2.5 text-center">
                <div className={`text-lg font-bold font-mono ${s.color}`}>
                  {s.value}
                  <span className="text-xs font-normal text-slate-500 ml-0.5">ms</span>
                </div>
                <div className="text-xs text-slate-500 mt-0.5">{s.label}</div>
              </div>
            ))}
          </div>
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between flex-wrap gap-1">
              <span className="text-xs text-slate-500">
                Response times · {metrics.totalRequests} request{metrics.totalRequests !== 1 ? 's' : ''}
              </span>
              <div className="flex items-center gap-3 text-xs text-slate-400">
                <span className="flex items-center gap-1">
                  <span className="w-2 h-2 rounded-sm inline-block" style={{ background: '#4ade80' }} />
                  {'< 200ms'}
                </span>
                <span className="flex items-center gap-1">
                  <span className="w-2 h-2 rounded-sm inline-block" style={{ background: '#fb923c' }} />
                  200–800ms
                </span>
                <span className="flex items-center gap-1">
                  <span className="w-2 h-2 rounded-sm inline-block" style={{ background: '#f87171' }} />
                  {'> 800ms'}
                </span>
              </div>
            </div>
            <div className="bg-slate-900/40 rounded border border-slate-700 p-2">
              <ResponseTimeChart dataPoints={metrics.dataPoints} max={metrics.max} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── CSV preview helper ──────────────────────────────────────────────────────

function parseCSVLine(line: string): string[] {
  const result: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { field += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      result.push(field.trim()); field = '';
    } else {
      field += ch;
    }
  }
  result.push(field.trim());
  return result;
}

function buildRunSummary(iterations: RunnerIteration[]): RunnerRunSummary {
  let requests = 0, passed = 0, failed = 0, errors = 0, schemaWarnings = 0;
  for (const iter of iterations) {
    for (const r of iter.results) {
      requests++;
      if (r.error) errors++;
      for (const t of r.testResults) {
        if ((t as { propagated?: boolean }).propagated) continue;
        if (t.schemaSeverity === 'warn' && t.error) schemaWarnings++;
        if (t.passed === true) passed++;
        else if (t.passed === false) failed++;
      }
      for (const c of allDescendants(r)) {
        requests++;
        if (c.result.error) errors++;
        for (const t of c.result.testResults ?? []) {
          if ((t as { propagated?: boolean }).propagated) continue;
          if (t.passed === true) passed++;
          else if (t.passed === false) failed++;
        }
      }
    }
  }
  return schemaWarnings > 0 ? { requests, passed, failed, errors, schemaWarnings } : { requests, passed, failed, errors };
}

interface RunParams {
  collection: AppCollection;
  selectedRequestIds: Set<string>;
  executionOrder: string[];
  iterations: number;
  delay: number;
  executeChildRequests: boolean;
  conditionalExecution: boolean;
  maxRetries: number;
  retryDelay: number;
  retryBackoff: 'fixed' | 'exponential';
  retryOn: 'failures' | 'errors' | 'both';
  budgetMaxMs: number;
  budgetP95Ms: number;
  csvFile: File | null;
  /** Rows read from a database connection at every run (instead of a file). */
  dataSource?: DataSource | null;
  chains: ChainEntry[][] | null;
  /** Set to run again only the failed requests of an earlier run. */
  rerun?: { plan: RerunPlan; source: { id: string; name: string } };
}

export default function RunnerPanel() {
  const webOnly = useWebOnly();
  const { state, dispatch, getEnvironmentVars, getCollectionVars } = useApp();
  const toast = useToast();
  const [mode, setMode] = useState<'run' | 'load'>('run');
  const [loadRunning, setLoadRunning] = useState(false);
  const [selectedCollectionId, setSelectedCollectionId] = useState<string>('');
  const [selectedRequestIds, setSelectedRequestIds] = useState<Set<string>>(new Set());
  const [executionOrder, setExecutionOrder] = useState<string[]>([]);
  const [csvFile, setCsvFile] = useState<File | null>(null);
  const [csvHeaders, setCsvHeaders] = useState<string[]>([]);
  const [csvPreviewRows, setCsvPreviewRows] = useState<string[][]>([]);
  const [csvRowCount, setCsvRowCount] = useState(0);
  const [dataFileType, setDataFileType] = useState<'csv' | 'json' | 'database' | null>(null);
  const [dataGenOpen, setDataGenOpen] = useState(false);
  const [dataSource, setDataSource] = useState<DataSource | null>(null);
  const [dataSourceOpen, setDataSourceOpen] = useState(false);
  const [maxRetries, setMaxRetries] = useState(0);
  const [retryDelay, setRetryDelay] = useState(1000);
  const [retryBackoff, setRetryBackoff] = useState<'fixed' | 'exponential'>('fixed');
  const [retryOn, setRetryOn] = useState<'failures' | 'errors' | 'both'>('both');
  const [budgetMaxMs, setBudgetMaxMs] = useState(0);
  const [budgetP95Ms, setBudgetP95Ms] = useState(0);
  const [delay, setDelay] = useState(0);
  const [iterations, setIterations] = useState(1);
  const [executeChildRequests, setExecuteChildRequests] = useState(false);
  const [conditionalExecution, setConditionalExecution] = useState(true);
  const [results, setResults] = useState<RunnerIteration[] | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [runId, setRunId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [configOpen, setConfigOpen] = useState(true);
  const [useMockServer, setUseMockServer] = useState(false);
  const [saveRunModalOpen, setSaveRunModalOpen] = useState(false);
  const [saveRunName, setSaveRunName] = useState('');
  const [isViewingLoadedRun, setIsViewingLoadedRun] = useState(false);
  /** The run whose results are on screen (finished live run, or one loaded from the side panel). */
  const [shownRun, setShownRun] = useState<SavedRunnerRun | null>(null);
  /** Id of the run the results on screen are compared with (null = no comparison). */
  const [compareWithId, setCompareWithId] = useState<string | null>(null);
  /** Run preset last applied or saved in this collection (null = none). */
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  /** Tag filter the selection was built from, and that selection's order: the filter only counts while the selection is untouched. */
  const [tagFilter, setTagFilter] = useState<TagFilter>(NO_TAG_FILTER);
  const [tagFilterOrder, setTagFilterOrder] = useState<string[]>([]);
  const lastRunRef = useRef<SavedRunnerRun | null>(null);
  const loadedSavedRunIdRef = useRef<string | null>(null);
  const loadedRunDataRef = useRef<SavedRunnerRun | null>(null);
  const csvRef = useRef<HTMLInputElement>(null);
  const dragItemRef = useRef<number | null>(null);
  const dragOverRef = useRef<number | null>(null);

  const selectedCollection = state.collections.find(c => c._id === selectedCollectionId);
  const hasBaseRunToSave = !!lastRunRef.current;
  const presets = useMemo(() => presetsOf(selectedCollection), [selectedCollection]);
  const runnerTags = useMemo(() => (selectedCollection ? collectionTags(selectedCollection.item) : []), [selectedCollection]);
  const activeTagFilter = hasTagFilter(tagFilter) && tagFilterOrder.length === executionOrder.length && tagFilterOrder.every((id, i) => id === executionOrder[i])
    ? tagFilter
    : NO_TAG_FILTER;
  const requestTags = useMemo(() => (selectedCollection ? tagsByRequestId(selectedCollection.item) : new Map<string, string[]>()), [selectedCollection]);

  // When conditional execution is on, resolve one chain per selected request
  // (primary order) by following setNextRequest() targets (secondary chains).
  const conditionalChains = useMemo<ChainEntry[][] | null>(() => {
    if (!conditionalExecution || !selectedCollection) return null;
    const flat = flattenRequestItems(selectedCollection.item);
    const allByName = new Map<string, CollectionItem>();
    const allById = new Map<string, CollectionItem>();
    for (const [, item] of flat) {
      if (item.name) allByName.set(item.name, item);
      if (item.id) allById.set(item.id, item);
    }
    const startIds = executionOrder.filter(id => selectedRequestIds.has(id));
    if (startIds.length === 0) return null;
    const chains = resolveConditionalChain(startIds, flat, allByName, allById);
    // Only surface the panel when at least one chain has auto-added requests
    return chains.some(c => c.some(e => e.autoAdded)) ? chains : null;
  }, [conditionalExecution, selectedCollection, executionOrder, selectedRequestIds]);

  // Consume a preselection dispatched from CollectionTree ("Execute in Runner")
  // Use a ref to signal the auto-select-all effect to skip when preselection is applied.
  const skipAutoSelectRef = useRef(false);

  // Reset all local panel state when the active workspace changes
  useEffect(() => {
    skipAutoSelectRef.current = false;
    setSelectedCollectionId('');
    setSelectedRequestIds(new Set());
    setExecutionOrder([]);
    setCsvFile(null);
    setCsvHeaders([]);
    setCsvPreviewRows([]);
    setCsvRowCount(0);
    setDelay(0);
    setIterations(1);
    setExecuteChildRequests(false);
    setConditionalExecution(true);
    setBudgetMaxMs(0);
    setBudgetP95Ms(0);
    setActivePresetId(null);
    setTagFilter(NO_TAG_FILTER);
    setResults(null);
    setIsRunning(false);
    setIsPaused(false);
    setRunId(null);
    setError(null);
    setConfigOpen(true);
    setUseMockServer(false);
    setSaveRunModalOpen(false);
    setSaveRunName('');
    setIsViewingLoadedRun(false);
    setShownRun(null);
    setCompareWithId(null);
    lastRunRef.current = null;
    loadedSavedRunIdRef.current = null;
    loadedRunDataRef.current = null;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.activeWorkspaceId]);
  useEffect(() => {
    if (!state.runnerPreselection) return;
    const { collectionId, requestIds } = state.runnerPreselection;
    skipAutoSelectRef.current = true;
    setSelectedCollectionId(collectionId);
    setSelectedRequestIds(new Set(requestIds));
    setExecutionOrder(requestIds);
    setResults(null);
    dispatch({ type: 'SET_RUNNER_PRESELECTION', payload: null });
  }, [dispatch, state.runnerPreselection]);

  // Load a run from the RunnerSidePanel
  useEffect(() => {
    if (!state.runnerLoadedRun) return;
    const run = state.runnerLoadedRun;
    dispatch({ type: 'CLEAR_LOADED_RUNNER_RUN' });
    const { config } = run;
    skipAutoSelectRef.current = true;
    setSelectedCollectionId(config.collectionId);
    setSelectedRequestIds(new Set(config.selectedRequestIds ?? []));
    setExecutionOrder(config.executionOrder ?? []);
    setDelay(config.delay);
    setIterations(config.iterations);
    setExecuteChildRequests(config.executeChildRequests);
    setConditionalExecution(config.conditionalExecution);
    setBudgetMaxMs(config.budgetMaxMs ?? 0);
    setBudgetP95Ms(config.budgetP95Ms ?? 0);
    setResults(run.iterations);
    setShownRun(run);
    setCompareWithId(null);
    setIsViewingLoadedRun(true);
    loadedSavedRunIdRef.current = state.savedRuns.some(r => r.id === run.id) ? run.id : null;
    loadedRunDataRef.current = loadedSavedRunIdRef.current ? run : null;
    setConfigOpen(false);
    setError(null);
  }, [dispatch, state.runnerLoadedRun]);

  // "Re-run failed" from the side panel: show the run's configuration, then run its failed requests.
  useEffect(() => {
    const run = state.runnerRerunRequest;
    if (!run) return;
    dispatch({ type: 'CLEAR_RERUN_REQUEST' });
    const collection = state.collections.find(c => c._id === run.config.collectionId);
    if (!collection) {
      setError('The collection of this run no longer exists.');
      return;
    }
    skipAutoSelectRef.current = true;
    setSelectedCollectionId(collection._id);
    setSelectedRequestIds(new Set(run.config.selectedRequestIds ?? []));
    setExecutionOrder(run.config.executionOrder ?? []);
    setConfigOpen(false);
    void handleRerunFailed(run, collection);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dispatch, state.runnerRerunRequest]);

  // Auto-select all requests when collection changes
  useEffect(() => {
    setActivePresetId(null);
    setTagFilter(NO_TAG_FILTER);
    if (skipAutoSelectRef.current) {
      skipAutoSelectRef.current = false;
      return;
    }
    if (selectedCollection) {
      const allIds = getAllRequestIds(selectedCollection.item);
      setSelectedRequestIds(new Set(allIds));
      setExecutionOrder(allIds);
    } else {
      setSelectedRequestIds(new Set());
      setExecutionOrder([]);
    }
  }, [selectedCollectionId]); // eslint-disable-line react-hooks/exhaustive-deps

  function toggleRequest(id: string) {
    setSelectedRequestIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setExecutionOrder(prev =>
      prev.includes(id) ? prev.filter(oid => oid !== id) : [...prev, id]
    );
  }

  function toggleFolder(ids: string[], checked: boolean) {
    setSelectedRequestIds(prev => {
      const next = new Set(prev);
      ids.forEach(id => checked ? next.add(id) : next.delete(id));
      return next;
    });
    if (checked) {
      setExecutionOrder(prev => {
        const existing = new Set(prev);
        return [...prev, ...ids.filter(id => !existing.has(id))];
      });
    } else {
      const removeSet = new Set(ids);
      setExecutionOrder(prev => prev.filter(oid => !removeSet.has(oid)));
    }
  }

  function selectAll() {
    if (selectedCollection) {
      const allIds = getAllRequestIds(selectedCollection.item);
      setSelectedRequestIds(new Set(allIds));
      setExecutionOrder(allIds);
    }
  }

  /**
   * Click a tag to include it (requests with any included tag), click again to exclude it, again to clear it.
   * The selection is rebuilt from the filter, in tree order; with no filter left, every request is selected.
   */
  function cycleTag(tag: string) {
    if (!selectedCollection) return;
    const next = cycleTagInFilter(activeTagFilter, tag);
    if (!hasTagFilter(next)) { setTagFilter(NO_TAG_FILTER); selectAll(); return; }
    const ids = requestIdsMatching(selectedCollection.item, next);
    setSelectedRequestIds(new Set(ids));
    setExecutionOrder(ids);
    setTagFilter(next);
    setTagFilterOrder(ids);
  }

  function deselectAll() {
    setSelectedRequestIds(new Set());
    setExecutionOrder([]);
  }

  function currentPresetOptions(): PresetRunOptions {
    return { iterations, delay, executeChildRequests, conditionalExecution, maxRetries, retryDelay, retryBackoff, retryOn, budgetMaxMs, budgetP95Ms };
  }

  function savePresets(collection: AppCollection, next: typeof presets) {
    dispatch({ type: 'UPDATE_COLLECTION', payload: withPresets(collection, next) });
  }

  function applyPreset(id: string) {
    const preset = presets.find(p => p.id === id);
    if (!preset || !selectedCollection) return;
    const { order, missing, options, tagFilter: presetFilter } = resolvePreset(preset, selectedCollection);
    setSelectedRequestIds(new Set(order));
    setExecutionOrder(order);
    setTagFilter(presetFilter);
    setTagFilterOrder(order);
    setIterations(options.iterations);
    setDelay(options.delay);
    setExecuteChildRequests(options.executeChildRequests);
    setConditionalExecution(options.conditionalExecution);
    setMaxRetries(options.maxRetries);
    setRetryDelay(options.retryDelay);
    setRetryBackoff(options.retryBackoff);
    setRetryOn(options.retryOn);
    setBudgetMaxMs(options.budgetMaxMs);
    setBudgetP95Ms(options.budgetP95Ms);
    setActivePresetId(id);
    if (order.length === 0) {
      toast.warning(hasTagFilter(presetFilter)
        ? `No request has the tags of the preset "${preset.name}" yet.`
        : `None of the requests of the preset "${preset.name}" exist any more.`, 6000);
    } else if (missing > 0) toast.warning(`${missing} request${missing !== 1 ? 's' : ''} of the preset "${preset.name}" no longer exist${missing !== 1 ? '' : 's'} and ${missing !== 1 ? 'were' : 'was'} left out.`, 6000);
  }

  function saveNewPreset(name: string) {
    if (!selectedCollection) return;
    // A tag filter may match nothing today and still be worth saving: it applies to requests tagged later.
    if (executionOrder.length === 0 && !hasTagFilter(activeTagFilter)) { toast.warning('Select at least one request before saving a preset.', 5000); return; }
    const preset = buildPreset(generateId(), name, selectedCollection, executionOrder, currentPresetOptions(), undefined, activeTagFilter);
    if (!preset) return;
    savePresets(selectedCollection, [...presets, preset]);
    setActivePresetId(preset.id);
    toast.success(`Preset "${preset.name}" saved in the collection`);
  }

  function updatePreset(id: string) {
    const existing = presets.find(p => p.id === id);
    if (!existing || !selectedCollection) return;
    // A tag filter may match nothing today and still be worth saving: it applies to requests tagged later.
    if (executionOrder.length === 0 && !hasTagFilter(activeTagFilter)) { toast.warning('Select at least one request before saving a preset.', 5000); return; }
    const preset = buildPreset(id, existing.name, selectedCollection, executionOrder, currentPresetOptions(), existing, activeTagFilter);
    if (!preset) return;
    savePresets(selectedCollection, presets.map(p => p.id === id ? preset : p));
    toast.success(`Preset "${preset.name}" updated`);
  }

  function renamePreset(id: string, name: string) {
    if (!selectedCollection) return;
    savePresets(selectedCollection, presets.map(p => p.id === id ? { ...p, name } : p));
  }

  function deletePreset(id: string) {
    if (!selectedCollection) return;
    savePresets(selectedCollection, presets.filter(p => p.id !== id));
    if (activePresetId === id) setActivePresetId(null);
  }

  function handleDragEnd() {
    const from = dragItemRef.current;
    const to = dragOverRef.current;
    dragItemRef.current = null;
    dragOverRef.current = null;
    if (from === null || to === null || from === to) return;
    setExecutionOrder(prev => {
      const next = [...prev];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
  }

  async function handleCsvChange(file: File | null) {
    if (file) setDataSource(null); // a file and a data source are alternatives
    setCsvFile(file);
    setCsvHeaders([]);
    setCsvPreviewRows([]);
    setCsvRowCount(0);
    setDataFileType(null);
    if (!file) return;
    try {
      const text = await file.text();
      if (file.name.toLowerCase().endsWith('.json')) {
        setDataFileType('json');
        const rows = JSON.parse(text) as Record<string, string>[];
        if (Array.isArray(rows) && rows.length > 0) {
          const headers = Object.keys(rows[0]);
          setCsvHeaders(headers);
          setCsvRowCount(rows.length);
          setCsvPreviewRows(rows.slice(0, 5).map(row => headers.map(h => String(row[h] ?? ''))));
        }
      } else {
        setDataFileType('csv');
        const lines = text.split(/\r?\n/).filter(l => l.trim().length > 0);
        if (lines.length >= 1) {
          const headers = parseCSVLine(lines[0]);
          setCsvHeaders(headers);
          const dataLines = lines.slice(1);
          setCsvRowCount(dataLines.length);
          setCsvPreviewRows(dataLines.slice(0, 5).map(parseCSVLine));
        }
      }
    } catch {
      // preview errors are non-fatal; server parses authoritatively
    }
  }

  function countRequests(items: CollectionItem[]): number {
    return getAllRequestIds(items).length;
  }

  function handleRun() {
    if (!selectedCollection) return Promise.resolve();
    return startRun({
      collection: selectedCollection,
      selectedRequestIds,
      executionOrder,
      iterations,
      delay,
      executeChildRequests,
      conditionalExecution,
      maxRetries,
      retryDelay,
      retryBackoff,
      retryOn,
      budgetMaxMs,
      budgetP95Ms,
      csvFile,
      dataSource,
      chains: conditionalChains,
    });
  }

  /** Read the rows from a database connection at every run: shows what the source gives now, like a file's preview. */
  function useLiveDataSource(source: DataSource, preview: DataSourcePreview) {
    setCsvFile(null);
    if (csvRef.current) csvRef.current.value = '';
    setDataSource(source);
    setDataFileType('database');
    setCsvHeaders(preview.columns);
    setCsvPreviewRows(preview.rows.slice(0, 5).map(r => preview.columns.map(c => r[c] ?? '')));
    setCsvRowCount(preview.total);
    setDataSourceOpen(false);
  }

  function clearDataSource() {
    setDataSource(null);
    setDataFileType(null);
    setCsvHeaders([]);
    setCsvPreviewRows([]);
    setCsvRowCount(0);
  }

  /** Run again only the failed requests of `source`, with their original data row and iteration number. */
  function handleRerunFailed(source: SavedRunnerRun, collection: AppCollection) {
    const plan = planRerun(source.iterations, collection.item, source.config.executionOrder ?? executionOrder);
    if (plan.only.length === 0) return Promise.resolve();
    const c = source.config;
    if (c.environmentId !== undefined && (c.environmentId ?? null) !== (state.activeEnvironmentId ?? null)) {
      const now = environmentName(state.environments, state.activeEnvironmentId) ?? 'No environment';
      toast.warning(`The original run used the environment "${c.environmentName ?? 'none'}", the active one is "${now}".`, 8000);
    }
    return startRun({
      collection,
      selectedRequestIds: new Set(plan.requestIds),
      executionOrder: plan.requestIds,
      iterations: c.iterations,
      delay: c.delay,
      executeChildRequests: c.executeChildRequests,
      conditionalExecution: false,
      maxRetries: c.maxRetries ?? 0,
      retryDelay: c.retryDelay ?? 1000,
      retryBackoff: c.retryBackoff ?? 'fixed',
      retryOn: c.retryOn ?? 'both',
      budgetMaxMs: c.budgetMaxMs ?? 0,
      budgetP95Ms: c.budgetP95Ms ?? 0,
      csvFile: null,
      dataSource: null,
      chains: null,
      rerun: { plan, source: { id: source.id, name: source.name } },
    });
  }

  async function startRun(p: RunParams) {
    const selectedCollection = p.collection;
    const selectedCollectionId = selectedCollection._id;
    const { selectedRequestIds, executionOrder, iterations, delay, executeChildRequests, conditionalExecution,
      maxRetries, retryDelay, retryBackoff, retryOn, budgetMaxMs, budgetP95Ms, chains: conditionalChains, rerun } = p;
    // A re-run sends its data rows as a JSON file; they replace any data file and the iteration count.
    const csvFile: File | null = rerun
      ? new File([JSON.stringify(rerun.plan.dataRows)], 'rerun-rows.json', { type: 'application/json' })
      : p.csvFile;
    setShownRun(null);
    setCompareWithId(null);
    setIsRunning(true);
    setIsPaused(false);
    setRunId(null);
    setError(null);
    setResults(null);
    setIsViewingLoadedRun(false);
    loadedRunDataRef.current = null;
    dispatch({ type: 'SET_RUNNER_RESULTS', payload: null });

    try {
      const envVars = getEnvironmentVars();
      const collVars = getCollectionVars(selectedCollectionId);

      // Apply inherited auth on the full tree, then extract items in execution order
      const authResolvedItems = applyInheritedAuth(selectedCollection.item, selectedCollection.auth);
      const itemMap = flattenRequestItems(authResolvedItems);

      // When conditional execution is on and chains were resolved, flatten all
      // chains in primary order (no cross-chain dedup — each chain runs in full).
      let orderedItems = conditionalChains
        ? conditionalChains.flat().map(({ item }) => itemMap.get(item.id!) ?? item)
        : executionOrder
            .filter(id => selectedRequestIds.has(id))
            .map(id => itemMap.get(id))
            .filter((item): item is CollectionItem => !!item);

      // Rewrite URLs to mock server if enabled
      if (useMockServer && state.mockServerRunning) {
        // URL rewriting is done server-side (after variable resolution) via mockBase.
        // No client-side rewrite needed — template variables like {{baseUrl}} must be
        // resolved first or the mock URL will embed the literal template string as a path.
      }

      const streamingResults: RunnerIteration[] = [];
      const runErrors: string[] = [];
      let wasStopped = false;
      let currentIteration: RunnerIteration | null = null;
      const collection = selectedCollection; // narrowed above, capture for nested fn

      function captureRun(): SavedRunnerRun {
        const id = generateId();
        const executedAt = Date.now();
        return {
          id,
          // A saved copy gets another id but keeps these two, so the unstable-request analysis counts the execution once, in order.
          sourceId: id,
          executedAt,
          name: `${collection.info.name} – ${new Date().toLocaleTimeString()}`,
          collectionId: selectedCollectionId,
          collectionName: collection.info.name,
          timestamp: executedAt,
          iterations: streamingResults,
          config: {
            collectionId: selectedCollectionId,
            selectedRequestIds: [...selectedRequestIds],
            executionOrder,
            iterations,
            delay,
            executeChildRequests,
            conditionalExecution,
            maxRetries,
            retryDelay,
            retryBackoff,
            retryOn,
            budgetMaxMs,
            budgetP95Ms,
            environmentId: state.activeEnvironmentId ?? null,
            environmentName: environmentName(state.environments, state.activeEnvironmentId),
            ...(rerun ? { rerunOf: rerun.source } : {}),
          },
          summary: buildRunSummary(streamingResults),
          // Kept with the run so an exported report does not look like a clean, complete run.
          ...(runErrors.length > 0 ? { errors: [...runErrors] } : {}),
          ...(wasStopped ? { stopped: true } : {}),
        };
      }

      await runCollectionStream(
        {
          collection: { ...selectedCollection, item: orderedItems },
          allCollectionItems: authResolvedItems,
          environment: envVars,
          collectionVariables: collVars,
          globals: state.globalVariables,
          secretKeys: scriptSecretKeys(state, selectedCollection._id, state.environments.find(e => e._id === state.activeEnvironmentId), selectedCollection.variable),
          allowedDomains: allowedDomainsFor(state.settings, selectedCollection._id),
          cookies: state.cookieJar,
          databases: state.databases,
          delay,
          iterations: csvFile || (p.dataSource && !rerun) ? undefined : iterations,
          ...(p.dataSource && !csvFile && !rerun ? { dataSource: p.dataSource } : {}),
          ...(rerun ? { only: rerun.plan.only, iterationNumbers: rerun.plan.iterationNumbers } : {}),
          executeChildRequests,
          conditionalExecution,
          maxRetries: maxRetries > 0 ? maxRetries : undefined,
          retryDelay: maxRetries > 0 ? retryDelay : undefined,
          retryBackoff: maxRetries > 0 ? retryBackoff : undefined,
          retryOn: maxRetries > 0 ? retryOn : undefined,
          ...(budgetMaxMs > 0 || budgetP95Ms > 0
            ? { budgets: { ...(budgetMaxMs > 0 ? { maxMs: budgetMaxMs } : {}), ...(budgetP95Ms > 0 ? { p95Ms: budgetP95Ms } : {}) } }
            : {}),
          schemaMode: state.schemaRunMode,
          schemas: state.responseSchemas,
          ...(useMockServer && state.mockServerRunning
            ? { mockBase: `http://localhost:${state.mockPort}` }
            : {}),
        },
        csvFile ?? undefined,
        {
          onRunId(id) {
            setRunId(id);
          },
          onDataset(d) {
            if (!d.truncated) return;
            const msg = `The data source has more rows than its limit: this run uses the first ${d.rows}.`;
            // a limit typed on purpose is no surprise: only the default or the maximum deserve a warning
            if (d.limitChosen) toast.info(msg, 5000); else toast.warning(msg, 8000);
          },
          onIterationStart(data) {
            currentIteration = { iteration: data.iteration, dataRow: data.dataRow, results: [] };
            streamingResults.push(currentIteration);
            setResults([...streamingResults]);
            setConfigOpen(false);
          },
          onResult(data) {
            const { iteration: _iter, ...resultData } = data;
            if (currentIteration) {
              currentIteration.results.push(resultData as RunnerIterationResult);
              setResults([...streamingResults]);
            }

            // Log to console in real-time
            const logBase = Date.now();
            let logSeq = 0;

            const order = inRunOrder(data);
            const logChild = (child: ChildRequestLog) => {
              dispatch({
                type: 'ADD_CONSOLE_LOG',
                payload: {
                  id: (logBase + logSeq).toString(36) + Math.random().toString(36).slice(2),
                  timestamp: logBase + logSeq++,
                  method: child.method,
                  url: child.result.resolvedUrl ?? child.name,
                  requestHeaders: Object.entries(child.result.requestHeaders ?? {}).map(([key, value]) => ({ key, value: String(value) })),
                  requestBody: child.result.requestBody,
                  scriptLogs: child.result.scriptLogs ?? [],
                  response: {
                    status: child.result.status,
                    statusText: child.result.statusText,
                    responseTime: child.result.responseTime,
                    headers: child.result.headers ?? {},
                    body: child.result.body ?? '',
                    size: child.result.size ?? 0,
                    testResults: child.result.testResults ?? [],
                    error: child.result.error,
                  },
                },
              });
            };

            // Child requests launched by the pre-request script, at any depth (appear lowest/oldest)
            order.before.forEach(logChild);

            // Main request
            dispatch({
              type: 'ADD_CONSOLE_LOG',
              payload: {
                id: (logBase + logSeq).toString(36) + Math.random().toString(36).slice(2),
                timestamp: logBase + logSeq++,
                method: data.method,
                url: data.resolvedUrl ?? data.url,
                requestHeaders: Object.entries(data.requestHeaders ?? {}).map(([key, value]) => ({ key, value: String(value) })),
                requestBody: data.requestBody,
                scriptLogs: data.scriptLogs ?? [],
                response: {
                  status: data.status,
                  statusText: data.statusText,
                  responseTime: data.responseTime,
                  headers: data.headers ?? {},
                  body: data.body ?? '',
                  size: data.size ?? 0,
                  testResults: data.testResults,
                  error: data.error,
                },
              },
            });

            // Child requests launched by the test script, at any depth (appear topmost/newest)
            order.after.forEach(logChild);
          },
          onError(errorMsg) {
            runErrors.push(errorMsg);
            setError(errorMsg);
          },
          onNextRequest(data) {
            if (currentIteration) {
              const lastResult = currentIteration.results[currentIteration.results.length - 1];
              if (lastResult) {
                currentIteration.jumps = [
                  ...(currentIteration.jumps ?? []),
                  { afterName: data.from, to: data.to, via: data.via, targetId: data.targetId },
                ];
                setResults([...streamingResults]);
              }
            }
          },
          onConditionalFlow(data) {
            if (currentIteration) {
              const record: ConditionalFlowRecord = { afterName: data.from, via: data.via, reason: data.reason, attemptedTarget: data.attemptedTarget };
              currentIteration.conditionalFlowRecords = [
                ...(currentIteration.conditionalFlowRecords ?? []),
                record,
              ];
              setResults([...streamingResults]);
            }
          },
          onStopped() {
            wasStopped = true;
            const run = captureRun();
            lastRunRef.current = run;
            setShownRun(run);
            dispatch({ type: 'ADD_RECENT_RUN', payload: run });
          },
          onDone() {
            const run = captureRun();
            lastRunRef.current = run;
            setShownRun(run);
            dispatch({ type: 'ADD_RECENT_RUN', payload: run });
          },
        },
      );
    } catch (e) {
      setError((e as Error).message);
    }
    setIsRunning(false);
    setIsPaused(false);
    setRunId(null);
  }

  // Summary stats
  const summary = results ? buildRunSummary(results) : null;

  // Runs of the same collection the results on screen can be compared with (recent and saved, newest first)
  const compareCandidates = useMemo(() => {
    const seen = new Set<string>();
    return [...state.recentRuns, ...state.savedRuns]
      .filter(r => r.config.collectionId === selectedCollectionId && r.id !== shownRun?.id)
      .filter(r => (seen.has(r.id) ? false : (seen.add(r.id), true)))
      .sort((a, b) => b.timestamp - a.timestamp);
  }, [state.recentRuns, state.savedRuns, selectedCollectionId, shownRun]);
  const compareBase = compareWithId ? compareCandidates.find(r => r.id === compareWithId) ?? null : null;

  // Requests that do not give the same result from one run to the next, over the runs the Runner remembers
  const historyMode = historyModeOf(state.settings);
  const flakyAnalysis = useMemo(
    () => (selectedCollectionId
      ? analyzeCollection(historyMode, selectedCollectionId, { recentRuns: state.recentRuns, savedRuns: state.savedRuns, runHistory: state.runHistory })
      : null),
    [historyMode, selectedCollectionId, state.recentRuns, state.savedRuns, state.runHistory],
  );
  const unstableIds = useMemo(() => (flakyAnalysis ? unstableById(flakyAnalysis) : new Map<string, FlakyItem>()), [flakyAnalysis]);

  // "Re-run failed": what the button would run, or why it cannot
  const rerunInfo = useMemo(() => {
    if (!results || results.length === 0 || !selectedCollection) return null;
    const plan = planRerun(results, selectedCollection.item, executionOrder);
    const failedCount = plan.only.length + plan.unmapped.length;
    if (failedCount === 0) return null;
    return {
      count: plan.only.length,
      reason: shownRun ? rerunUnavailableReason(plan, failedCount) : 'Re-run is available once the run has finished',
      description: describeRerun(plan),
    };
  }, [results, selectedCollection, executionOrder, shownRun]);

  /** Download the run on screen as an HTML, JSON or JUnit report. */
  function handleExportReport(format: ReportFormat, includeCredentials: boolean) {
    if (!shownRun) return;
    try {
      const file = exportRunReport(shownRun, format, { appVersion: __APP_VERSION__, includeCredentials, flaky: flakyAnalysis ?? undefined });
      const blob = new Blob([file.content], { type: `${file.mime};charset=utf-8` });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = reportFileName(shownRun, file.extension);
      a.click();
      URL.revokeObjectURL(url);
      toast.success(`Report exported${format !== 'junit' && !includeCredentials ? ' (credentials masked)' : ''}`);
    } catch (e) {
      toast.error(`Could not export the report: ${(e as Error).message}`);
    }
  }

  // ── Save Run helper ────────────────────────────────────────────────────────
  function commitSave(mode: 'update' | 'new') {
    if (!saveRunName.trim()) return;
    const liveRun = lastRunRef.current;
    const loadedRun = loadedRunDataRef.current;
    const base = liveRun ?? loadedRun;
    if (!base) return;

    const updatedConfig: RunnerRunConfig = liveRun
      ? base.config
      : {
          collectionId: selectedCollectionId,
          selectedRequestIds: [...selectedRequestIds],
          executionOrder,
          iterations,
          delay,
          executeChildRequests,
          conditionalExecution,
          maxRetries,
          retryDelay,
          retryBackoff,
          retryOn,
          budgetMaxMs,
          budgetP95Ms,
        };

    const payload: SavedRunnerRun = { ...base, config: updatedConfig, name: saveRunName.trim(), timestamp: liveRun ? base.timestamp : Date.now() };
    const existingId = loadedSavedRunIdRef.current;

    if (mode === 'update' && existingId && state.savedRuns.some(r => r.id === existingId)) {
      dispatch({ type: 'UPDATE_SAVED_RUN', payload: { ...payload, id: existingId } });
    } else {
      dispatch({ type: 'SAVE_RUNNER_RUN', payload: { ...payload, id: generateId() } });
    }
    setSaveRunModalOpen(false);
  }

  const modeSwitch = (
    <div className="flex gap-1 shrink-0" role="tablist" aria-label="Runner mode">
      {([['run', 'Run'], ['load', 'Load test']] as const).map(([value, label]) => (
        <button
          key={value}
          role="tab"
          aria-selected={mode === value}
          disabled={(isRunning || loadRunning) && value !== mode}
          title={(isRunning || loadRunning) && value !== mode ? 'Wait for the run to finish' : undefined}
          onClick={() => setMode(value)}
          className={`px-3 py-1 text-xs rounded border transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${mode === value ? 'bg-orange-600 border-orange-500 text-white' : 'bg-slate-700 border-slate-600 text-slate-300 hover:border-orange-500'}`}
        >{label}</button>
      ))}
    </div>
  );

  if (mode === 'load') {
    return (
      <div className="flex-1 flex flex-col overflow-y-auto p-4 gap-4">
        {modeSwitch}
        <RequiresAgent feature="Load tests" why="They send many requests at once, with timings a browser does not give."><LoadTestPanel onRunningChange={setLoadRunning} /></RequiresAgent>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col overflow-y-auto p-4 gap-4">
      {modeSwitch}
      {selectedCollection && <PendingScriptsNotice scripts={pendingScripts(selectedCollection, selectedCollection.info.name)} onEnable={() => dispatch({ type: 'APPROVE_SCRIPTS', payload: { collectionId: selectedCollection._id } })} />}

      {/* Config */}
      <div className="bg-slate-800 border border-slate-700 rounded-lg shrink-0">
        {/* Collapsible header */}
        <button
          onClick={() => setConfigOpen(o => !o)}
          className="flex items-center gap-2 w-full px-4 py-3 text-left hover:bg-slate-700/40 transition-colors rounded-lg"
        >
          <span className="text-white font-semibold text-base flex-1">Collection Runner</span>
          {!configOpen && selectedCollection && (
            <span className="text-xs text-slate-400 truncate max-w-[200px]">{selectedCollection.info.name}</span>
          )}
          <span className="text-slate-500 text-xs ml-2">{configOpen ? '▴' : '▾'}</span>
        </button>
        <div className={configOpen ? 'px-4 pb-4 flex flex-col gap-4' : 'hidden'}>
        {/* Collection selector */}
        <div className="flex flex-col gap-1.5">
          <label className="text-xs text-slate-400 font-medium">Collection</label>
          <select
            value={selectedCollectionId}
            onChange={e => setSelectedCollectionId(e.target.value)}
            className="bg-slate-700 border border-slate-600 rounded px-3 py-2 text-sm text-slate-100 focus:outline-none focus:border-orange-500"
          >
            <option value="">Select a collection...</option>
            {state.collections.map(c => (
              <option key={c._id} value={c._id}>{c.info.name}</option>
            ))}
          </select>
          {selectedCollection && (
            <p className="text-xs text-slate-500">
              {countRequests(selectedCollection.item)} request{countRequests(selectedCollection.item) !== 1 ? 's' : ''} total
            </p>
          )}
        </div>

        {/* Run presets */}
        {selectedCollection && (
          <RunPresetBar
            presets={presets}
            activeId={activePresetId}
            onApply={applyPreset}
            onSaveNew={saveNewPreset}
            onUpdate={updatePreset}
            onRename={renamePreset}
            onDelete={deletePreset}
          />
        )}

        {/* Request selection */}
        {selectedCollection && (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <label className="text-xs text-slate-400 font-medium">
                Requests
                <span className="ml-1.5 text-slate-500">
                  ({selectedRequestIds.size} of {countRequests(selectedCollection.item)} selected)
                </span>
              </label>
              <div className="flex gap-3">
                <button
                  onClick={selectAll}
                  className="text-xs text-orange-400 hover:text-orange-300 transition-colors"
                >
                  Select All
                </button>
                <button
                  onClick={deselectAll}
                  className="text-xs text-slate-500 hover:text-slate-300 transition-colors"
                >
                  Deselect All
                </button>
              </div>
            </div>
            {runnerTags.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-slate-500">Filter by tag</span>
                {runnerTags.map(({ tag, count }) => {
                  const included = activeTagFilter.include.includes(tag);
                  const excluded = activeTagFilter.exclude.includes(tag);
                  return (
                    <button
                      key={tag}
                      onClick={() => cycleTag(tag)}
                      aria-pressed={included || excluded}
                      title={`${count} request${count !== 1 ? 's' : ''} tagged "${tag}" (folder tags included). Click: run only requests with this tag. Click again: leave them out. A third click clears it.`}
                      className={`text-xs px-2 py-0.5 rounded-full border transition-colors ${
                        included ? 'bg-orange-500/20 border-orange-500 text-orange-300'
                        : excluded ? 'bg-red-500/10 border-red-500/60 text-red-300 line-through'
                        : 'bg-slate-700 border-slate-600 text-slate-300 hover:border-orange-500 hover:text-orange-300'
                      }`}
                    >
                      {included ? '+ ' : excluded ? '− ' : ''}{tag} <span className="text-slate-500 no-underline">{count}</span>
                    </button>
                  );
                })}
              </div>
            )}
            <div className="bg-slate-700/40 border border-slate-600 rounded px-2 py-1 max-h-52 overflow-y-auto">
              {selectedCollection.item.length === 0 ? (
                <p className="text-xs text-slate-500 py-2 text-center">Collection is empty</p>
              ) : (
                selectedCollection.item.map((item, i) => (
                  <SelectionNode
                    key={item.id || i}
                    item={item}
                    depth={0}
                    selectedIds={selectedRequestIds}
                    onToggleRequest={toggleRequest}
                    onToggleFolder={toggleFolder}
                    tagsById={requestTags}
                  />
                ))
              )}
            </div>
          </div>
        )}

        {/* Execution order */}
        {selectedCollection && executionOrder.length > 1 && (() => {
          const itemMap = flattenRequestItems(selectedCollection.item);
          return (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <label className="text-xs text-slate-400 font-medium">
                  Execution Order
                  <span className="ml-1.5 text-slate-500">
                    (drag to reorder)
                  </span>
                </label>
                <button
                  onClick={() => setExecutionOrder(getAllRequestIds(selectedCollection.item).filter(id => selectedRequestIds.has(id)))}
                  className="text-xs text-slate-500 hover:text-slate-300 transition-colors"
                >
                  Reset Order
                </button>
              </div>
              <div className="bg-slate-700/40 border border-slate-600 rounded px-1 py-1 max-h-52 overflow-y-auto">
                {executionOrder.map((id, idx) => {
                  const item = itemMap.get(id);
                  if (!item) return null;
                  const method = item.request?.method ?? 'GET';
                  const methodColor = METHOD_COLORS[method] ?? 'text-slate-400';
                  return (
                    <div
                      key={id}
                      draggable
                      onDragStart={() => { dragItemRef.current = idx; }}
                      onDragEnter={() => { dragOverRef.current = idx; }}
                      onDragOver={e => e.preventDefault()}
                      onDragEnd={handleDragEnd}
                      className="flex items-center gap-2 py-1.5 px-2 hover:bg-slate-600/30 rounded cursor-grab active:cursor-grabbing select-none"
                    >
                      <span className="text-slate-600 text-xs shrink-0 w-5 text-right">{idx + 1}.</span>
                      <svg className="w-3.5 h-3.5 text-slate-600 shrink-0" viewBox="0 0 24 24" fill="currentColor">
                        <circle cx="9" cy="5" r="1.5" /><circle cx="15" cy="5" r="1.5" />
                        <circle cx="9" cy="12" r="1.5" /><circle cx="15" cy="12" r="1.5" />
                        <circle cx="9" cy="19" r="1.5" /><circle cx="15" cy="19" r="1.5" />
                      </svg>
                      <span className={`text-xs font-bold w-20 shrink-0 truncate ${methodColor}`}>{method}</span>
                      <span className="text-sm text-slate-300 truncate">{item.name}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })()}

        <div className="flex flex-col gap-3">
          {/* Data file upload (CSV or JSON) */}
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <label className="text-xs text-slate-400 font-medium">Data File (CSV or JSON)</label>
              {/* both need the server: the web version without an agent has neither */}
              {!webOnly && <span className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => setDataSourceOpen(true)}
                className="text-xs text-orange-400 hover:text-orange-300 transition-colors"
                title="Read the rows from a table, a collection or a query of a database connection"
              >
                From database…
              </button>
              <button
                type="button"
                onClick={() => setDataGenOpen(true)}
                disabled={!selectedCollection}
                className="text-xs text-orange-400 hover:text-orange-300 transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
                title="Generate a test data set (valid, boundary, invalid, unicode, injection-lite) for the variables used by the selected requests"
              >
                Generate dataset…
              </button>
              </span>}
            </div>
            {dataGenOpen && selectedCollection && (
              <DataGenDialog
                items={(() => {
                  const picked = executionOrder.filter(id => selectedRequestIds.has(id));
                  const ids = picked.length > 0 ? picked : getAllRequestIds(selectedCollection.item);
                  return ids.map(id => findItemInTree(selectedCollection.item, id)).filter((x): x is CollectionItem => !!x);
                })()}
                onUse={file => { void handleCsvChange(file); }}
                onClose={() => setDataGenOpen(false)}
              />
            )}
            {dataSourceOpen && (
              <DataSourceDialog
                databases={state.databases}
                variables={{ ...getEnvironmentVars(), ...getCollectionVars(selectedCollectionId), ...state.globalVariables }}
                initial={dataSource}
                onUseOnce={file => { void handleCsvChange(file); setDataSourceOpen(false); }}
                onUseLive={useLiveDataSource}
                onClose={() => setDataSourceOpen(false)}
              />
            )}
            {dataSource ? (
              <div className="flex gap-2">
                <button
                  onClick={() => setDataSourceOpen(true)}
                  title="Edit the data source"
                  className="flex-1 py-1.5 text-sm bg-slate-700 hover:bg-slate-600 border border-slate-600 rounded text-slate-300 transition-colors text-left px-3 flex items-center gap-2 min-w-0"
                >
                  <IconDatabase className="w-4 h-4 shrink-0" />
                  <span className="truncate">{state.databases.find(d => d._id === dataSource.connectionId)?.name ?? 'Missing connection'} · {describeDataSource(dataSource)}</span>
                </button>
                <button onClick={clearDataSource} aria-label="Remove the data source" className="px-3 py-1.5 text-slate-500 hover:text-red-400 border border-slate-600 rounded text-sm">×</button>
              </div>
            ) : (
            <div className="flex gap-2">
              <input
                ref={csvRef}
                type="file"
                accept=".csv,.json,text/csv,application/json"
                className="hidden"
                onChange={e => handleCsvChange(e.target.files?.[0] ?? null)}
              />
              <button
                onClick={() => csvRef.current?.click()}
                className="flex-1 py-1.5 text-sm bg-slate-700 hover:bg-slate-600 border border-slate-600 rounded text-slate-300 transition-colors text-left px-3 flex items-center gap-2"
              >
                {csvFile ? (
                  <>
                    <IconFile className="w-4 h-4 shrink-0" />
                    <span className="truncate">{csvFile.name}</span>
                  </>
                ) : (
                  '+ Select data file'
                )}
              </button>
              {csvFile && (
                <button
                  onClick={() => { handleCsvChange(null); if (csvRef.current) csvRef.current.value = ''; }}
                  className="px-3 py-1.5 text-slate-500 hover:text-red-400 border border-slate-600 rounded text-sm"
                >
                  ×
                </button>
              )}
            </div>
            )}
            {!csvFile && !dataSource && (
              <p className="text-xs text-slate-600">CSV or JSON array — one row = one iteration. Column headers become variables.</p>
            )}
            {dataSource && (
              <p className="text-xs text-slate-600">Read from the database every time the collection runs (read-only). One row = one iteration. Column names become variables.</p>
            )}
            {/* CSV preview table */}
            {csvHeaders.length > 0 && (
              <div className="overflow-x-auto bg-slate-700/40 border border-slate-600 rounded">
                <table className="text-xs w-full">
                  <thead>
                    <tr className="border-b border-slate-600">
                      {csvHeaders.map(h => (
                        <th key={h} className="text-left px-2 py-1.5 text-orange-400 font-medium whitespace-nowrap">{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {csvPreviewRows.map((row, i) => (
                      <tr key={i} className="border-b border-slate-700 last:border-0">
                        {row.map((cell, j) => (
                          <td key={j} className="px-2 py-1 text-slate-300 max-w-[120px] truncate">{cell}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
                {csvRowCount > 5 && (
                  <p className="text-xs text-slate-500 px-2 py-1">
                    ...and {csvRowCount - 5} more row{csvRowCount - 5 !== 1 ? 's' : ''}
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Iterations + Delay */}
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <label className="text-xs text-slate-400 font-medium">
                Iterations
                {csvRowCount > 0 && (
                  <span className="ml-1.5 text-orange-400 font-normal">
                    ({csvRowCount} from {dataFileType === 'json' ? 'JSON' : dataFileType === 'database' ? 'database' : 'CSV'})
                  </span>
                )}
              </label>
              <input
                type="number"
                min={1}
                max={100}
                value={csvRowCount > 0 ? csvRowCount : iterations}
                disabled={csvRowCount > 0}
                onChange={e => setIterations(Math.max(1, Math.min(100, parseInt(e.target.value, 10) || 1)))}
                className="bg-slate-700 border border-slate-600 rounded px-3 py-2 text-sm text-slate-100 focus:outline-none focus:border-orange-500 disabled:opacity-50 disabled:cursor-not-allowed"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label className="text-xs text-slate-400 font-medium">Delay (ms)</label>
              <input
                type="number"
                min={0}
                max={5000}
                value={delay}
                onChange={e => setDelay(Math.max(0, parseInt(e.target.value, 10) || 0))}
                className="bg-slate-700 border border-slate-600 rounded px-3 py-2 text-sm text-slate-100 focus:outline-none focus:border-orange-500"
              />
            </div>
          </div>

          {/* Retry on failure */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <label className="text-xs text-slate-400 font-medium">Max Retries</label>
              <input
                type="number"
                min={0}
                max={10}
                value={maxRetries}
                onChange={e => setMaxRetries(Math.max(0, Math.min(10, parseInt(e.target.value, 10) || 0)))}
                className="w-16 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-sm text-slate-100 focus:outline-none focus:border-orange-500"
              />
              {maxRetries > 0 && (
                <span className="text-xs text-slate-500">retries per failed request</span>
              )}
            </div>
            {maxRetries > 0 && (
              <div className="grid grid-cols-3 gap-2 pl-1">
                <div className="flex flex-col gap-1">
                  <label className="text-xs text-slate-500">Delay (ms)</label>
                  <input
                    type="number"
                    min={0}
                    max={30000}
                    value={retryDelay}
                    onChange={e => setRetryDelay(Math.max(0, parseInt(e.target.value, 10) || 0))}
                    className="bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-orange-500"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-xs text-slate-500">Backoff</label>
                  <select
                    value={retryBackoff}
                    onChange={e => setRetryBackoff(e.target.value as 'fixed' | 'exponential')}
                    className="bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-orange-500"
                  >
                    <option value="fixed">Fixed</option>
                    <option value="exponential">Exponential</option>
                  </select>
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-xs text-slate-500">Retry on</label>
                  <select
                    value={retryOn}
                    onChange={e => setRetryOn(e.target.value as 'failures' | 'errors' | 'both')}
                    className="bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-orange-500"
                  >
                    <option value="both">Both</option>
                    <option value="failures">Failures</option>
                    <option value="errors">Errors</option>
                  </select>
                </div>
              </div>
            )}
          </div>

          {/* Performance budgets */}
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs text-slate-400">Performance budgets</span>
            <label htmlFor="budgetMaxMs" className="text-xs text-slate-500">Each request ≤</label>
            <input
              id="budgetMaxMs"
              type="number"
              min={0}
              max={3600000}
              value={budgetMaxMs || ''}
              placeholder="off"
              onChange={e => setBudgetMaxMs(Math.max(0, Math.min(3600000, parseInt(e.target.value, 10) || 0)))}
              title="Each request that answers slower than this fails a 'Budget' test. Empty or 0 = off."
              className="w-20 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-orange-500"
            />
            <span className="text-xs text-slate-500">ms</span>
            <label htmlFor="budgetP95Ms" className="text-xs text-slate-500 ml-2">p95 ≤</label>
            <input
              id="budgetP95Ms"
              type="number"
              min={0}
              max={3600000}
              value={budgetP95Ms || ''}
              placeholder="off"
              onChange={e => setBudgetP95Ms(Math.max(0, Math.min(3600000, parseInt(e.target.value, 10) || 0)))}
              title="The 95th percentile of the response times of the whole run must stay under this. Empty or 0 = off."
              className="w-20 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-orange-500"
            />
            <span className="text-xs text-slate-500">ms</span>
          </div>

          {/* Response schema checks */}
          <div className="flex items-center gap-2">
            <label htmlFor="schemaRunMode" className="text-xs text-slate-400">Response schemas (limit)</label>
            <select
              id="schemaRunMode"
              value={state.schemaRunMode}
              onChange={e => {
                const mode = e.target.value as SchemaRunMode;
                saveSchemaRunMode(mode);
                dispatch({ type: 'SET_SCHEMA_RUN_MODE', payload: mode });
              }}
              title="Run-level ceiling. off: no schema checks. warn: every violation is shown but never fails the run (strict links are downgraded). strict: each link keeps its own mode (a link set to off stays off)."
              className="bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-orange-500"
            >
              <option value="off">Off</option>
              <option value="warn">Warn</option>
              <option value="strict">Strict</option>
            </select>
          </div>

          {/* Execute child requests toggle */}
          <div className="flex items-center gap-2">
            <input
              id="executeChildRequests"
              type="checkbox"
              checked={executeChildRequests}
              onChange={e => setExecuteChildRequests(e.target.checked)}
              className="accent-orange-500 cursor-pointer"
            />
            <label htmlFor="executeChildRequests" className="text-xs text-slate-400 cursor-pointer select-none">
              Execute child requests (<code className="text-orange-400">apx.executeRequest()</code>)
            </label>
          </div>

          {/* Conditional execution toggle */}
          <div className="flex items-center gap-2">
            <input
              id="conditionalExecution"
              type="checkbox"
              checked={conditionalExecution}
              onChange={e => setConditionalExecution(e.target.checked)}
              className="accent-orange-500 cursor-pointer"
            />
            <label htmlFor="conditionalExecution" className="text-xs text-slate-400 cursor-pointer select-none">
              Conditional execution (<code className="text-orange-400">pm.execution.skipRequest()</code> / <code className="text-orange-400">setNextRequest()</code> / <code className="text-orange-400">setNextRequestById()</code>)
            </label>
          </div>

          {/* Resolved chains — primary (user order) × secondary (setNextRequest / setNextRequestById) */}
          {conditionalChains && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <label className="text-xs text-amber-400 font-medium">Resolved execution chains</label>
                <span className="text-xs text-slate-500">auto-detected from <code className="text-orange-400">setNextRequest()</code> and <code className="text-orange-400">setNextRequestById()</code></span>
              </div>
              {conditionalChains.map((chain, chainIdx) => (
                <div key={chainIdx} className="flex flex-col gap-0.5">
                  {conditionalChains.length > 1 && (
                    <div className="text-[10px] text-slate-500 font-semibold uppercase tracking-wide px-1">
                      Chain {chainIdx + 1} — starting from <span className="text-slate-400">{chain[0]?.item.name}</span>
                    </div>
                  )}
                  <div className="bg-slate-700/40 border border-amber-700/40 rounded px-2 py-1.5 flex flex-col gap-0.5">
                    {chain.map(({ item, autoAdded, idTarget, unresolvedTerminal }, i) => {
                      const method = item.request?.method ?? 'GET';
                      const methodColor = METHOD_COLORS[method] ?? 'text-slate-400';
                      if (unresolvedTerminal) {
                        return (
                          <div key={`unresolved-${i}`} className="flex items-center gap-2 py-0.5 opacity-70">
                            <span className="text-slate-600 text-xs w-4 text-right shrink-0">{i + 1}.</span>
                            <span className="text-xs font-bold w-14 shrink-0 text-yellow-600">—</span>
                            <span className="text-sm truncate text-yellow-500 italic">{unresolvedTerminal.attemptedTarget}</span>
                            <span title={`Target ${unresolvedTerminal.via === 'id' ? 'ID' : 'name'} not found in collection`} className="ml-auto shrink-0 text-[10px] font-medium px-1.5 py-0.5 rounded bg-yellow-800/60 text-yellow-300 border border-yellow-600/50">unresolved</span>
                          </div>
                        );
                      }
                      return (
                        <div key={(item.id ?? item.name) + i} className="flex items-center gap-2 py-0.5">
                          <span className="text-slate-600 text-xs w-4 text-right shrink-0">{i + 1}.</span>
                          <span className={`text-xs font-bold w-14 shrink-0 ${methodColor}`}>{method}</span>
                          <span className={`text-sm truncate ${autoAdded ? 'text-amber-300' : 'text-slate-300'}`}>{item.name}</span>
                          {idTarget && (
                            <span className="text-[10px] text-amber-300/60 font-mono ml-1 shrink-0">{idTarget}</span>
                          )}
                          {autoAdded && (
                            <span title={idTarget ? 'Auto-added via setNextRequestById()' : 'Auto-added via setNextRequest()'} className="ml-auto shrink-0 text-[10px] font-medium px-1.5 py-0.5 rounded bg-amber-800/60 text-amber-300 border border-amber-600/50">{idTarget ? 'auto (id)' : 'auto'}</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
              <p className="text-xs text-slate-500">
                <span className="text-slate-400">Amber</span> items are auto-added. <span className="text-amber-300/70">auto (id)</span> entries use <code className="text-orange-400">setNextRequestById()</code>. <span className="text-yellow-400/80">Unresolved</span> entries indicate literals that could not be matched to a request in this collection. Each chain runs in full — a request selected in the primary order runs independently even if already reached by a previous chain.
              </p>
            </div>
          )}
        </div>

        {/* Environment info */}
        {state.activeEnvironmentId && (
          <div className="flex items-center gap-2 text-xs text-slate-500">
            <span>🌍</span>
            <span>Using environment: <span className="text-slate-300">{state.environments.find(e => e._id === state.activeEnvironmentId)?.name}</span></span>
          </div>
        )}

        {/* Mock server option */}
        <div className={`flex items-center gap-2 px-3 py-2 rounded-lg border transition-colors ${useMockServer && state.mockServerRunning ? 'border-orange-500/50 bg-orange-500/5' : 'border-slate-700'}`}>
          <input
            id="useMockServer"
            type="checkbox"
            checked={useMockServer && state.mockServerRunning}
            disabled={!state.mockServerRunning}
            onChange={e => setUseMockServer(e.target.checked)}
            className="accent-orange-500 cursor-pointer disabled:cursor-not-allowed"
          />
          <label htmlFor="useMockServer" className={`text-xs cursor-pointer select-none flex items-center gap-2 ${state.mockServerRunning ? 'text-slate-300' : 'text-slate-600 cursor-not-allowed'}`}>
            <span>🎭</span>
            <span>Send all requests to Mock Server</span>
            {state.mockServerRunning
              ? <span className="font-mono text-slate-500">localhost:{state.mockPort}</span>
              : <span className="text-slate-600 italic">(start the mock server to enable)</span>
            }
          </label>
        </div>

        </div>{/* end collapsible body */}
      </div>

      {/* Run controls — always visible */}
      <div className="flex flex-col gap-2 shrink-0">

      <div className="flex items-center gap-3">
        <button
          onClick={handleRun}
          disabled={!selectedCollection || isRunning || selectedRequestIds.size === 0}
          className="px-6 py-2 bg-orange-600 hover:bg-orange-500 disabled:bg-slate-600 disabled:text-slate-400 text-white font-semibold rounded text-sm transition-colors"
        >
          {isRunning ? '⏳ Running...' : '▶ Run Collection'}
        </button>

        {isRunning && runId && (
          <>
            <button
              onClick={async () => {
                if (isPaused) {
                  await resumeRun(runId);
                  setIsPaused(false);
                } else {
                  await pauseRun(runId);
                  setIsPaused(true);
                }
              }}
              className="px-4 py-2 bg-slate-600 hover:bg-slate-500 text-white font-semibold rounded text-sm transition-colors"
            >
              {isPaused ? '▶ Resume' : '⏸ Pause'}
            </button>
            <button
              onClick={async () => {
                await stopRun(runId);
                setIsPaused(false);
              }}
              className="px-4 py-2 bg-red-700 hover:bg-red-600 text-white font-semibold rounded text-sm transition-colors"
            >
              ■ Stop
            </button>
          </>
        )}

        {isPaused && (
          <span className="text-xs text-yellow-400 font-medium animate-pulse">Paused — waiting between requests</span>
        )}
      </div>
      </div>{/* end run controls wrapper */}

      {error && (
        <div className="bg-red-900/20 border border-red-700 rounded px-3 py-2 text-red-400 text-sm shrink-0">{error}</div>
      )}

      {/* Results */}
      {results !== null && (
        <BlockedDomainsNotice hosts={[...new Set(results.flatMap(it => it.results.flatMap(r => r.blockedHosts ?? [])))]} collectionId={shownRun?.config.collectionId ?? selectedCollection?._id} />
      )}
      {results !== null && (
        <UntrustedCertificateNotice hosts={results.flatMap(it => it.results.flatMap(r => r.untrustedHosts ?? []))} />
      )}
      {results !== null && (
        <div className="flex flex-col gap-3 overflow-y-auto flex-1 min-h-0">
          {/* Viewing loaded run notice */}
          {isViewingLoadedRun && (
            <div className="flex items-center gap-2 px-3 py-2 bg-sky-900/20 border border-sky-700/40 rounded text-xs text-sky-300 shrink-0">
              <svg className="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
              <span className="flex-1">Viewing saved run — modify config and click <span className="font-semibold">Run</span> to re-execute</span>
              <button
                onClick={() => setIsViewingLoadedRun(false)}
                className="text-sky-500 hover:text-sky-300 text-base leading-none"
              >
                ×
              </button>
            </div>
          )}

          {/* Save Run button */}
          {!isRunning && results.length > 0 && (
            <div className="flex items-center justify-end gap-2 shrink-0">
              {compareCandidates.length > 0 && (
                <select
                  value={compareWithId ?? ''}
                  onChange={e => setCompareWithId(e.target.value || null)}
                  className="px-2 py-1.5 bg-slate-700 border border-slate-600 text-slate-300 text-xs rounded max-w-[220px] focus:outline-none focus:border-orange-500"
                  title="Compare these results with another run of this collection"
                  aria-label="Compare with another run"
                >
                  <option value="">Compare with…</option>
                  {compareCandidates.map(r => (
                    <option key={r.id} value={r.id}>{r.name} ({r.summary.failed + r.summary.errors} failed)</option>
                  ))}
                </select>
              )}
              {rerunInfo && (
                <button
                  disabled={!!rerunInfo.reason}
                  onClick={() => { if (shownRun && selectedCollection) void handleRerunFailed(shownRun, selectedCollection); }}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-orange-600 hover:bg-orange-500 disabled:bg-slate-700 disabled:hover:bg-slate-700 disabled:text-slate-500 border border-orange-500 disabled:border-slate-600 text-white text-xs rounded font-medium transition-colors disabled:cursor-not-allowed"
                  title={rerunInfo.reason ?? rerunInfo.description}
                >
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
                  Re-run failed{rerunInfo.count > 0 ? ` (${rerunInfo.count})` : ''}
                </button>
              )}
              <button
                disabled={!hasBaseRunToSave}
                onClick={() => {
                  const existingId = loadedSavedRunIdRef.current;
                  const existingSaved = existingId ? state.savedRuns.find(r => r.id === existingId) : null;
                  setSaveRunName(
                    existingSaved?.name ??
                    lastRunRef.current?.name ??
                    loadedRunDataRef.current?.name ??
                    `Run ${new Date().toLocaleDateString()}`
                  );
                  setSaveRunModalOpen(true);
                }}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-700 hover:bg-slate-600 disabled:hover:bg-slate-700 border border-slate-600 text-slate-300 hover:text-slate-100 disabled:text-slate-500 text-xs rounded font-medium transition-colors disabled:cursor-not-allowed"
                title={!hasBaseRunToSave ? 'No base run available to save' : undefined}
              >
                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M8 7H5a2 2 0 00-2 2v9a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-3m-1 4l-3 3m0 0l-3-3m3 3V4" /></svg>
                Save Run
              </button>
              <RunReportMenu disabled={!shownRun} onExport={handleExportReport} />
              <button
                onClick={() => {
                  if (!selectedCollection) return;
                  const exported = exportWorkflowCollection(
                    lastRunRef.current?.name ?? `Run ${new Date().toLocaleDateString()}`,
                    selectedCollection.info.name,
                    results
                  );
                  const content = JSON.stringify(exported, null, 2);
                  const safeName = selectedCollection.info.name.replace(/[^a-z0-9_\-. ]/gi, '_');
                  const blob = new Blob([content], { type: 'application/json' });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = `${safeName}.postman_collection.json`;
                  a.click();
                  URL.revokeObjectURL(url);
                  toast.success('Workflow exported successfully');
                }}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-700 hover:bg-slate-600 border border-slate-600 text-slate-300 hover:text-slate-100 text-xs rounded font-medium transition-colors"
                title="Export workflow collection in Postman v2.1 format"
              >
                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" /></svg>
                Export Workflow
              </button>
            </div>
          )}

          {compareBase && !isRunning && results.length > 0 && (
            <RunComparePanel base={compareBase} head={results} onClose={() => setCompareWithId(null)} />
          )}

          {/* Summary */}
          {summary && (
            <div className={`grid ${summary.schemaWarnings ? 'grid-cols-5' : 'grid-cols-4'} gap-2 shrink-0`}>
              {[
                { label: 'Requests', value: summary.requests, color: 'text-slate-200' },
                { label: 'Tests Passed', value: summary.passed, color: 'text-green-400' },
                { label: 'Tests Failed', value: summary.failed, color: summary.failed > 0 ? 'text-red-400' : 'text-slate-400' },
                { label: 'Errors', value: summary.errors, color: summary.errors > 0 ? 'text-red-400' : 'text-slate-400' },
                ...(summary.schemaWarnings ? [{ label: 'Schema warnings', value: summary.schemaWarnings, color: 'text-amber-400' }] : []),
              ].map(s => (
                <div key={s.label} className="bg-slate-800 border border-slate-700 rounded p-3 text-center">
                  <div className={`text-2xl font-bold ${s.color}`}>{s.value}</div>
                  <div className="text-xs text-slate-500 mt-0.5">{s.label}</div>
                </div>
              ))}
            </div>
          )}

          {!isRunning && results.length > 0 && (
            <RunSummaryPanel results={results} />
          )}

          {!isRunning && results.length > 0 && shownRun && ((shownRun.config.budgetMaxMs ?? 0) > 0 || (shownRun.config.budgetP95Ms ?? 0) > 0) && (
            <RunBudgetPanel results={results} maxMs={shownRun.config.budgetMaxMs} p95Ms={shownRun.config.budgetP95Ms} />
          )}

          {!isRunning && results.length > 0 && flakyAnalysis && (
            <RunFlakyPanel analysis={flakyAnalysis} mode={historyMode} />
          )}

          {!isRunning && results.length > 0 && (
            <PerformanceMetricsPanel results={results} />
          )}

          {results.length === 0 ? (
            <p className="text-slate-500 text-sm">No results — collection may be empty.</p>
          ) : (
            results.map(iter => <IterationBlock key={iter.iteration} iter={iter} collection={selectedCollection} unstableIds={unstableIds} />)
          )}
        </div>
      )}

      {/* Save Run modal */}
      {saveRunModalOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/50 flex items-center justify-center"
          onClick={e => { if (e.target === e.currentTarget) setSaveRunModalOpen(false); }}
        >
          <div className="bg-slate-900 border border-slate-700 rounded-lg shadow-2xl w-full max-w-sm mx-4">
            <div className="flex items-center justify-between px-4 py-3 border-b border-slate-700 shrink-0">
              <h3 className="text-sm font-semibold text-slate-200">
                {loadedSavedRunIdRef.current ? 'Update Saved Run' : 'Save Run'}
              </h3>
              <button onClick={() => setSaveRunModalOpen(false)} className="text-slate-500 hover:text-slate-300 text-xl leading-none">×</button>
            </div>
            <div className="px-4 py-4 flex flex-col gap-3">
              {loadedSavedRunIdRef.current && (
                <p className="text-[11px] text-sky-400 bg-sky-900/20 border border-sky-700/40 rounded px-2 py-1.5">
                  This will update the existing saved run with new results and config.
                </p>
              )}
              <label className="text-xs text-slate-400">Run name</label>
              <input
                type="text"
                value={saveRunName}
                onChange={e => setSaveRunName(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') { e.preventDefault(); commitSave('update'); }
                }}
                autoFocus
                className="bg-slate-800 border border-slate-600 rounded px-2 py-1.5 text-sm text-slate-200 focus:outline-none focus:border-orange-500"
              />
            </div>
            <div className="px-4 py-3 border-t border-slate-700 flex items-center justify-between shrink-0">
              <div>
                {loadedSavedRunIdRef.current && (
                  <button
                    onClick={() => commitSave('new')}
                    disabled={!saveRunName.trim()}
                    className="text-xs text-slate-500 hover:text-slate-300 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                  >
                    Save as new
                  </button>
                )}
              </div>
              <div className="flex gap-2">
                <button
                  onClick={() => setSaveRunModalOpen(false)}
                  className="px-3 py-1.5 text-xs text-slate-400 hover:text-slate-200 transition-colors"
                >
                  Cancel
                </button>
                <button
                  disabled={!saveRunName.trim()}
                  onClick={() => commitSave('update')}
                  className="px-4 py-1.5 bg-orange-600 hover:bg-orange-500 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs rounded font-medium transition-colors"
                >
                  {loadedSavedRunIdRef.current ? 'Update' : 'Save'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
