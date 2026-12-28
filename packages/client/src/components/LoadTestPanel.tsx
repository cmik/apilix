import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../store';
import UntrustedCertificateNotice from './UntrustedCertificateNotice';
import { runLoadStream, stopLoad, LoadRefusal } from '../api';
import { applyInheritedAuth } from '../utils/treeHelpers';
import ConfirmModal from './ConfirmModal';
import {
  DEFAULT_LOAD_FORM, LOAD_DEFAULT_LIMITS, appendSeries, buildLoad, chartGeometry, exceedsDefaults, formatBytes,
  itemsForTarget, listLoadTargets, stopReasonText,
} from '../utils/loadTest';
import { scriptSecretKeys } from '../utils/scriptSecrets';
import { allowedDomainsFor } from '../utils/domains';
import type { ChartLine, HostKind, LoadForm, LoadProgress, LoadReport, LoadSeriesPoint } from '../utils/loadTest';

const inputCls = 'bg-slate-700 border border-slate-600 rounded px-2 py-1.5 text-sm text-slate-100 focus:outline-none focus:border-orange-500 w-full';
const labelCls = 'text-xs text-slate-400 font-medium';
const COLOR: Record<string, string> = { accent: '#f97316', info: '#60a5fa', bad: '#ef4444', ok: '#22c55e', warn: '#eab308' };

interface PendingConfirm { code: 'limits' | 'hosts'; message: string; details: unknown }

function LoadChart({ title, unit, series, lines }: { title: string; unit?: string; series: LoadSeriesPoint[]; lines: ChartLine[] }) {
  const geo = useMemo(() => chartGeometry(series, lines), [series, lines]);
  return (
    <div className="bg-slate-800 border border-slate-700 rounded-lg p-3" data-testid={`chart-${title.toLowerCase().replace(/[^a-z]+/g, '-')}`}>
      <div className="flex items-center justify-between mb-1">
        <h4 className="text-xs font-semibold text-slate-300">{title}{unit && <span className="text-slate-500 font-normal"> ({unit})</span>}</h4>
        <div className="flex gap-3 text-[11px] text-slate-400">
          {lines.map(l => (
            <span key={l.key} className="flex items-center gap-1"><i className="inline-block w-2.5 h-0.5" style={{ background: COLOR[l.color] }} />{l.label}</span>
          ))}
        </div>
      </div>
      {!geo ? (
        <p className="text-xs text-slate-500 py-6 text-center">The curve appears after the first two seconds</p>
      ) : (
        <svg viewBox="0 0 560 150" className="w-full h-auto" role="img" aria-label={lines.map(l => l.label).join(', ')}>
          {geo.ticks.map(t => (
            <g key={t.y}>
              <line x1="44" x2="552" y1={t.y} y2={t.y} stroke="#334155" />
              <text x="40" y={t.y + 4} textAnchor="end" fontSize="10" fill="#94a3b8">{t.label}</text>
            </g>
          ))}
          <text x="44" y="145" fontSize="10" fill="#94a3b8">0 s</text>
          <text x="552" y="145" textAnchor="end" fontSize="10" fill="#94a3b8">{geo.lastT} s</text>
          {geo.lines.map(l => <path key={l.key} d={l.d} fill="none" strokeWidth="1.6" stroke={COLOR[l.color]} />)}
        </svg>
      )}
    </div>
  );
}

const LATENCY_LINES: ChartLine[] = [
  { key: 'p95Ms', label: 'p95', color: 'accent' },
  { key: 'avgMs', label: 'average', color: 'info' },
  { key: 'maxMs', label: 'max', color: 'warn' },
];
const THROUGHPUT_LINES: ChartLine[] = [
  { key: 'requests', label: 'requests / s', color: 'ok' },
  { key: 'errors', label: 'errors / s', color: 'bad' },
];
const USER_LINES: ChartLine[] = [{ key: 'users', label: 'users', color: 'info' }];

function Stat({ label, value, tone }: { label: string; value: string | number; tone?: 'bad' | 'ok' }) {
  return (
    <div className="bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 min-w-[90px]">
      <div className={`text-lg font-semibold ${tone === 'bad' ? 'text-red-400' : tone === 'ok' ? 'text-green-400' : 'text-slate-100'}`}>{value}</div>
      <div className="text-[11px] text-slate-500">{label}</div>
    </div>
  );
}

const ms = (v: number | undefined) => (v === undefined ? '-' : `${v} ms`);

function describeHosts(details: unknown): string {
  const hosts = (details as { hosts?: Array<{ host: string; kind: HostKind }> } | undefined)?.hosts ?? [];
  return hosts.map(h => (h.kind === 'unknown' ? `${h.host} (not known before the run)` : h.host)).join(', ');
}

export default function LoadTestPanel({ onRunningChange }: { onRunningChange?: (running: boolean) => void } = {}) {
  const { state, getEnvironmentVars, getCollectionVars } = useApp();
  const [collectionId, setCollectionId] = useState('');
  const [targetId, setTargetId] = useState('');
  const [form, setForm] = useState<LoadForm>(DEFAULT_LOAD_FORM);
  const [dataFile, setDataFile] = useState<File | null>(null);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<LoadProgress | null>(null);
  const [series, setSeries] = useState<LoadSeriesPoint[]>([]);
  const [report, setReport] = useState<LoadReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  const loadIdRef = useRef<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const confirmRef = useRef<{ large?: boolean; hosts?: boolean }>({});

  const collection = state.collections.find(c => c._id === collectionId) ?? null;
  const targets = useMemo(() => (collection ? listLoadTargets(collection.item) : []), [collection]);
  const built = useMemo(() => buildLoad(form), [form]);
  const needsConfirm = !built.error && built.maxUsers !== undefined && built.durationMs !== undefined && exceedsDefaults(built.maxUsers, built.durationMs);

  useEffect(() => () => { controllerRef.current?.abort(); }, []);
  useEffect(() => { onRunningChange?.(running); }, [running, onRunningChange]);
  useEffect(() => { setTargetId(''); }, [collectionId]);

  const set = <K extends keyof LoadForm>(key: K, value: LoadForm[K]) => setForm(f => ({ ...f, [key]: value }));

  async function start(confirm: { large?: boolean; hosts?: boolean }) {
    setPending(null); // accepted or not, the question is answered
    if (!collection || built.error || !built.profile) return;
    const authResolved = applyInheritedAuth(collection.item, collection.auth);
    const selected = itemsForTarget(authResolved, targetId);
    if (!selected || selected.length === 0) { setError('Nothing to load: the folder or request is gone or empty'); return; }
    confirmRef.current = confirm;
    const controller = new AbortController();
    controllerRef.current = controller;
    loadIdRef.current = null;
    setRunning(true); setError(null); setReport(null); setProgress(null); setSeries([]);
    let gotReport = false;
    let gotError = false;
    try {
      await runLoadStream({
        collection: { ...collection, item: selected },
        allCollectionItems: authResolved,
        environment: getEnvironmentVars(),
        collectionVariables: getCollectionVars(collection._id),
        globals: state.globalVariables,
        secretKeys: scriptSecretKeys(state, collection._id, state.environments?.find(e => e._id === state.activeEnvironmentId), collection.variable),
        allowedDomains: allowedDomainsFor(state.settings, collection._id),
        cookies: {},
        delay: built.delay,
        profile: built.profile,
        thresholds: built.thresholds,
        abortErrorRatePct: built.abortErrorRatePct,
        noScripts: form.noScripts,
        schemaMode: state.schemaRunMode,
        schemas: state.responseSchemas,
        confirm,
      }, dataFile ?? undefined, {
        onLoadId: info => { loadIdRef.current = info.loadId; },
        onProgress: snap => { setProgress(snap); setSeries(prev => appendSeries(prev, snap.last)); },
        onReport: r => { gotReport = true; setReport(r); setSeries(r.series); },
        onError: message => { gotError = true; setError(message); },
      }, controller.signal);
      if (!gotReport && !gotError && !controller.signal.aborted) setError('The load test ended without a report');
    } catch (e) {
      if (controller.signal.aborted) { /* stopped by leaving */ }
      else if (e instanceof LoadRefusal && (e.code === 'limits' || e.code === 'hosts')) setPending({ code: e.code, message: e.message, details: e.details });
      else setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
      loadIdRef.current = null;
    }
  }

  function stop() {
    const id = loadIdRef.current;
    if (id) void stopLoad(id).catch(() => controllerRef.current?.abort());
    else controllerRef.current?.abort();
  }

  function confirmPending() {
    if (!pending) return;
    const next = { ...confirmRef.current, ...(pending.code === 'limits' ? { large: true } : { hosts: true }) };
    void start(next);
  }

  function download() {
    if (!report) return;
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `load-report-${report.startedAt.replace(/[:.]/g, '-')}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const canStart = !!collection && !built.error && !running;
  const shown = report ?? null;

  return (
    <div className="flex flex-col gap-4" data-testid="load-test-panel">
      <div className="bg-slate-800 border border-slate-700 rounded-lg p-4 flex flex-col gap-3">
        <p className="text-xs text-slate-400">
          Virtual users run the requests in a loop and measure throughput, latency and errors. The load is generated by this machine: the figures are
          indicative. Up to {LOAD_DEFAULT_LIMITS.users} users and {LOAD_DEFAULT_LIMITS.durationMs / 1000} s run without a question; a host that is
          not local or on a private network asks for a confirmation. HTTP requests only.
        </p>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div className="flex flex-col gap-1">
            <label className={labelCls} htmlFor="load-collection">Collection</label>
            <select id="load-collection" value={collectionId} onChange={e => setCollectionId(e.target.value)} disabled={running} className={inputCls}>
              <option value="">Select a collection...</option>
              {state.collections.map(c => <option key={c._id} value={c._id}>{c.info.name}</option>)}
            </select>
          </div>
          <div className="flex flex-col gap-1">
            <label className={labelCls} htmlFor="load-target">What to load</label>
            <select id="load-target" value={targetId} onChange={e => setTargetId(e.target.value)} disabled={running || !collection} className={inputCls}>
              <option value="">The whole collection</option>
              {targets.map(t => <option key={t.id} value={t.id}>{t.kind === 'folder' ? 'Folder: ' : 'Request: '}{t.label}</option>)}
            </select>
          </div>
        </div>

        <div className="flex flex-col gap-1">
          <span className={labelCls}>Profile</span>
          <div className="flex gap-1" role="group" aria-label="Load profile">
            {([['constant', 'Constant'], ['ramp', 'Ramp up'], ['steps', 'Steps']] as const).map(([type, label]) => (
              <button
                key={type}
                type="button"
                aria-pressed={form.type === type}
                disabled={running}
                onClick={() => set('type', type)}
                className={`px-3 py-1 text-xs rounded border transition-colors ${form.type === type ? 'bg-orange-600 border-orange-500 text-white' : 'bg-slate-700 border-slate-600 text-slate-300 hover:border-orange-500'}`}
              >{label}</button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          {form.type === 'steps' ? (
            <div className="flex flex-col gap-1 col-span-2 md:col-span-4">
              <label className={labelCls} htmlFor="load-steps">Steps (users:duration, comma separated; 0 users is a pause)</label>
              <input id="load-steps" value={form.steps} onChange={e => set('steps', e.target.value)} disabled={running} className={inputCls} placeholder="10:20s,50:30s,0:10s" />
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-1">
                <label className={labelCls} htmlFor="load-users">{form.type === 'ramp' ? 'Users (peak)' : 'Users'}</label>
                <input id="load-users" value={form.users} onChange={e => set('users', e.target.value)} disabled={running} className={inputCls} inputMode="numeric" />
              </div>
              <div className="flex flex-col gap-1">
                <label className={labelCls} htmlFor="load-duration">Duration</label>
                <input id="load-duration" value={form.duration} onChange={e => set('duration', e.target.value)} disabled={running} className={inputCls} placeholder="30s" />
              </div>
              {form.type === 'ramp' && (
                <div className="flex flex-col gap-1">
                  <label className={labelCls} htmlFor="load-ramp">Ramp up over</label>
                  <input id="load-ramp" value={form.ramp} onChange={e => set('ramp', e.target.value)} disabled={running} className={inputCls} placeholder="10s" />
                </div>
              )}
            </>
          )}
          <div className="flex flex-col gap-1">
            <label className={labelCls} htmlFor="load-delay">Think time (ms)</label>
            <input id="load-delay" value={form.delay} onChange={e => set('delay', e.target.value)} disabled={running} className={inputCls} placeholder="0" inputMode="numeric" />
          </div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div className="flex flex-col gap-1">
            <label className={labelCls} htmlFor="load-p95">Fail if p95 above (ms)</label>
            <input id="load-p95" value={form.p95} onChange={e => set('p95', e.target.value)} disabled={running} className={inputCls} inputMode="numeric" />
          </div>
          <div className="flex flex-col gap-1">
            <label className={labelCls} htmlFor="load-max">Fail if max above (ms)</label>
            <input id="load-max" value={form.max} onChange={e => set('max', e.target.value)} disabled={running} className={inputCls} inputMode="numeric" />
          </div>
          <div className="flex flex-col gap-1">
            <label className={labelCls} htmlFor="load-errors">Fail if errors above (%)</label>
            <input id="load-errors" value={form.errorRate} onChange={e => set('errorRate', e.target.value)} disabled={running} className={inputCls} inputMode="decimal" />
          </div>
          <div className="flex flex-col gap-1">
            <label className={labelCls} htmlFor="load-abort">Circuit breaker (% errors, 0 = off)</label>
            <input id="load-abort" value={form.abortRate} onChange={e => set('abortRate', e.target.value)} disabled={running} className={inputCls} inputMode="decimal" />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-4">
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input type="checkbox" checked={form.noScripts} onChange={e => set('noScripts', e.target.checked)} disabled={running} className="accent-orange-500" />
            No scripts, assertions or schema checks (measure the server, not the sandbox)
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300">
            Data file (CSV or JSON)
            <input type="file" accept=".csv,.json" disabled={running} onChange={e => setDataFile(e.target.files?.[0] ?? null)} className="text-xs" />
          </label>
        </div>

        {built.error && <p className="text-xs text-amber-400" data-testid="load-form-error">{built.error}</p>}
        {needsConfirm && !built.error && <p className="text-xs text-amber-400">Above {LOAD_DEFAULT_LIMITS.users} users or {LOAD_DEFAULT_LIMITS.durationMs / 1000} s: you will be asked to confirm.</p>}

        <div className="flex items-center gap-3">
          {running ? (
            <button type="button" onClick={stop} className="px-4 py-2 bg-red-700 hover:bg-red-600 text-white text-sm font-medium rounded transition-colors">Stop</button>
          ) : (
            <button type="button" onClick={() => void start({})} disabled={!canStart} className="px-4 py-2 bg-orange-600 hover:bg-orange-500 text-white text-sm font-medium rounded transition-colors disabled:opacity-40 disabled:cursor-not-allowed">Start load test</button>
          )}
          {running && progress && (
            <span className="text-xs text-slate-400" data-testid="load-progress">
              {Math.round(progress.elapsedMs / 1000)} s · {progress.users} user(s) · {progress.requests} requests · {progress.errors} error(s) · p95 {progress.p95Ms} ms
            </span>
          )}
        </div>
        {error && <p className="text-xs text-red-400" data-testid="load-error">{error}</p>}
      </div>

      {(running || shown || series.length > 0) && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <LoadChart title="Latency" unit="ms" series={series} lines={LATENCY_LINES} />
          <LoadChart title="Throughput and errors" unit="per second" series={series} lines={THROUGHPUT_LINES} />
          <LoadChart title="Virtual users" series={series} lines={USER_LINES} />
        </div>
      )}

      {shown && (
        <div className="flex flex-col gap-3" data-testid="load-report">
          <UntrustedCertificateNotice hosts={shown.untrustedHosts ?? []} />
          {shown.stopReason !== 'completed' && stopReasonText(shown.stopReason) && (
            <p className="text-sm text-red-400">{stopReasonText(shown.stopReason)}</p>
          )}
          <div className="flex flex-wrap gap-2">
            <Stat label="requests" value={shown.totals.requests} />
            <Stat label="requests / s" value={shown.totals.requestsPerSecond} />
            <Stat label="errors" value={`${shown.totals.errorRatePct} %`} tone={shown.totals.errors > 0 ? 'bad' : 'ok'} />
            <Stat label="p50" value={ms(shown.latency.p50)} />
            <Stat label="p95" value={ms(shown.latency.p95)} />
            <Stat label="p99" value={ms(shown.latency.p99)} />
            <Stat label="max" value={ms(shown.latency.max)} />
            <Stat label="data received" value={formatBytes(shown.totals.bytes)} />
            <Stat label="duration" value={`${Math.round(shown.durationMs / 100) / 10} s`} />
          </div>
          {shown.thresholds && (
            <div className={`text-xs rounded border px-3 py-2 ${shown.thresholds.passed ? 'border-green-700 text-green-300' : 'border-red-700 text-red-300'}`} data-testid="load-thresholds">
              {shown.thresholds.passed ? 'Thresholds met.' : shown.thresholds.breached.map(b => <div key={b.metric}>✗ {b.message}</div>)}
            </div>
          )}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <div className="bg-slate-800 border border-slate-700 rounded-lg p-3">
              <h4 className="text-xs font-semibold text-slate-300 mb-2">Status codes</h4>
              <table className="w-full text-xs text-slate-300">
                <tbody>
                  {Object.entries(shown.statuses).map(([code, count]) => (
                    <tr key={code} className="border-t border-slate-700"><td className="py-1">{code === 'ERR' ? 'No response' : code}</td><td className="py-1 text-right">{count}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="bg-slate-800 border border-slate-700 rounded-lg p-3 overflow-x-auto">
              <h4 className="text-xs font-semibold text-slate-300 mb-2">By request</h4>
              <table className="w-full text-xs text-slate-300">
                <thead><tr className="text-slate-500 text-left"><th className="font-medium">Request</th><th className="font-medium text-right">Count</th><th className="font-medium text-right">Errors</th><th className="font-medium text-right">p50</th><th className="font-medium text-right">p95</th><th className="font-medium text-right">p99</th></tr></thead>
                <tbody>
                  {shown.byRequest.map((r, i) => (
                    <tr key={`${r.method}-${r.name}-${i}`} className="border-t border-slate-700">
                      <td className="py-1 pr-2">{r.method} {r.name}</td><td className="text-right">{r.count}</td><td className="text-right">{r.errors}</td>
                      <td className="text-right">{ms(r.latency.p50)}</td><td className="text-right">{ms(r.latency.p95)}</td><td className="text-right">{ms(r.latency.p99)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          {shown.warnings.length > 0 && <ul className="text-xs text-amber-400 list-disc pl-5">{shown.warnings.map(w => <li key={w}>{w}</li>)}</ul>}
          <div>
            <button type="button" onClick={download} className="px-3 py-1.5 bg-slate-700 hover:bg-slate-600 border border-slate-600 text-slate-200 text-xs rounded transition-colors">Download the JSON report</button>
          </div>
        </div>
      )}

      {pending && (
        <ConfirmModal
          title={pending.code === 'limits' ? 'Above the default limits' : 'Host that is not yours?'}
          danger={false}
          confirmLabel={pending.code === 'limits' ? 'Run it anyway' : 'I own this target, start'}
          message={pending.code === 'limits'
            ? <>This load is above {LOAD_DEFAULT_LIMITS.users} users or {LOAD_DEFAULT_LIMITS.durationMs / 1000} seconds. A heavy load can slow down or overload the server it targets, and this machine.</>
            : <>The load targets <b>{describeHosts(pending.details)}</b>, which is neither on this machine nor on a private network. Only continue if you own this server or have permission to test it.</>}
          onConfirm={confirmPending}
          onCancel={() => setPending(null)}
        />
      )}
    </div>
  );
}
