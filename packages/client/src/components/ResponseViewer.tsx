import { formatValueForCopy, formatFieldForCopy, getFieldName } from '../utils/jsonCopy';
import BlockedDomainsNotice from './BlockedDomainsNotice';
import UntrustedCertificateNotice from './UntrustedCertificateNotice';
import { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback, createContext, useContext } from 'react';
import { JSONPath } from 'jsonpath-plus';
import { useApp, generateId } from '../store';
import { findItemInTree, updateItemById } from '../utils/treeHelpers';
import { buildExampleFromResponse, addExampleToItem, exampleSaveBlocker } from '../utils/exampleUtils';
import type { TestResult, TlsCertInfo, NetworkTimings, RedirectHop } from '../types';
import SaveToVarModal from './SaveToVarModal';
import AssertionSuggestPanel from './AssertionSuggestPanel';
import { SchemaBadge } from './ResponseSchemaTab';
import ExplainFailurePanel from './ExplainFailurePanel';
import type { AiAssistProps } from './AssertionSuggestPanel';
import { aiSuggestAssertions, aiExplainFailure, toAiApiError } from '../api';
import { truncateForAi } from '../utils/ai/truncate';
import { aiFeatureReady, collectVariableMeta } from '../utils/ai/nlContext';
import { buildAllSecretValues } from '../utils/secretMask';
import { AI_PROVIDER_DEFAULT_BASE } from '../utils/aiDefaults';
import { diagnoseLocal } from '../utils/diagnoseLocal';
import TestValueModal from './TestValueModal';
import UpdateVarModal from './UpdateVarModal';
import type { VarEntry } from './UpdateVarModal';
import { buildSaveToVarSnippet } from '../utils/testSnippetUtils';
import { INJECT_TEST_SNIPPET } from '../utils/appEvents';
import type { InjectTestSnippetDetail } from '../utils/appEvents';
import { buildSuggestedFilename, saveResponseToFile } from '../utils/responseFileSave';
import { IconSearch } from './Icons';
import { mongoResultTable } from '../utils/mongoResultTable';
import { isLightMode } from '../light/mode';

type RespTab = 'Body' | 'Headers' | 'Test Results' | 'TLS' | 'Timeline' | 'Redirects';

// A cell shows at most this much text: a nested document can be huge, the JSON view has it whole.
const TABLE_CELL_MAX_CHARS = 2000;

function DbResultTableView({
  columns,
  rows,
  rowCount,
  note,
}: {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  note?: string;
}) {
  return (
    <div className="p-3 flex flex-col gap-2">
      <div className="text-xs text-slate-500">
        Rows: <span className="text-slate-300 font-medium">{rowCount}</span>
        {note && <span className="ml-2 text-amber-400/90">{note}</span>}
      </div>
      {columns.length === 0 ? (
        <p className="text-slate-500 text-sm">No columns returned.</p>
      ) : (
        <div className="overflow-auto border border-slate-700 rounded">
          <table className="w-full text-xs">
            <thead className="bg-slate-800 text-slate-400 sticky top-0 z-10">
              <tr>
                {columns.map(col => (
                  <th key={col} className="text-left px-2 py-1.5 font-medium border-b border-slate-700 whitespace-nowrap">{col}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={Math.max(1, columns.length)} className="px-2 py-3 text-slate-500 text-center">No rows</td>
                </tr>
              ) : (
                rows.map((row, index) => (
                  <tr key={index} className="border-b border-slate-800">
                    {columns.map(col => {
                      const value = Object.hasOwn(row, col) ? row[col] : undefined;
                      // a field a document does not have stays empty, a null is shown
                      const full = value === undefined ? '' : value === null ? 'null' : (typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value)));
                      const text = full.length > TABLE_CELL_MAX_CHARS ? `${full.slice(0, TABLE_CELL_MAX_CHARS)}…` : full;
                      return (
                        <td key={col} className="px-2 py-1.5 text-slate-200 font-mono align-top break-all">{text}</td>
                      );
                    })}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Small non-cryptographic string hash (FNV-1a), only used to tell two responses apart. */
// Bodies above this size are identified by length + first and last EXPLAIN_HASH_EDGE chars, not hashed in full.
const EXPLAIN_HASH_FULL_BODY_MAX = 1024 * 1024;
const EXPLAIN_HASH_EDGE = 64 * 1024;

function hashString(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36);
}

function StatusBadge({ status }: { status: number }) {
  const color =
    status === 2200 ? 'bg-green-700 text-green-100' :
    status === 2400 ? 'bg-yellow-700 text-yellow-100' :
    status >= 500 ? 'bg-red-700 text-red-100' :
    status >= 400 ? 'bg-yellow-700 text-yellow-100' :
    status >= 300 ? 'bg-blue-700 text-blue-100' :
    status >= 200 ? 'bg-green-700 text-green-100' :
    'bg-slate-600 text-slate-300';
  return (
    <span className={`px-2 py-0.5 rounded text-xs font-bold ${color}`}>{status}</span>
  );
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ── Redirect Chain Inspector ────────────────────────────────────────────────────
function RedirectChainView({ chain, finalUrl, finalStatus }: { chain: RedirectHop[]; finalUrl?: string; finalStatus: number }) {
  const allHops = [
    ...chain,
    { url: finalUrl ?? '', status: finalStatus, isFinal: true },
  ];
  const statusColor = (s: number) =>
    s === 2200 ? 'bg-green-700 text-green-100' :
    s === 2400 ? 'bg-yellow-700 text-yellow-100' :
    s >= 500 ? 'bg-red-700 text-red-100' :
    s >= 400 ? 'bg-yellow-700 text-yellow-100' :
    s >= 300 ? 'bg-blue-700 text-blue-100' :
    s === 0 ? 'bg-red-700 text-red-100' :
    'bg-green-700 text-green-100';
  return (
    <div className="p-3 flex flex-col gap-0">
      {allHops.map((hop, i) => (
        <div key={i}>
          <div className="flex items-start gap-3 py-2">
            <div className="flex flex-col items-center pt-0.5">
              <span className={`px-1.5 py-0.5 rounded text-xs font-bold ${statusColor(hop.status)}`}>{hop.status}</span>
              {i < allHops.length - 1 && (
                <div className="w-px flex-1 bg-slate-600 my-1" style={{ minHeight: 12 }} />
              )}
            </div>
            <div className="flex-1 min-w-0">
              <p className={`text-xs font-mono break-all ${'isFinal' in hop && hop.isFinal ? 'text-slate-100 font-semibold' : 'text-slate-300'}`}>{hop.url}</p>
              {'responseTime' in hop && (
                <p className="text-xs text-slate-500 mt-0.5">{hop.responseTime} ms</p>
              )}
              {'isFinal' in hop && hop.isFinal && (
                hop.status === 0
                  ? <span className="inline-block mt-1 text-xs text-red-400 bg-red-900/30 px-1.5 py-0.5 rounded">Not reached</span>
                  : <span className="inline-block mt-1 text-xs text-green-400 bg-green-900/30 px-1.5 py-0.5 rounded">Final response</span>
              )}
              {'headers' in hop && hop.headers && 'location' in hop.headers && (
                <p className="text-xs text-slate-500 mt-0.5">Location: <span className="text-slate-400 font-mono">{hop.headers.location}</span></p>
              )}
              {'droppedHeaders' in hop && hop.droppedHeaders && hop.droppedHeaders.length > 0 && (
                <p className="text-xs text-amber-400 mt-0.5">Next hop is another site, not sent to it: <span className="font-mono">{hop.droppedHeaders.join(', ')}</span></p>
              )}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

// ── TLS Cert Viewer ────────────────────────────────────────────────────────
const SUBJECT_LABELS: Record<string, string> = { CN: 'Common Name', O: 'Organization', OU: 'Unit', C: 'Country', ST: 'State', L: 'Locality' };

function CertRow({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <tr className="border-b border-slate-800/50 last:border-0">
      <td className="py-1 pr-3 text-slate-400 text-xs font-medium w-28 align-top shrink-0">{label}</td>
      <td className={`py-1 text-slate-200 text-xs break-all ${mono ? 'font-mono' : ''}`}>{value || '—'}</td>
    </tr>
  );
}

function TlsCertViewer({ chain }: { chain: TlsCertInfo[] }) {
  const roleLabels = ['Leaf (end-entity)', 'Intermediate CA', 'Root CA'];
  function fmtSubject(subj: Record<string, string> | null) {
    if (!subj) return '—';
    return Object.entries(subj).map(([k, v]) => `${SUBJECT_LABELS[k] ?? k}=${v}`).join(', ');
  }
  return (
    <div className="p-3 flex flex-col gap-3 overflow-auto">
      {chain.map((cert, i) => (
        <div key={i} className="border border-slate-700 rounded">
          <div className="px-3 py-1.5 bg-slate-700/50 rounded-t border-b border-slate-700 flex items-center gap-2">
            <span className="text-xs font-bold text-orange-400">#{i + 1}</span>
            <span className="text-xs text-slate-300">{roleLabels[i] ?? 'CA'}</span>
          </div>
          <div className="p-2">
            <table className="w-full">
              <tbody>
                <CertRow label="Subject" value={fmtSubject(cert.subject)} mono />
                <CertRow label="Issuer" value={fmtSubject(cert.issuer)} mono />
                <CertRow label="Valid From" value={cert.validFrom ?? ''} />
                <CertRow label="Valid To" value={cert.validTo ?? ''} />
                {cert.subjectAltNames && <CertRow label="SANs" value={cert.subjectAltNames} mono />}
                {cert.fingerprint256 && <CertRow label="SHA-256" value={cert.fingerprint256} mono />}
                {cert.serialNumber && <CertRow label="Serial" value={cert.serialNumber} mono />}
                {cert.bits != null && <CertRow label="Key Size" value={`${cert.bits} bits`} />}
              </tbody>
            </table>
          </div>
        </div>
      ))}
    </div>
  );
}

// ── Network Timeline ────────────────────────────────────────────────────────
function NetworkTimeline({ timings }: { timings: NetworkTimings }) {
  const phases: { label: string; value: number; color: string; bar: string }[] = [
    { label: 'DNS',    value: timings.dns,    color: 'text-purple-400', bar: 'bg-purple-500' },
    { label: 'TCP',    value: timings.tcp,    color: 'text-blue-400',   bar: 'bg-blue-500'   },
    { label: 'TLS',    value: timings.tls,    color: 'text-amber-400',  bar: 'bg-amber-500'  },
    { label: 'Server', value: timings.server, color: 'text-green-400',  bar: 'bg-green-500'  },
  ].filter(p => p.value > 0);
  const total = timings.total || 1;
  let offset = 0;
  return (
    <div className="p-4 flex flex-col gap-4">
      {/* Composite waterfall bar */}
      <div className="flex h-4 rounded overflow-hidden w-full bg-slate-800">
        {phases.map(p => (
          <div
            key={p.label}
            className={`${p.bar} opacity-80 h-full`}
            style={{ width: `${(p.value / total) * 100}%` }}
            title={`${p.label}: ${p.value} ms`}
          />
        ))}
      </div>
      {/* Per-phase rows */}
      <div className="flex flex-col gap-1.5">
        {phases.map(p => {
          const pctW = `${(p.value / total) * 100}%`;
          const pctL = `${(offset / total) * 100}%`;
          const snap = offset;
          offset += p.value;
          return (
            <div key={p.label} className="flex items-center gap-3 text-xs">
              <span className={`w-2.5 h-2.5 rounded-sm shrink-0 ${p.bar}`} />
              <span className={`w-14 shrink-0 ${p.color}`}>{p.label}</span>
              <div className="flex-1 relative h-3.5 bg-slate-800 rounded overflow-hidden">
                <div
                  className={`absolute h-full ${p.bar} opacity-60`}
                  style={{ left: pctL, width: pctW }}
                />
              </div>
              <span className="text-slate-300 w-16 text-right font-mono tabular-nums">{p.value} ms</span>
            </div>
          );
        })}
        <div className="flex items-center gap-3 text-xs pt-2 mt-1 border-t border-slate-700">
          <span className="w-2.5 h-2.5 shrink-0" />
          <span className="w-14 text-slate-400 shrink-0">Total</span>
          <div className="flex-1" />
          <span className="text-slate-200 w-16 text-right font-mono font-bold tabular-nums">{timings.total} ms</span>
        </div>
      </div>
    </div>
  );
}

function TestResultRow({ result }: { result: TestResult }) {
  if (result.skipped) {
    return (
      <div className="flex items-start gap-2 py-1.5 px-2 rounded bg-slate-700/30">
        <span className="text-sm shrink-0 text-slate-500">~</span>
        <div className="flex-1 min-w-0">
          <p className="text-sm text-slate-500 italic">{result.name}</p>
        </div>
      </div>
    );
  }
  return (
    <div className={`flex items-start gap-2 py-1.5 px-2 rounded ${result.passed ? 'bg-green-900/20' : 'bg-red-900/20'}`}>
      <span className={`text-sm shrink-0 ${result.passed ? 'text-green-400' : 'text-red-400'}`}>
        {result.passed ? '✓' : '✗'}
      </span>
      <div className="flex-1 min-w-0">
        <p className={`text-sm ${result.passed ? 'text-green-200' : 'text-red-200'}`}>{result.name}</p>
        {!result.passed && result.error && (
          <p className="text-xs text-red-400 mt-0.5 font-mono break-all">{result.error}</p>
        )}
      </div>
    </div>
  );
}

function escapeRegex(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

type SearchOptions = {
  caseSensitive: boolean;
  regex: boolean;
};

function buildSearchRegex(query: string, options: SearchOptions): RegExp | null {
  if (!query.trim()) return null;
  const source = options.regex ? query : escapeRegex(query);
  const flags = `g${options.caseSensitive ? '' : 'i'}`;
  try {
    return new RegExp(source, flags);
  } catch {
    return null;
  }
}

function countSearchMatches(text: string, query: string, options: SearchOptions): number {
  const regex = buildSearchRegex(query, options);
  if (!regex) return 0;
  let count = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match[0].length === 0) {
      regex.lastIndex += 1;
      continue;
    }
    count += 1;
  }
  return count;
}

function highlightText(text: string, query: string, options: SearchOptions): React.ReactNode {
  if (!query.trim()) return text;
  const regex = buildSearchRegex(query, options);
  if (!regex) return text;

  const out: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (end === start) {
      regex.lastIndex += 1;
      continue;
    }
    if (start > lastIndex) out.push(text.slice(lastIndex, start));
    out.push(
      <mark key={`${start}-${end}-${out.length}`} className="search-match bg-yellow-500/30 text-yellow-200 rounded-sm not-italic">
        {text.slice(start, end)}
      </mark>
    );
    lastIndex = end;
  }

  if (out.length === 0) return text;
  if (lastIndex < text.length) out.push(text.slice(lastIndex));
  return out;
}

const LARGE_BODY_THRESHOLD = 512 * 1024; // 512 KB
const INITIAL_CHILD_LIMIT = 200;

// Signals for expand-all / collapse-all without prop drilling
const TreeSignalContext = createContext({ expandSignal: 0, collapseSignal: 0 });

type JsonNodeProps = {
  data: unknown;
  name?: string;
  depth: number;
  isLast: boolean;
  searchQuery?: string;
  searchOptions?: SearchOptions;
  path?: (string | number)[];
  onSaveToVar?: (path: (string | number)[], value: unknown, x: number, y: number) => void;
};

function JsonNode({ data, name, depth, isLast, searchQuery, searchOptions, path, onSaveToVar }: JsonNodeProps) {
  const [open, setOpen] = useState(true);
  const [visibleCount, setVisibleCount] = useState(INITIAL_CHILD_LIMIT);
  const { expandSignal, collapseSignal } = useContext(TreeSignalContext);
  // Expand all: open node AND reveal all paginated children.
  useEffect(() => { if (expandSignal > 0) { setOpen(true); setVisibleCount(Infinity); } }, [expandSignal]);
  useEffect(() => { if (collapseSignal > 0) setOpen(false); }, [collapseSignal]);
  const paddingLeft = depth * 16;
  const comma = !isLast ? <span className="text-slate-500">,</span> : null;
  const keyEl = name !== undefined
    ? <><span className="text-amber-300">"</span><span className="text-amber-300">{searchQuery && searchOptions ? highlightText(name, searchQuery, searchOptions) : name}</span><span className="text-amber-300">"</span><span className="text-slate-500">: </span></>
    : null;

  const leafCtx = onSaveToVar
    ? {
        onContextMenu: (e: React.MouseEvent) => {
          // some text is selected: leave the browser's own menu, so that it can be copied
          if (window.getSelection()?.toString()) return;
          e.preventDefault(); onSaveToVar(path ?? [], data, e.clientX, e.clientY); },
        title: 'Right-click for value actions',
      }
    : {};
  const leafCls = onSaveToVar ? ' cursor-context-menu hover:bg-slate-700/50 rounded' : '';

  if (data === null) {
    return <div style={{ paddingLeft }} className={`leading-5${leafCls}`} {...leafCtx}>{keyEl}<span className="text-rose-400 hover:bg-rose-400/15 rounded px-0.5">{searchQuery && searchOptions ? highlightText('null', searchQuery, searchOptions) : 'null'}</span>{comma}</div>;
  }
  if (typeof data === 'boolean') {
    return <div style={{ paddingLeft }} className={`leading-5${leafCls}`} {...leafCtx}>{keyEl}<span className="text-purple-400 hover:bg-purple-400/15 rounded px-0.5">{searchQuery && searchOptions ? highlightText(String(data), searchQuery, searchOptions) : String(data)}</span>{comma}</div>;
  }
  if (typeof data === 'number') {
    return <div style={{ paddingLeft }} className={`leading-5${leafCls}`} {...leafCtx}>{keyEl}<span className="text-sky-300 hover:bg-sky-300/15 rounded px-0.5">{searchQuery && searchOptions ? highlightText(String(data), searchQuery, searchOptions) : data}</span>{comma}</div>;
  }
  if (typeof data === 'string') {
    return (
      <div style={{ paddingLeft }} className={`leading-5 break-all${leafCls}`} {...leafCtx}>
        {keyEl}
        <span className="text-emerald-400 hover:bg-emerald-400/15 rounded px-0.5">
          &quot;{searchQuery && searchOptions ? highlightText(data, searchQuery, searchOptions) : data}&quot;
        </span>
        {comma}
      </div>
    );
  }

  if (Array.isArray(data)) {
    if (data.length === 0) {
      return <div style={{ paddingLeft }} className={`leading-5${leafCls}`} {...leafCtx}>{keyEl}<span className="text-slate-300">[]</span>{comma}</div>;
    }
    return (
      <>
        <div style={{ paddingLeft }} className={`flex items-center leading-5${leafCls}`} {...leafCtx}>
          <button
            onClick={() => setOpen(o => !o)}
            className="text-slate-500 hover:text-orange-400 w-3.5 shrink-0 text-center select-none"
            style={{ fontSize: 10 }}
          >
            {open ? '▾' : '▸'}
          </button>
          <span>
            {keyEl}
            <span className="text-slate-300">[</span>
            {!open && <><span className="mx-1 text-slate-500 text-xs italic cursor-pointer hover:text-slate-300" onClick={() => setOpen(true)}>{data.length} items</span><span className="text-slate-300">]</span>{comma}</>}
          </span>
        </div>
        {open && (
          <>
            {data.slice(0, visibleCount).map((item, i) => (
              <JsonNode key={i} data={item} depth={depth + 1} isLast={i === data.length - 1 && data.length <= visibleCount} searchQuery={searchQuery} searchOptions={searchOptions} path={[...(path ?? []), i]} onSaveToVar={onSaveToVar} />
            ))}
            {data.length > visibleCount && (
              <div style={{ paddingLeft: paddingLeft + 14 }} className="leading-5">
                <button onClick={() => setVisibleCount(c => c + INITIAL_CHILD_LIMIT)} className="text-xs text-slate-500 hover:text-orange-400 italic py-0.5">
                  … {data.length - visibleCount} more items
                </button>
              </div>
            )}
            <div style={{ paddingLeft: paddingLeft + 14 }} className="leading-5">
              <span className="text-slate-300">]</span>{comma}
            </div>
          </>
        )}
      </>
    );
  }

  if (typeof data === 'object') {
    const entries = Object.entries(data as Record<string, unknown>);
    if (entries.length === 0) {
      return <div style={{ paddingLeft }} className={`leading-5${leafCls}`} {...leafCtx}>{keyEl}<span className="text-slate-300">{'{}'}</span>{comma}</div>;
    }
    return (
      <>
        <div style={{ paddingLeft }} className={`flex items-center leading-5${leafCls}`} {...leafCtx}>
          <button
            onClick={() => setOpen(o => !o)}
            className="text-slate-500 hover:text-orange-400 w-3.5 shrink-0 text-center select-none"
            style={{ fontSize: 10 }}
          >
            {open ? '▾' : '▸'}
          </button>
          <span>
            {keyEl}
            <span className="text-slate-300">{'{'}</span>
            {!open && <><span className="mx-1 text-slate-500 text-xs italic cursor-pointer hover:text-slate-300" onClick={() => setOpen(true)}>{entries.length} keys</span><span className="text-slate-300">{'}'}</span>{comma}</>}
          </span>
        </div>
        {open && (
          <>
            {entries.slice(0, visibleCount).map(([k, v], i) => (
              <JsonNode key={k} data={v} name={k} depth={depth + 1} isLast={i === entries.length - 1 && entries.length <= visibleCount} searchQuery={searchQuery} searchOptions={searchOptions} path={[...(path ?? []), k]} onSaveToVar={onSaveToVar} />
            ))}
            {entries.length > visibleCount && (
              <div style={{ paddingLeft: paddingLeft + 14 }} className="leading-5">
                <button onClick={() => setVisibleCount(c => c + INITIAL_CHILD_LIMIT)} className="text-xs text-slate-500 hover:text-orange-400 italic py-0.5">
                  … {entries.length - visibleCount} more keys
                </button>
              </div>
            )}
            <div style={{ paddingLeft: paddingLeft + 14 }} className="leading-5">
              <span className="text-slate-300">{'}'}</span>{comma}
            </div>
          </>
        )}
      </>
    );
  }

  return null;
}

// ── XML tree ────────────────────────────────────────────────────────────────

interface XmlNodeProps {
  node: Element | Text | Node;
  depth: number;
}

function XmlNode({ node, depth }: XmlNodeProps) {
  const [open, setOpen] = useState(true);
  const { expandSignal, collapseSignal } = useContext(TreeSignalContext);
  useEffect(() => { if (expandSignal > 0) setOpen(true); }, [expandSignal]);
  useEffect(() => { if (collapseSignal > 0) setOpen(false); }, [collapseSignal]);
  const paddingLeft = depth * 16;

  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.textContent?.trim() ?? '';
    if (!text) return null;
    return (
      <div style={{ paddingLeft }} className="leading-5 text-emerald-400 break-all">
        {text}
      </div>
    );
  }

  if (node.nodeType !== Node.ELEMENT_NODE) return null;

  const el = node as Element;
  const tag = el.nodeName;
  const attrs = Array.from(el.attributes);
  const children = Array.from(el.childNodes).filter(n => {
    if (n.nodeType === Node.TEXT_NODE) return (n.textContent?.trim() ?? '') !== '';
    return n.nodeType === Node.ELEMENT_NODE;
  });

  const attrStr = attrs.map(a => (
    <span key={a.name}>
      {' '}
      <span className="text-sky-300">{a.name}</span>
      <span className="text-slate-500">="</span>
      <span className="text-amber-300">{a.value}</span>
      <span className="text-slate-500">"</span>
    </span>
  ));

  if (children.length === 0) {
    return (
      <div style={{ paddingLeft }} className="leading-5">
        <span className="text-slate-500">{'<'}</span>
        <span className="text-rose-400">{tag}</span>
        {attrStr}
        <span className="text-slate-500">{'/>'}</span>
      </div>
    );
  }

  const isSingleText = children.length === 1 && children[0].nodeType === Node.TEXT_NODE;
  if (isSingleText) {
    return (
      <div style={{ paddingLeft }} className="leading-5 break-all">
        <span className="text-slate-500">{'<'}</span>
        <span className="text-rose-400">{tag}</span>
        {attrStr}
        <span className="text-slate-500">{'>'}</span>
        <span className="text-emerald-400">{children[0].textContent?.trim()}</span>
        <span className="text-slate-500">{'</'}</span>
        <span className="text-rose-400">{tag}</span>
        <span className="text-slate-500">{'>'}</span>
      </div>
    );
  }

  return (
    <>
      <div style={{ paddingLeft }} className="flex items-center leading-5">
        <button
          onClick={() => setOpen(o => !o)}
          className="text-slate-500 hover:text-orange-400 w-3.5 shrink-0 text-center select-none"
          style={{ fontSize: 10 }}
        >
          {open ? '▾' : '▸'}
        </button>
        <span>
          <span className="text-slate-500">{'<'}</span>
          <span className="text-rose-400">{tag}</span>
          {attrStr}
          <span className="text-slate-500">{'>'}</span>
          {!open && (
            <>
              <span className="mx-1 text-slate-500 text-xs italic cursor-pointer hover:text-slate-300" onClick={() => setOpen(true)}>
                {children.length} {children.length === 1 ? 'child' : 'children'}
              </span>
              <span className="text-slate-500">{'</'}</span>
              <span className="text-rose-400">{tag}</span>
              <span className="text-slate-500">{'>'}</span>
            </>
          )}
        </span>
      </div>
      {open && (
        <>
          {children.map((child, i) => (
            <XmlNode key={i} node={child} depth={depth + 1} />
          ))}
          <div style={{ paddingLeft: paddingLeft + 14 }} className="leading-5">
            <span className="text-slate-500">{'</'}</span>
            <span className="text-rose-400">{tag}</span>
            <span className="text-slate-500">{'>'}</span>
          </div>
        </>
      )}
    </>
  );
}

function XmlTreeView({ body, expandSignal = 0, collapseSignal = 0 }: { body: string; expandSignal?: number; collapseSignal?: number }) {
  const [forceRender, setForceRender] = useState(false);
  const [prevBody, setPrevBody] = useState(body);
  if (prevBody !== body) {
    setPrevBody(body);
    if (forceRender) setForceRender(false);
  }
  const isLarge = !forceRender && body.length > LARGE_BODY_THRESHOLD;
  const doc = useMemo(
    () => isLarge ? null : new DOMParser().parseFromString(body, 'text/xml'),
    [body, isLarge],
  );

  if (isLarge) {
    return (
      <div className="p-6 flex flex-col items-center gap-3 text-center">
        <p className="text-slate-400 text-sm">Response is large ({formatSize(body.length)}) — rendering the full tree may be slow.</p>
        <button
          onClick={() => setForceRender(true)}
          className="px-3 py-1.5 text-xs rounded bg-orange-600 hover:bg-orange-500 text-white font-medium"
        >
          Render tree anyway
        </button>
        <p className="text-slate-600 text-xs">Tip: enable Raw mode for instant display.</p>
      </div>
    );
  }

  const parseErr = doc!.querySelector('parsererror');
  if (parseErr) {
    return (
      <pre className="p-3 text-sm font-mono text-slate-200 whitespace-pre-wrap break-all">
        {body}
      </pre>
    );
  }
  return (
    <TreeSignalContext.Provider value={{ expandSignal, collapseSignal }}>
      <div className="p-3 text-sm font-mono text-slate-200">
        <XmlNode node={doc!.documentElement} depth={0} />
      </div>
    </TreeSignalContext.Provider>
  );
}

function JsonTreeView({ body, searchQuery, searchOptions, onSaveToVar, expandSignal = 0, collapseSignal = 0 }: {
  body: string;
  searchQuery?: string;
  searchOptions?: SearchOptions;
  onSaveToVar?: (path: (string | number)[], value: unknown, x: number, y: number) => void;
  expandSignal?: number;
  collapseSignal?: number;
}) {
  const [forceRender, setForceRender] = useState(false);
  const [prevBody, setPrevBody] = useState(body);
  if (prevBody !== body) {
    setPrevBody(body);
    if (forceRender) setForceRender(false);
  }
  const isLarge = !forceRender && body.length > LARGE_BODY_THRESHOLD;
  const parsed = useMemo(() => {
    if (isLarge) return null;
    try { return { ok: true as const, value: JSON.parse(body) }; }
    catch { return { ok: false as const }; }
  }, [body, isLarge]);

  if (isLarge) {
    return (
      <div className="p-6 flex flex-col items-center gap-3 text-center">
        <p className="text-slate-400 text-sm">Response is large ({formatSize(body.length)}) — rendering the full tree may be slow.</p>
        <button
          onClick={() => setForceRender(true)}
          className="px-3 py-1.5 text-xs rounded bg-orange-600 hover:bg-orange-500 text-white font-medium"
        >
          Render tree anyway
        </button>
        <p className="text-slate-600 text-xs">Tip: enable Raw mode for instant display.</p>
      </div>
    );
  }

  // parsed is non-null here: isLarge is false so useMemo ran JSON.parse
  const result = parsed!;
  if (!result.ok) {
    return (
      <pre className="p-3 text-sm font-mono text-slate-200 whitespace-pre-wrap break-all">
        {searchQuery && searchOptions ? highlightText(body, searchQuery, searchOptions) : body}
      </pre>
    );
  }
  return (
    <TreeSignalContext.Provider value={{ expandSignal, collapseSignal }}>
      <div className="p-3 text-sm font-mono text-slate-200">
        <JsonNode data={result.value} depth={0} isLast={true} searchQuery={searchQuery} searchOptions={searchOptions} path={[]} onSaveToVar={onSaveToVar} />
      </div>
    </TreeSignalContext.Provider>
  );
}

// ── JSONPath evaluator ──────────────────────────────────────────────────────
/**
 * Wrapper around jsonpath-plus that maintains the error contract.
 * Returns a single value if one result, array if multiple, null if no matches.
 */
function applyJsonPath(root: unknown, expr: string): { value: unknown; error?: string } {
  const path = expr.trim();
  if (!path || path === '$') return { value: root };
  
  // Basic validation
  if (!path.startsWith('$')) return { value: undefined, error: 'Expression must start with $' };
  
  try {
    const result = JSONPath({ path, json: root as any }) as unknown[];
    if (result.length === 0) return { value: null };
    return { value: result.length === 1 ? result[0] : result };
  } catch (e) {
    return { value: undefined, error: String(e) };
  }
}
// ────────────────────────────────────────────────────────────────────────────

// ── HTML preview ────────────────────────────────────────────────────────────
function HtmlPreviewView({ body }: { body: string }) {
  return (
    <div className="flex flex-col w-full h-full">
      {isLightMode() && (
        <div className="shrink-0 px-3 py-1.5 text-xs text-amber-300 bg-slate-800 border-b border-slate-700" data-testid="html-preview-scripts-note">
          Scripts and files from other sites (styles, images, fonts) may not load in this preview of the web version, so the page can look incomplete.
        </div>
      )}
      <iframe
        srcDoc={body}
        sandbox="allow-scripts allow-forms"
        className="w-full flex-1 min-h-0 border-0 bg-white"
        title="HTML preview"
      />
    </div>
  );
}
// ─────────────────────────────────────────────────────────────────────────────

// ── Context-menu position helper ────────────────────────────────────────────
/** Clamp a context-menu so it stays inside the viewport. */
function clampMenuPosition(
  x: number,
  y: number,
  menuWidth = 180,
  menuHeight = 80,
): { left: number; top: number } {
  const margin = 4;
  const viewportWidth = Math.max(0, window.innerWidth);
  const viewportHeight = Math.max(0, window.innerHeight);
  const maxMenuWidth = Math.max(0, viewportWidth - margin * 2);
  const maxMenuHeight = Math.max(0, viewportHeight - margin * 2);
  const effectiveMenuWidth = Math.min(menuWidth, maxMenuWidth);
  const effectiveMenuHeight = Math.min(menuHeight, maxMenuHeight);
  const minLeft = Math.min(margin, Math.max(0, viewportWidth - effectiveMenuWidth));
  const minTop = Math.min(margin, Math.max(0, viewportHeight - effectiveMenuHeight));
  const maxLeft = Math.max(minLeft, viewportWidth - effectiveMenuWidth - margin);
  const maxTop = Math.max(minTop, viewportHeight - effectiveMenuHeight - margin);
  const left = Math.min(Math.max(x, minLeft), maxLeft);
  const top = Math.min(Math.max(y, minTop), maxTop);
  return { left, top };
}
// ────────────────────────────────────────────────────────────────────────────

export function applyJsonPathForTest(root: unknown, expr: string): { value: unknown; error?: string } {
  return applyJsonPath(root, expr);
}

export default function ResponseViewer() {
  const isMac = typeof navigator !== 'undefined' && navigator.platform.toUpperCase().startsWith('MAC');
  const { state, dispatch } = useApp();
  const [tab, setTab] = useState<RespTab>('Body');
  const [rawMode, setRawMode] = useState(false);
  const [dbBodyMode, setDbBodyMode] = useState<'table' | 'json'>('table');
  const [htmlViewMode, setHtmlViewMode] = useState<'source' | 'preview'>('source');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [searchUseRegex, setSearchUseRegex] = useState(false);
  const [matchIndex, setMatchIndex] = useState(0);
  const [copied, setCopied] = useState(false);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'canceled' | 'error'>('idle');
  const [expandSignal, setExpandSignal] = useState(0);
  const [collapseSignal, setCollapseSignal] = useState(0);
  const [jsonPathExpr, setJsonPathExpr] = useState('');
  const [jsonPathOpen, setJsonPathOpen] = useState(false);
  const [treeMatchCount, setTreeMatchCount] = useState(0);
  const [searchFallbackNotice, setSearchFallbackNotice] = useState<string | null>(null);
  const jsonPathInputRef = useRef<HTMLInputElement>(null);
  const [ctxMenu, setCtxMenu] = useState<{ left: number; top: number; path: (string | number)[]; value: unknown; tabId: string | null; collectionId: string | null } | null>(null);
  // an object or an array: the menu only offers the copies
  const ctxMenuIsNode = typeof ctxMenu?.value === 'object' && ctxMenu.value !== null;
  const [saveToVarTarget, setSaveToVarTarget] = useState<{ path: (string | number)[]; value: unknown; tabId: string | null; collectionId: string | null } | null>(null);
  const [testValueTarget, setTestValueTarget] = useState<{ path: (string | number)[]; value: unknown; tabId: string | null } | null>(null);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [updateVarTarget, setUpdateVarTarget] = useState<{ path: (string | number)[]; value: unknown; collectionId: string | null } | null>(null);

  const activeTabId = state.activeTabId;
  const activeCollectionId = state.activeRequest?.collectionId ?? null;

  const handleSaveToVar = useCallback((path: (string | number)[], value: unknown, x: number, y: number) => {
    setCtxMenu({ ...clampMenuPosition(x, y), path, value, tabId: activeTabId, collectionId: activeCollectionId });
  }, [activeTabId, activeCollectionId]);

  const copyBody = () => {
    if (!response) return;
    navigator.clipboard.writeText(response.body).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  const handleSaveToFile = async () => {
    if (!response || saveState === 'saving') return;
    setSaveState('saving');
    const filename = buildSuggestedFilename(response.headers, !!response.bodyBase64);
    const binaryBody = response.bodyBase64
      ? Uint8Array.from(atob(response.bodyBase64), char => char.charCodeAt(0))
      : response.body;
    const contentType = response.headers?.['content-type'] ?? response.headers?.['Content-Type'];
    const result = await saveResponseToFile(filename, binaryBody, contentType);
    if (!result.ok) {
      setSaveState('error');
    } else if (result.canceled) {
      setSaveState('canceled');
    } else {
      setSaveState('saved');
    }
    setTimeout(() => setSaveState('idle'), 2000);
  };
  const searchInputRef = useRef<HTMLInputElement>(null);
  const bodyContentRef = useRef<HTMLDivElement>(null);
  const autoSwitchedSigRef = useRef<string | null>(null);
  const lastResetKeyRef = useRef<string | null>(null);

  const { response, isLoading } = state;

  const activeTab = state.tabs.find(t => t.id === state.activeTabId) ?? null;
  const exampleCollection = activeTab ? state.collections.find(c => c._id === activeTab.collectionId) : undefined;
  const exampleBlocker = response ? exampleSaveBlocker(response) : null;
  const canSaveExample = !!(response && !response.error && activeTab?.item.id && exampleCollection
    && findItemInTree(exampleCollection.item, activeTab.item.id));
  const canSuggestTests = !!(response && !response.error && !response.isExample && (!response.protocol || response.protocol === 'http'));
  const savedTestScript = useMemo(() => {
    const exec = activeTab?.item.event?.find(e => e.listen === 'test')?.script.exec;
    return Array.isArray(exec) ? exec.join('\n') : typeof exec === 'string' ? exec : '';
  }, [activeTab?.item.event]);
  // Optional AI layer of the "Suggest tests" panel. Nothing is sent until the user clicks the button in the panel.
  const aiSettings = state.ai.settings;
  const aiAssist = useMemo<AiAssistProps | undefined>(() => {
    if (!activeTab || !response || !aiSettings.enabled) return undefined;
    const enabled = aiFeatureReady(aiSettings, 'assertSuggest');
    const item = activeTab.item;
    return {
      enabled,
      hint: enabled ? undefined : 'Turn on \u201cSuggest assertions from a response\u201d in Settings \u2192 AI to refine these suggestions with a model.',
      destination: aiSettings.baseUrl || (aiSettings.provider === 'anthropic' ? 'Anthropic' : AI_PROVIDER_DEFAULT_BASE[aiSettings.provider]),
      shapeOnly: aiSettings.sendResponseBodies === false,
      run: async (signal: AbortSignal) => {
        dispatch({ type: 'AI_REQUEST_START', payload: 'assertSuggest' });
        try {
          // The AI routes accept 2 MB of JSON: bound the body here and say so in the result.
          const { text: sentBody, truncated: bodyTruncated } = truncateForAi(response.bodyBase64 ? '' : response.body ?? '');
          const result = await aiSuggestAssertions({
            request: item.request,
            name: item.name,
            response: {
              status: response.status,
              statusText: response.statusText,
              headers: response.headers,
              // A binary payload has no text to analyse.
              body: sentBody,
              responseTime: response.responseTime,
            },
            existingTests: savedTestScript,
            secretValues: Array.from(buildAllSecretValues(state.environments, state.globalVariables, state.globalVariableMeta)),
          }, signal);
          dispatch({ type: 'AI_REQUEST_DONE', payload: 'assertSuggest' });
          return bodyTruncated ? { ...result, truncated: true } : result;
        } catch (err) {
          // A cancellation is not a failure: no error state.
          if (signal.aborted) {
            dispatch({ type: 'AI_REQUEST_DONE', payload: 'assertSuggest' });
            throw err;
          }
          const e = toAiApiError(err);
          dispatch({ type: 'AI_REQUEST_FAIL', payload: { feature: 'assertSuggest', code: e.code, message: e.message } });
          throw e;
        }
      },
    };
  }, [activeTab, response, aiSettings, savedTestScript, state.environments, state.globalVariables, state.globalVariableMeta, dispatch]);
  // "Explain with AI" for failed tests (feature flag `diagnose`). Nothing is sent until the user clicks.
  const isHttpResponse = !!(response && !response.isExample && (!response.protocol || response.protocol === 'http'));
  // Deterministic probable cause (no AI, no network): shown for error responses and, by id only, given to Explain as context.
  const localDiagnoses = useMemo(() => {
    if (!response || !isHttpResponse) return [];
    const sent = response as typeof response & { requestHeaders?: Record<string, string>; requestBody?: string };
    return diagnoseLocal({
      method: activeTab?.item.request?.method,
      url: response.resolvedUrl,
      requestHeaders: sent.requestHeaders,
      requestBody: sent.requestBody,
      status: response.status,
      error: response.error,
    });
  }, [response, isHttpResponse, activeTab?.item.request?.method]);
  const localDiagnosisIds = useMemo(() => localDiagnoses.map(d => d.id), [localDiagnoses]);
  // What "Explain" explains: the failed tests or, when there are none, the failed request itself (transport error, or an
  // HTTP error status with no test at all).
  const explainFailures = useMemo(() => {
    if (!response || !isHttpResponse) return [];
    const failedTests = response.testResults.filter(t => t.passed === false).map(t => ({ name: t.name, error: t.error }));
    if (failedTests.length) return failedTests;
    if (response.error || (response.status >= 400 && response.testResults.length === 0)) {
      return [{ name: 'Request failed', error: response.error ?? `HTTP ${response.status} ${response.statusText}` }];
    }
    return [];
  }, [response, isHttpResponse]);
  const explainReady = !!(response && isHttpResponse && explainFailures.length > 0 && aiFeatureReady(aiSettings, 'diagnose'));
  const explainSecrets = useMemo(
    () => (explainReady ? buildAllSecretValues(state.environments, state.globalVariables, state.globalVariableMeta) : new Set<string>()),
    [explainReady, state.environments, state.globalVariables, state.globalVariableMeta],
  );
  // The response object has no id or timestamp, so its identity is the tab plus a cheap hash of what the
  // explanation is about (status, timing, size, body content, headers, failed test names and messages). A new run
  // or another tab gives a new key, which remounts the panel (clearing its result and aborting a call in flight).
  const explainKey = useMemo(() => {
    if (!response) return 'none';
    const failedSig = response.testResults.filter(t => t.passed === false).map(t => `${t.name}\u0000${t.error ?? ''}`).join('\u0001');
    const body = typeof response.body === 'string' ? response.body : '';
    const bodySig = body.length > EXPLAIN_HASH_FULL_BODY_MAX
      ? `${body.length}|${body.slice(0, EXPLAIN_HASH_EDGE)}|${body.slice(-EXPLAIN_HASH_EDGE)}`
      : body;
    let headerSig = '';
    try { headerSig = JSON.stringify(response.headers ?? {}); } catch { /* unserializable headers: ignore */ }
    return `${activeTab?.id ?? ''}:${hashString(`${response.status}|${response.responseTime}|${response.size}|${body.length}|${hashString(bodySig)}|${hashString(headerSig)}|${failedSig}`)}`;
  }, [response, activeTab?.id]);
  const explainEvidence = useMemo(() => !explainReady ? undefined : ({
    failures: explainFailures,
    testScript: savedTestScript,
    localDiagnosis: localDiagnosisIds,
    variableNames: collectVariableMeta({
      environments: state.environments,
      activeEnvironmentId: state.activeEnvironmentId,
      globalVariables: state.globalVariables,
      globalVariableMeta: state.globalVariableMeta,
      collectionVariables: activeTab ? state.collectionVariables?.[activeTab.collectionId] : undefined,
      collection: exampleCollection,
    }).map(v => v.name),
  }), [explainReady, explainFailures, localDiagnosisIds, response, savedTestScript, activeTab, exampleCollection, state.environments, state.activeEnvironmentId, state.globalVariables, state.globalVariableMeta, state.collectionVariables]);
  const runExplain = useCallback(async (signal: AbortSignal) => {
    if (!activeTab || !response) throw new Error('No response to explain');
    dispatch({ type: 'AI_REQUEST_START', payload: 'diagnose' });
    try {
      const { text: sentBody, truncated: bodyTruncated } = truncateForAi(response.bodyBase64 ? '' : response.body ?? '');
      const variableNames = collectVariableMeta({
        environments: state.environments,
        activeEnvironmentId: state.activeEnvironmentId,
        globalVariables: state.globalVariables,
        globalVariableMeta: state.globalVariableMeta,
        collectionVariables: state.collectionVariables?.[activeTab.collectionId],
        collection: exampleCollection,
      }).map(v => v.name);
      const result = await aiExplainFailure({
        request: activeTab.item.request,
        name: activeTab.item.name,
        response: { status: response.status, statusText: response.statusText, headers: response.headers, body: sentBody, responseTime: response.responseTime },
        failures: explainFailures,
        testScript: savedTestScript,
        variableNames,
        ...(localDiagnosisIds.length ? { localDiagnosis: localDiagnosisIds } : {}),
        secretValues: Array.from(explainSecrets),
      }, signal);
      dispatch({ type: 'AI_REQUEST_DONE', payload: 'diagnose' });
      return bodyTruncated ? { ...result, truncated: true } : result;
    } catch (err) {
      if (signal.aborted) {
        dispatch({ type: 'AI_REQUEST_DONE', payload: 'diagnose' });
        throw err;
      }
      const e = toAiApiError(err);
      dispatch({ type: 'AI_REQUEST_FAIL', payload: { feature: 'diagnose', code: e.code, message: e.message } });
      throw e;
    }
  }, [activeTab, response, explainFailures, localDiagnosisIds, savedTestScript, exampleCollection, explainSecrets, state.environments, state.activeEnvironmentId, state.globalVariables, state.globalVariableMeta, state.collectionVariables, dispatch]);
  const [exampleSaved, setExampleSaved] = useState(false);
  const exampleSavedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (exampleSavedTimer.current) clearTimeout(exampleSavedTimer.current); }, []);

  const handleSaveAsExample = () => {
    if (!response || !activeTab?.item.id || !exampleCollection) return;
    const stored = findItemInTree(exampleCollection.item, activeTab.item.id);
    if (!stored) return;
    const example = buildExampleFromResponse(response, activeTab.item, generateId());
    const updated = addExampleToItem(stored, example);
    dispatch({ type: 'UPDATE_COLLECTION', payload: { ...exampleCollection, item: updateItemById(exampleCollection.item, activeTab.item.id, updated) } });
    dispatch({ type: 'UPDATE_TAB_ITEM', payload: { tabId: activeTab.id, item: { ...activeTab.item, response: updated.response } } });
    setExampleSaved(true);
    if (exampleSavedTimer.current) clearTimeout(exampleSavedTimer.current);
    exampleSavedTimer.current = setTimeout(() => setExampleSaved(false), 2000);
  };


  const availableTabs = useMemo<RespTab[]>(() => {
    const tabs: RespTab[] = ['Body', 'Headers', 'Test Results'];
    if (response?.redirectChain && response.redirectChain.length > 0) tabs.push('Redirects');
    if (response?.tlsCertChain && response.tlsCertChain.length > 0) tabs.push('TLS');
    if (response?.networkTimings) tabs.push('Timeline');
    return tabs;
  }, [response]);

  // Reset to Body if the current tab is no longer available
  useEffect(() => {
    if (!availableTabs.includes(tab)) setTab('Body');
  }, [availableTabs]);

  const jsonPathResult = useMemo(() => {
    if (!jsonPathExpr.trim() || !response) return null;
    try {
      const parsed = JSON.parse(response.body);
      return applyJsonPath(parsed, jsonPathExpr);
    } catch {
      return { value: undefined, error: 'Response is not valid JSON' };
    }
  }, [jsonPathExpr, response]);

  const isJson = useMemo(() => {
    if (!response) return false;
    try { JSON.parse(response.body); return true; } catch { return false; }
  }, [response]);

  const isXml = useMemo(() => {
    if (!response) return false;
    const ct = (response.headers?.['content-type'] ?? response.headers?.['Content-Type'] ?? '').toLowerCase();
    return ct.includes('xml') || ct.includes('soap');
  }, [response]);

  const isHtml = useMemo(() => {
    if (!response) return false;
    const ct = (response.headers?.['content-type'] ?? response.headers?.['Content-Type'] ?? '').toLowerCase();
    if (ct.includes('text/html') || ct.includes('application/xhtml+xml')) return true;
    // Fallback heuristic when Content-Type is absent
    const trimmed = response.body.trimStart().toLowerCase();
    return trimmed.startsWith('<!doctype html') || trimmed.startsWith('<html');
  }, [response]);

  const varEntries = useMemo<VarEntry[]>(() => {
    const entries: VarEntry[] = [];

    // Environment variables
    const activeEnv = state.environments?.find(e => e._id === state.activeEnvironmentId);
    if (activeEnv?.values) {
      activeEnv.values.forEach(v => {
        const strVal = String(v.value);
        entries.push({ name: v.key, currentValue: strVal, scope: 'environment' });
      });
    }

    // Collection variables
    if (activeCollectionId && state.collectionVariables?.[activeCollectionId]) {
      Object.entries(state.collectionVariables[activeCollectionId]).forEach(([name, val]) => {
        const strVal = typeof val === 'object' ? JSON.stringify(val) : String(val);
        entries.push({ name, currentValue: strVal, scope: 'collection' });
      });
    }

    // Global variables
    if (state.globalVariables) {
      Object.entries(state.globalVariables).forEach(([name, val]) => {
        const strVal = typeof val === 'object' ? JSON.stringify(val) : String(val);
        entries.push({ name, currentValue: strVal, scope: 'globals' });
      });
    }

    return entries;
  }, [state.environments, state.activeEnvironmentId, state.collectionVariables, activeCollectionId, state.globalVariables]);

  // SQL requests come with their table; the table of a MongoDB response is drawn from its JSON body, when it is one
  const sqlTable = response?.resultTable && Array.isArray(response.resultTable.columns) && Array.isArray(response.resultTable.rows) ? response.resultTable : null;
  // the switch is offered on a cheap look at the body; the JSON is parsed again only when the table is asked for
  const mongoCandidate = useMemo(() => {
    if (!response || sqlTable || response.protocol !== 'mongodb' || typeof response.body !== 'string') return false;
    const body = response.body.trim();
    return (body.startsWith('[') && body.endsWith(']') && body !== '[]') || (body.startsWith('{') && body.endsWith('}') && body !== '{}');
  }, [response, sqlTable]);
  const hasDbTable = sqlTable !== null || mongoCandidate;
  // MongoDB responses keep the JSON tree unless the user chose the table; the choice stays for the next responses
  const [noTableFor, setNoTableFor] = useState<typeof response>(null as unknown as typeof response);
  const mongoModeRef = useRef<'table' | 'json'>('json');
  const dbTable = useMemo(() => {
    if (sqlTable) return sqlTable;
    return mongoCandidate && dbBodyMode === 'table' && response ? mongoResultTable(response.body) : null;
  }, [sqlTable, mongoCandidate, dbBodyMode, response]);
  // the table, unless the body turned out not to hold documents: then the JSON stays
  const showDbTable = hasDbTable && dbBodyMode === 'table' && dbTable !== null;
  const chooseDbBodyMode = (mode: 'table' | 'json') => {
    if (!response?.resultTable) mongoModeRef.current = mode;
    setDbBodyMode(mode);
  };

  // One view list for all responses: Table (SQL, MongoDB), Tree / Raw (text), Source / Preview (HTML)
  const viewOptions: { value: string; label: string }[] = isHtml && !hasDbTable
    ? [{ value: 'source', label: 'Source' }, { value: 'preview', label: 'Preview' }]
    : [...(hasDbTable && noTableFor !== response ? [{ value: 'table', label: 'Table' }] : []), { value: 'tree', label: 'Tree' }, { value: 'raw', label: 'Raw' }];
  const viewValue = isHtml && !hasDbTable ? htmlViewMode : showDbTable ? 'table' : rawMode ? 'raw' : 'tree';
  const chooseView = (v: string) => {
    if (v === 'source' || v === 'preview') { setHtmlViewMode(v); return; }
    if (v === 'table') { chooseDbBodyMode('table'); return; }
    if (hasDbTable) chooseDbBodyMode('json');
    setRawMode(v === 'raw');
  };

  // a body that looked like documents but is not: no table, the JSON stays and the entry is withdrawn
  useEffect(() => {
    if (response && mongoCandidate && dbBodyMode === 'table' && mongoModeRef.current === 'table' && dbTable === null) {
      setNoTableFor(response);
      setDbBodyMode('json');
    }
  }, [response, mongoCandidate, dbBodyMode, dbTable]);

  // before paint: a response must not flash in the previous response's mode
  useLayoutEffect(() => {
    if (!response || !hasDbTable) return;
    setDbBodyMode(response.resultTable ? (response.resultView === 'json' ? 'json' : 'table') : mongoModeRef.current);
  }, [response, hasDbTable]);

  const totalMatches = useMemo(() => {
    if (!searchQuery.trim() || !response) return 0;
    return countSearchMatches(response.body, searchQuery, {
      caseSensitive: searchCaseSensitive,
      regex: searchUseRegex,
    });
  }, [searchQuery, response, searchCaseSensitive, searchUseRegex]);

  const isInvalidRegex = useMemo(() => {
    if (!searchUseRegex || !searchQuery.trim()) return false;
    return buildSearchRegex(searchQuery, {
      caseSensitive: searchCaseSensitive,
      regex: true,
    }) === null;
  }, [searchQuery, searchCaseSensitive, searchUseRegex]);

  // Reset match index when query changes
  useEffect(() => { setMatchIndex(0); }, [searchQuery, searchCaseSensitive, searchUseRegex]);

  // Reset auto-switch guard when search context changes.
  useEffect(() => {
    autoSwitchedSigRef.current = null;
  }, [searchQuery, response?.body, jsonPathExpr, searchCaseSensitive, searchUseRegex]);

  // Clear stale fallback notice when body/filter context changes.
  useEffect(() => {
    setSearchFallbackNotice(null);
  }, [response?.body, jsonPathExpr]);

  // When search is cleared, also clear the tree-visible match count.
  useEffect(() => {
    if (!searchQuery.trim()) {
      setTreeMatchCount(0);
      setSearchFallbackNotice(null);
    }
    if (isInvalidRegex || totalMatches === 0) {
      setTreeMatchCount(0);
    }
  }, [searchQuery, isInvalidRegex, totalMatches]);

  const isTreeViewActive = !rawMode && (isJson || isXml) && !showDbTable;

  // Derived: use tree-visible mark count in tree mode, raw body count in raw/fallback mode
  const displayMatchCount = isTreeViewActive ? treeMatchCount : totalMatches;

  // Reset expand/collapse signals when a new response arrives so newly-mounted
  // nodes inherit the default open state instead of the stale signal value.
  useEffect(() => { setExpandSignal(0); setCollapseSignal(0); }, [response?.body]);

  // Global hotkey: Cmd+F / Ctrl+F
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // a table has no search bar: leave the key to the browser instead of swallowing it
      if ((e.metaKey || e.ctrlKey) && e.key === 'f' && !showDbTable) {
        e.preventDefault();
        setTab('Body');
        setSearchOpen(true);
        const selected = window.getSelection()?.toString().trim();
        if (selected) {
          setSearchQuery(selected);
          setMatchIndex(0);
        }
        setTimeout(() => {
          if (searchInputRef.current) {
            searchInputRef.current.focus();
            searchInputRef.current.select();
          }
        }, 50);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [showDbTable]);

  // Reset search + raw/tree selection when changing request context
  // or when starting a fresh execution for the current request.
  useEffect(() => {
    const requestItemId = state.activeRequest?.item?.id ?? '';
    const resetKey = `${activeTabId ?? ''}::${requestItemId}::${isLoading ? 'loading' : 'idle'}`;
    if (lastResetKeyRef.current === resetKey) return;
    lastResetKeyRef.current = resetKey;

    setSearchOpen(false);
    setSearchQuery('');
    setSearchCaseSensitive(false);
    setSearchUseRegex(false);
    setMatchIndex(0);
    setTreeMatchCount(0);
    setSearchFallbackNotice(null);
    autoSwitchedSigRef.current = null;
    setRawMode(false);
    setHtmlViewMode('source');
  }, [activeTabId, state.activeRequest?.item?.id, isLoading]);

  // Scroll to current match after render; auto-switch to Raw when tree shows fewer matches than raw body
  useLayoutEffect(() => {
    if (!bodyContentRef.current || !searchQuery.trim() || totalMatches === 0) return;
    const marks = bodyContentRef.current.querySelectorAll<HTMLElement>('mark.search-match');
    // In tree mode: track how many marks are actually rendered and auto-switch to Raw
    // when the raw body contains more occurrences than the tree can display.
    if (isTreeViewActive) {
      setTreeMatchCount(marks.length);
      if (marks.length < totalMatches) {
        const sig = `${response?.body.length ?? 0}::${searchQuery}::${jsonPathExpr}::${searchCaseSensitive ? '1' : '0'}::${searchUseRegex ? '1' : '0'}`;
        if (autoSwitchedSigRef.current !== sig) {
          autoSwitchedSigRef.current = sig;
          setRawMode(true);
          setSearchFallbackNotice(
            `Switched to Raw mode — ${totalMatches} match${totalMatches !== 1 ? 'es' : ''} in Raw vs ${marks.length} in Tree.`
          );
          return;
        }
      }
    }
    if (marks.length === 0) return;
    const cur = matchIndex % marks.length;
    marks.forEach((m, i) => {
      if (i === cur) {
        m.style.backgroundColor = 'rgba(234,179,8,0.6)';
        m.style.outline = '1px solid rgba(234,179,8,0.9)';
        m.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      } else {
        m.style.backgroundColor = '';
        m.style.outline = '';
      }
    });
  }, [matchIndex, searchQuery, totalMatches, isTreeViewActive, response, jsonPathExpr, searchCaseSensitive, searchUseRegex]);

  const closeSearch = () => { setSearchOpen(false); setSearchQuery(''); setMatchIndex(0); };

  const navigateSearch = useCallback((direction: 'prev' | 'next') => {
    if (displayMatchCount === 0) return;
    // In tree mode, make sure folded branches are visible before navigating.
    if (isTreeViewActive) {
      setCollapseSignal(0);
      setExpandSignal(n => n + 1);
    }
    setMatchIndex(i => (
      direction === 'prev'
        ? (i - 1 + displayMatchCount) % displayMatchCount
        : (i + 1) % displayMatchCount
    ));
  }, [displayMatchCount, isTreeViewActive]);

  const handleSearchKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      closeSearch();
    } else if (e.key === 'Enter' && displayMatchCount > 0) {
      if (e.shiftKey) {
        navigateSearch('prev');
      } else {
        navigateSearch('next');
      }
    }
  };

  if (isLoading) {
    return (
      <div className="h-full min-h-0 flex items-center justify-center border-t border-slate-700 bg-slate-900">
        <div className="text-slate-400 text-sm flex items-center gap-2">
          <span className="animate-pulse">⏳</span> Sending request...
        </div>
      </div>
    );
  }

  if (!response) {
    const mod = isMac ? '⌘' : 'Ctrl';
    const shortcuts = [
      { keys: [mod, '↵'],  label: 'Send request'  },
      { keys: [mod, 'S'],  label: 'Save request'  },
      { keys: [mod, 'L'],  label: 'Focus URL bar' },
      { keys: [mod, 'N'],  label: 'New request'   },
    ];
    return (
      <div className="h-full min-h-0 flex items-center justify-center border-t border-slate-700 bg-slate-900">
        <div className="flex flex-col items-center gap-4">
          <p className="text-slate-600 text-xs uppercase tracking-widest">Keyboard shortcuts</p>
          <div className="flex flex-col gap-2">
            {shortcuts.map(({ keys, label }) => (
              <div key={label} className="flex items-center justify-between gap-6">
                <div className="flex items-center gap-1">
                  {keys.map((k, i) => (
                    <kbd
                      key={i}
                      className="inline-flex items-center justify-center min-w-[28px] h-6 px-1.5 bg-slate-800 border border-slate-700 rounded text-[11px] font-mono text-slate-400 leading-none"
                    >
                      {k}
                    </kbd>
                  ))}
                </div>
                <span className="text-slate-500 text-xs">{label}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  const passed = response.testResults.filter(t => t.passed === true).length;
  const skipped = response.testResults.filter(t => t.skipped).length;
  const failed = response.testResults.filter(t => t.passed === false).length;
  const countable = response.testResults.length - skipped;

  return (
    <div className="h-full min-h-0 border-t border-slate-700 bg-slate-900 flex flex-col">
      <BlockedDomainsNotice hosts={response.blockedHosts ?? []} collectionId={activeTab?.collectionId} />
      <UntrustedCertificateNotice hosts={response.untrustedHosts ?? []} />
      {/* Response status bar */}
      <div className="flex items-center gap-4 px-3 py-2 border-b border-slate-700 shrink-0">
        {response.error ? (
          <span className="text-red-400 text-sm font-medium">⚠ {response.error}</span>
        ) : (
          <>
            <StatusBadge status={response.status} />
            <span className="text-slate-400 text-xs">{response.statusText}</span>
            <span className="text-slate-500 text-xs">{response.responseTime} ms</span>
            <span className="text-slate-500 text-xs">{formatSize(response.size)}</span>
            <SchemaBadge response={response} />
          </>
        )}
        {/* Test summary badge */}
        {response.testResults.length > 0 && (
          <span className={`ml-auto text-xs px-2 py-0.5 rounded font-medium ${
            failed > 0 ? 'bg-red-800 text-red-200' : 'bg-green-800 text-green-200'
          }`}>
            Tests: {passed}/{countable} passed{skipped > 0 ? ` (${skipped} skipped)` : ''}
          </span>
        )}
      </div>

      {(localDiagnoses.length > 0 || (explainReady && failed === 0)) && (
        <div className="px-3 py-2 border-b border-slate-700 bg-slate-800/40 shrink-0 space-y-1.5" data-testid="local-diagnosis">
          {localDiagnoses.length > 0 && (
            <>
              <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide">Probable cause</div>
              <ul className="space-y-1">
                {localDiagnoses.map(d => (
                  <li key={d.id} className="text-xs" data-testid={`local-diagnosis-${d.id}`}>
                    <span className="text-slate-200 font-medium">{d.title}</span>
                    <span className="block text-[11px] text-slate-400 break-words">{d.detail}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
          {explainReady && failed === 0 && (
            <ExplainFailurePanel
              key={explainKey}
              previewEvidence={explainEvidence}
              destination={aiSettings.baseUrl || (aiSettings.provider === 'anthropic' ? 'Anthropic' : AI_PROVIDER_DEFAULT_BASE[aiSettings.provider])}
              shapeOnly={aiSettings.sendResponseBodies === false}
              secrets={explainSecrets}
              run={runExplain}
            />
          )}
        </div>
      )}

      {/* Tabs */}
      {/* Wraps: on a phone the Tree/Raw, copy, download and search tools drop to a second line instead of being cut off. */}
      <div className="flex flex-wrap border-b border-slate-700 shrink-0">
        {availableTabs.map(t => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`px-4 py-2 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
              tab === t
                ? 'text-orange-400 border-b-2 border-orange-400 -mb-px'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            {t === 'Test Results'
              ? `Tests ${response.testResults.length > 0 ? `(${passed}/${countable}${skipped > 0 ? ` +${skipped}` : ''})` : ''}`
              : t}
          </button>
        ))}
        {tab === 'Body' && (
          <div className="ml-auto flex flex-wrap items-center justify-end gap-x-2 gap-y-1 pr-3 py-1 min-w-0 max-w-full self-center">
            <button
              onClick={copyBody}
              className={`text-xs px-1.5 py-0.5 rounded transition-colors ${
                copied ? 'text-green-400' : 'text-slate-500 hover:text-slate-300'
              }`}
              title={copied ? 'Copied!' : 'Copy response body'}
            >
              {copied ? '✓' : '⧉'}
            </button>
            {canSaveExample && (
              <button
                onClick={handleSaveAsExample}
                disabled={!!exampleBlocker}
                className={`text-xs px-1.5 py-0.5 rounded transition-colors disabled:opacity-30 disabled:cursor-not-allowed ${exampleSaved ? 'text-green-400' : 'text-slate-500 hover:text-slate-300'}`}
                title={exampleBlocker ? exampleBlocker : exampleSaved ? 'Example saved! Rename it from the collection tree' : 'Save response as example'}
              >
                {exampleSaved ? '✓' : (
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline' }}>
                    <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/>
                  </svg>
                )}
              </button>
            )}
            {canSuggestTests && (
              <button
                onClick={() => setSuggestOpen(true)}
                className="text-xs px-1.5 py-0.5 rounded transition-colors text-slate-500 hover:text-slate-300"
                title="Suggest tests from this response"
                aria-label="Suggest tests"
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline' }}>
                  <path d="M9 11l3 3L22 4" />
                  <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
                </svg>
              </button>
            )}
            <button
              onClick={handleSaveToFile}
              disabled={saveState === 'saving'}
              className={`text-xs px-1.5 py-0.5 rounded transition-colors disabled:opacity-30 disabled:cursor-not-allowed ${
                saveState === 'saved' ? 'text-green-400' :
                saveState === 'error' ? 'text-red-400' :
                'text-slate-500 hover:text-slate-300'
              }`}
              title={
                saveState === 'saved' ? 'Saved!' :
                saveState === 'error' ? 'Save failed' :
                saveState === 'saving' ? 'Saving…' :
                'Save response to file'
              }
            >
              {saveState === 'saved' ? (
                '✓'
              ) : saveState === 'error' ? (
                '✗'
              ) : (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline' }}>
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                  <polyline points="7 10 12 15 17 10"/>
                  <line x1="12" y1="15" x2="12" y2="3"/>
                </svg>
              )}
            </button>
            {!rawMode && (isJson || isXml) && !showDbTable && (
              <>
                <button
                  onClick={() => setExpandSignal(n => n + 1)}
                  className={`text-xs px-1.5 py-0.5 rounded transition-colors text-slate-500 hover:text-slate-300`}
                  title="Expand all"
                >⊞</button>
                <button
                  onClick={() => setCollapseSignal(n => n + 1)}
                  className={`text-xs px-1.5 py-0.5 rounded transition-colors text-slate-500 hover:text-slate-300`}
                  title="Collapse all"
                >⊟</button>
              </>
            )}
            {isJson && !showDbTable && (
              <button
                onClick={() => { setJsonPathOpen(o => !o); if (!jsonPathOpen) setTimeout(() => jsonPathInputRef.current?.focus(), 50); }}
                className={`text-xs px-1.5 py-0.5 rounded transition-colors font-mono ${
                  jsonPathOpen || jsonPathExpr ? 'text-orange-400 bg-orange-500/10' : 'text-slate-500 hover:text-slate-300'
                }`}
                title="Filter by JSONPath"
              >
                $.…
              </button>
            )}
            {!(isHtml && htmlViewMode === 'preview') && !showDbTable && (
              <button
                onClick={() => { setSearchOpen(o => !o); if (!searchOpen) setTimeout(() => searchInputRef.current?.focus(), 50); }}
                className={`text-xs px-1.5 py-0.5 rounded transition-colors ${
                  searchOpen ? 'text-orange-400 bg-orange-500/10' : 'text-slate-500 hover:text-slate-300'
                }`}
                title="Search in body (⌘F)"
              >
                <IconSearch className="w-3.5 h-3.5" />
              </button>
            )}
            {/* One list for every kind of response, always the last control on the right */}
            <select
              aria-label="Response view"
              title="Response view"
              value={viewValue}
              onChange={e => chooseView(e.target.value)}
              className="min-w-[5rem] text-xs bg-slate-800 text-slate-200 border border-slate-600 rounded px-1 py-0.5 outline-none focus:border-orange-500"
            >
              {viewOptions.map(o => <option key={o.value} value={o.value} title={o.value === 'preview' ? 'Render as webpage (scripts sandboxed)' : undefined}>{o.label}</option>)}
            </select>
          </div>
        )}
      </div>

      {/* JSONPath filter bar */}
      {tab === 'Body' && !showDbTable && jsonPathOpen && (
        <div className="flex items-center gap-2 px-3 py-1.5 border-b border-slate-700 bg-slate-800/80 shrink-0">
          <span className="text-xs text-slate-500 font-mono shrink-0">$.</span>
          <input
            ref={jsonPathInputRef}
            type="text"
            value={jsonPathExpr}
            onChange={e => setJsonPathExpr(e.target.value)}
            onKeyDown={e => e.key === 'Escape' && setJsonPathOpen(false)}
            placeholder="e.g. $.data[0].name  or  $..email  or  $.items[*]"
            className="flex-1 bg-slate-700 text-slate-200 text-xs px-2 py-1 rounded outline-none border border-slate-600 focus:border-orange-500 placeholder-slate-500 font-mono"
          />
          {jsonPathExpr.trim() && jsonPathResult && (
            <span className={`text-xs whitespace-nowrap ${
              jsonPathResult.error ? 'text-red-400' : 'text-slate-400'
            }`}>
              {jsonPathResult.error
                ? 'Error'
                : Array.isArray(jsonPathResult.value)
                  ? `${(jsonPathResult.value as unknown[]).length} result(s)`
                  : '1 result'}
            </span>
          )}
          {jsonPathExpr && (
            <button
              onClick={() => setJsonPathExpr('')}
              className="text-slate-500 hover:text-slate-200 px-1 text-sm"
              title="Clear filter"
            >✕</button>
          )}
          <button
            onClick={() => { setJsonPathOpen(false); }}
            className="text-slate-500 hover:text-slate-200 px-1 text-xs"
            title="Close"
          >✕</button>
        </div>
      )}

      {/* Search bar */}
      {tab === 'Body' && !showDbTable && searchOpen && !(isHtml && htmlViewMode === 'preview') && (
        <div className="flex items-center gap-2 px-3 py-1.5 border-b border-slate-700 bg-slate-800/80 shrink-0">
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={e => {
              setSearchFallbackNotice(null);
              setSearchQuery(e.target.value);
            }}
            onKeyDown={handleSearchKey}
            placeholder="Search in body… (Enter ↓  Shift+Enter ↑  Esc close)"
            className="flex-1 bg-slate-700 text-slate-200 text-xs px-2 py-1 rounded outline-none border border-slate-600 focus:border-orange-500 placeholder-slate-500"
          />
          <button
            onClick={() => {
              setSearchFallbackNotice(null);
              setSearchCaseSensitive(v => !v);
            }}
            className={`text-[11px] px-1.5 py-0.5 rounded border transition-colors font-semibold ${
              searchCaseSensitive
                ? 'border-orange-500 bg-orange-500/15 text-orange-300'
                : 'border-slate-600 text-slate-400 hover:text-slate-200'
            }`}
            title="Case sensitive"
          >Aa</button>
          <button
            onClick={() => {
              setSearchFallbackNotice(null);
              setSearchUseRegex(v => !v);
            }}
            className={`text-[11px] px-1.5 py-0.5 rounded border transition-colors font-semibold ${
              searchUseRegex
                ? 'border-orange-500 bg-orange-500/15 text-orange-300'
                : 'border-slate-600 text-slate-400 hover:text-slate-200'
            }`}
            title="Use regular expression"
          >.*</button>
          {searchQuery.trim() && (
            <span className={`text-xs whitespace-nowrap ${
              isInvalidRegex || displayMatchCount === 0 ? 'text-red-400' : 'text-slate-400'
            }`}>
              {isInvalidRegex ? 'Invalid regex' : (displayMatchCount === 0 ? 'No matches' : `${matchIndex + 1} / ${displayMatchCount}`)}
            </span>
          )}
          <button
            onClick={() => navigateSearch('prev')}
            disabled={isInvalidRegex || displayMatchCount === 0}
            className="text-slate-400 hover:text-slate-200 disabled:opacity-30 px-1 text-sm"
            title="Previous match (Shift+Enter)"
          >↑</button>
          <button
            onClick={() => navigateSearch('next')}
            disabled={isInvalidRegex || displayMatchCount === 0}
            className="text-slate-400 hover:text-slate-200 disabled:opacity-30 px-1 text-sm"
            title="Next match (Enter)"
          >↓</button>
          <button
            onClick={closeSearch}
            className="text-slate-500 hover:text-slate-200 px-1 text-sm"
            title="Close (Esc)"
          >✕</button>
        </div>
      )}

      {/* Search fallback notice */}
      {searchFallbackNotice && tab === 'Body' && (
        <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-amber-700/50 bg-amber-900/20 shrink-0">
          <span className="text-xs text-amber-300">{searchFallbackNotice}</span>
          <div className="flex items-center gap-1 shrink-0">
            <button
              onClick={() => { setRawMode(false); setSearchFallbackNotice(null); }}
              className="text-xs text-amber-400 hover:text-amber-200 underline"
              title="Switch back to Tree mode (may show fewer matches)"
            >Back to Tree</button>
            <button
              onClick={() => setSearchFallbackNotice(null)}
              className="text-amber-500 hover:text-amber-200 px-1 text-sm"
              title="Dismiss"
            >✕</button>
          </div>
        </div>
      )}

      {/* Content */}
      <div ref={bodyContentRef} className={`flex-1 ${isHtml && htmlViewMode === 'preview' && !rawMode ? 'overflow-hidden' : 'overflow-auto'}`}>
        {tab === 'Body' && (() => {
          if (showDbTable) {
            return (
              <DbResultTableView
                columns={dbTable?.columns || []}
                rows={dbTable?.rows || []}
                rowCount={dbTable?.rowCount || 0}
                note={'note' in (dbTable || {}) ? (dbTable as { note?: string }).note : undefined}
              />
            );
          }

          // JSONPath active and has a result
          if (jsonPathExpr.trim() && jsonPathResult) {
            if (jsonPathResult.error) {
              return <p className="p-4 text-sm text-red-400 font-mono">{jsonPathResult.error}</p>;
            }
            const serialized = JSON.stringify(jsonPathResult.value, null, 2) ?? 'null';
            return rawMode ? (
              <pre className="p-3 text-sm font-mono text-slate-200 whitespace-pre-wrap break-all">
                {searchQuery.trim() ? highlightText(serialized, searchQuery, { caseSensitive: searchCaseSensitive, regex: searchUseRegex }) : serialized}
              </pre>
            ) : (
              <JsonTreeView body={serialized} searchQuery={searchQuery.trim() ? searchQuery : undefined} searchOptions={{ caseSensitive: searchCaseSensitive, regex: searchUseRegex }} expandSignal={expandSignal} collapseSignal={collapseSignal} />
            );
          }
          if (isHtml && htmlViewMode === 'preview' && !rawMode) {
            return <HtmlPreviewView body={response.body} />;
          }
          return rawMode ? (
            <pre className="p-3 text-sm font-mono text-slate-200 whitespace-pre-wrap break-all">
              {searchQuery.trim() ? highlightText(response.body, searchQuery, { caseSensitive: searchCaseSensitive, regex: searchUseRegex }) : response.body}
            </pre>
          ) : isXml ? (
            <XmlTreeView body={response.body} expandSignal={expandSignal} collapseSignal={collapseSignal} />
          ) : (
            <JsonTreeView body={response.body} searchQuery={searchQuery.trim() ? searchQuery : undefined} searchOptions={{ caseSensitive: searchCaseSensitive, regex: searchUseRegex }} onSaveToVar={handleSaveToVar} expandSignal={expandSignal} collapseSignal={collapseSignal} />
          );
        })()}

        {tab === 'Headers' && (
          <div className="p-3">
            {Object.entries(response.headers).length === 0 ? (
              <p className="text-slate-500 text-sm">No headers</p>
            ) : (
              <table className="w-full text-sm">
                <tbody>
                  {Object.entries(response.headers).map(([k, v]) => (
                    <tr key={k} className="border-b border-slate-800">
                      <td className="py-1 pr-4 text-slate-400 font-medium w-1/3">{k}</td>
                      <td className="py-1 text-slate-200 font-mono break-all">{v}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}

        {tab === 'Test Results' && (
          <div className="p-3 flex flex-col gap-1">
            {explainReady && failed > 0 && (
              <div className="mb-2">
                <ExplainFailurePanel
                  key={explainKey}
                  previewEvidence={explainEvidence}
                  destination={aiSettings.baseUrl || (aiSettings.provider === 'anthropic' ? 'Anthropic' : AI_PROVIDER_DEFAULT_BASE[aiSettings.provider])}
                  shapeOnly={aiSettings.sendResponseBodies === false}
                  secrets={explainSecrets}
                  run={runExplain}
                />
              </div>
            )}
            {response.testResults.length === 0 ? (
              <p className="text-slate-500 text-sm">No tests ran. Add test scripts in the Tests tab.</p>
            ) : (
              response.testResults.map((r, i) => <TestResultRow key={i} result={r} />)
            )}
          </div>
        )}

        {tab === 'Redirects' && response.redirectChain && response.redirectChain.length > 0 && (
          <RedirectChainView chain={response.redirectChain} finalUrl={response.resolvedUrl} finalStatus={response.status} />
        )}

        {tab === 'TLS' && response.tlsCertChain && response.tlsCertChain.length > 0 && (
          <TlsCertViewer chain={response.tlsCertChain} />
        )}

        {tab === 'Timeline' && response.networkTimings && (
          <NetworkTimeline timings={response.networkTimings} />
        )}
      </div>

      {/* Context menu: actions for a response value */}
      {ctxMenu && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setCtxMenu(null)} />
          <div
            className="fixed z-50 bg-slate-800 border border-slate-600 rounded shadow-xl text-xs py-1"
            style={{ left: ctxMenu.left, top: ctxMenu.top }}
          >
            {!ctxMenuIsNode && (
              <>
              <button
                className="block w-full text-left px-4 py-2 text-slate-200 hover:bg-slate-700 transition-colors whitespace-nowrap"
                onClick={() => {
                  setSaveToVarTarget({ path: ctxMenu.path, value: ctxMenu.value, tabId: ctxMenu.tabId, collectionId: ctxMenu.collectionId });
                  setCtxMenu(null);
                }}
              >
                Save as variable…
              </button>
              <button
                className="block w-full text-left px-4 py-2 text-slate-200 hover:bg-slate-700 transition-colors whitespace-nowrap"
                onClick={() => {
                  setTestValueTarget({ path: ctxMenu.path, value: ctxMenu.value, tabId: ctxMenu.tabId });
                  setCtxMenu(null);
                }}
              >
                Test this value…
              </button>
              <button
                className="block w-full text-left px-4 py-2 text-slate-200 hover:bg-slate-700 transition-colors whitespace-nowrap"
                onClick={() => {
                  setUpdateVarTarget({ path: ctxMenu.path, value: ctxMenu.value, collectionId: ctxMenu.collectionId });
                  setCtxMenu(null);
                }}
              >
                Update existing variable…
              </button>
              <div className="my-1 border-t border-slate-700" role="separator" />
              </>
            )}
            <button
              className="block w-full text-left px-4 py-2 text-slate-200 hover:bg-slate-700 transition-colors whitespace-nowrap"
              onClick={() => {
                void navigator.clipboard.writeText(formatValueForCopy(ctxMenu.value));
                setCtxMenu(null);
              }}
            >
              Copy value
            </button>
            {getFieldName(ctxMenu.path) !== null && (
              <button
                className="block w-full text-left px-4 py-2 text-slate-200 hover:bg-slate-700 transition-colors whitespace-nowrap"
                onClick={() => {
                  const text = formatFieldForCopy(ctxMenu.path, ctxMenu.value);
                  if (text !== null) void navigator.clipboard.writeText(text);
                  setCtxMenu(null);
                }}
              >
                Copy field and value
              </button>
            )}
          </div>
        </>
      )}

      {/* Save-to-variable modal */}
      {saveToVarTarget && (
        <SaveToVarModal
          path={saveToVarTarget.path}
          value={saveToVarTarget.value}
          collectionId={saveToVarTarget.collectionId}
          onConfirm={(varName, scope) => {
            const snippet = buildSaveToVarSnippet(varName, scope, saveToVarTarget.path);
            document.dispatchEvent(
              new CustomEvent<InjectTestSnippetDetail>(INJECT_TEST_SNIPPET, { detail: { snippet, tabId: saveToVarTarget.tabId } })
            );
            setSaveToVarTarget(null);
          }}
          onClose={() => setSaveToVarTarget(null)}
        />
      )}

      {suggestOpen && response && (
        <AssertionSuggestPanel
          response={response}
          tabId={activeTabId}
          existingScript={savedTestScript}
          aiAssist={aiAssist}
          onClose={() => setSuggestOpen(false)}
        />
      )}

      {testValueTarget && (
        <TestValueModal
          path={testValueTarget.path}
          value={testValueTarget.value}
          tabId={testValueTarget.tabId}
          onClose={() => setTestValueTarget(null)}
        />
      )}

      {updateVarTarget && (
        <UpdateVarModal
          path={updateVarTarget.path}
          value={updateVarTarget.value}
          entries={varEntries}
          onConfirm={(name, scope) => {
            // Convert value to string
            const strVal = typeof updateVarTarget.value === 'object' 
              ? JSON.stringify(updateVarTarget.value) 
              : String(updateVarTarget.value);

            if (scope === 'environment') {
              dispatch({ type: 'UPDATE_ACTIVE_ENV_VARS', payload: { [name]: strVal } });
            } else if (scope === 'collection') {
              dispatch({
                type: 'UPDATE_COLLECTION_VARS',
                payload: { collectionId: updateVarTarget.collectionId!, vars: { [name]: strVal } }
              });
            } else if (scope === 'globals') {
              dispatch({ type: 'UPDATE_GLOBAL_VARS', payload: { [name]: strVal } });
            }

            setUpdateVarTarget(null);
          }}
          onClose={() => setUpdateVarTarget(null)}
        />
      )}
    </div>
  );
}
