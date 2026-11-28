import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../store';
import { aiGenerateData, toAiApiError } from '../api';
import type { CollectionItem } from '../types';
import { aiFeatureReady } from '../utils/ai/nlContext';
import { buildAllSecretValues } from '../utils/secretMask';
import { AI_PROVIDER_DEFAULT_BASE } from '../utils/aiDefaults';
import {
  buildCsv, DATA_GEN_CATEGORIES, DATA_GEN_FIELD_TYPES, DEFAULT_INVALID_STATUS, DEFAULT_OK_STATUS, generateLocalRows, inferFieldsFromItems, MAX_FIELDS, MAX_ROWS,
  type DataGenCategory, type DataGenField, type DataGenFieldType, type DataGenRow, type InferredField,
} from '../utils/dataGenLocal';
import { IconSparkle } from './Icons';
import AiPreviewDialog from './AiPreviewDialog';

interface Props {
  /** The requests of the run (in order): the variables they use become the columns. */
  items: CollectionItem[];
  onUse: (file: File) => void;
  onClose: () => void;
}

interface FieldRow extends InferredField { selected: boolean }

const numOrUndef = (v: string): number | undefined => (v.trim() === '' || !Number.isFinite(Number(v)) ? undefined : Number(v));
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

function toField(f: FieldRow): DataGenField {
  const { selected: _s, suggested: _g, reserved: _r, ...field } = f;
  return field;
}

/**
 * "Generate dataset" for the collection runner: columns = the variables the selected requests use, one row per
 * case. The local generator needs no AI; "Generate with AI" (feature flag `dataGen`) sends only field names,
 * types and limits. The result is a preview table; "Use for this run" hands a virtual CSV file to the runner.
 * Nothing is sent to your API until you run.
 */
export default function DataGenDialog({ items, onUse, onClose }: Props) {
  const { state, dispatch } = useApp();
  const settings = state.ai?.settings;
  const aiReady = !!settings && aiFeatureReady(settings, 'dataGen');
  const secrets = useMemo(
    () => buildAllSecretValues(state.environments, state.globalVariables, state.globalVariableMeta),
    [state.environments, state.globalVariables, state.globalVariableMeta],
  );
  const secretNames = useMemo(() => {
    const names = new Set<string>();
    for (const env of state.environments) for (const v of env.values) if (v.secret && v.key) names.add(v.key);
    for (const [k, meta] of Object.entries(state.globalVariableMeta ?? {})) if (meta?.secret) names.add(k);
    return names;
  }, [state.environments, state.globalVariableMeta]);

  const [fields, setFields] = useState<FieldRow[]>(() => inferFieldsFromItems(items, secretNames).map(f => ({ ...f, selected: f.suggested })));
  const [categories, setCategories] = useState<Set<DataGenCategory>>(new Set<DataGenCategory>(['valid', 'boundary', 'invalid']));
  const [count, setCount] = useState(30);
  const [okStatus, setOkStatus] = useState(DEFAULT_OK_STATUS);
  const [invalidStatus, setInvalidStatus] = useState(DEFAULT_INVALID_STATUS);
  const [constraints, setConstraints] = useState('');
  const [rows, setRows] = useState<DataGenRow[] | null>(null);
  // The columns the rows were generated for: frozen with them, so changing the checkboxes afterwards cannot misalign the CSV.
  const [rowColumns, setRowColumns] = useState<string[]>([]);
  const [source, setSource] = useState<'local' | 'ai'>('local');
  const [notes, setNotes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !showPreview) onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, showPreview]);
  useEffect(() => () => { if (abortRef.current) { abortRef.current.abort(); dispatch({ type: 'AI_REQUEST_DONE', payload: 'dataGen' }); } }, [dispatch]);

  const selected = fields.filter(f => f.selected && !f.reserved);
  const cats = DATA_GEN_CATEGORIES.map(c => c.key).filter(k => categories.has(k));
  const rowCount = Math.max(1, Math.min(MAX_ROWS, Math.floor(count) || 1));
  const tooManyFields = selected.length > MAX_FIELDS;
  const canGenerate = selected.length > 0 && cats.length > 0 && !tooManyFields;
  const destination = settings?.baseUrl || (settings?.provider === 'anthropic' ? 'Anthropic' : settings ? AI_PROVIDER_DEFAULT_BASE[settings.provider] : '');
  const payload = {
    fields: selected.map(toField),
    categories: cats,
    count: rowCount,
    okStatus,
    invalidStatus,
    ...(constraints.trim() ? { constraints: constraints.trim() } : {}),
  };

  function patchField(name: string, patch: Partial<FieldRow>) {
    setFields(prev => prev.map(f => (f.name === name ? { ...f, ...patch } : f)));
  }
  function toggleCategory(c: DataGenCategory) {
    setCategories(prev => { const next = new Set(prev); if (next.has(c)) next.delete(c); else next.add(c); return next; });
  }

  function generateLocal() {
    abortRef.current?.abort();
    setBusy(false);
    setError(null);
    setRows(generateLocalRows(selected.map(toField), cats, rowCount, { okStatus, invalidStatus }));
    setRowColumns(selected.map(f => f.name));
    setSource('local');
    setNotes(['expected_status is a guess from the limits you set: edit it in the CSV or in your test if your API answers differently.']);
  }

  async function generateAi() {
    if (busy || !canGenerate) return;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setBusy(true);
    setError(null);
    dispatch({ type: 'AI_REQUEST_START', payload: 'dataGen' });
    try {
      const r = await aiGenerateData({ ...payload, secretValues: Array.from(secrets) }, ac.signal);
      if (ac.signal.aborted) return;
      dispatch({ type: 'AI_REQUEST_DONE', payload: 'dataGen' });
      setRows(r.rows.slice(0, MAX_ROWS).map(x => ({ ...x, source: 'ai' as const })));
      setRowColumns(r.columns);
      setSource('ai');
      const extra: string[] = [...r.warnings];
      if (r.dropped) extra.push(`${r.dropped} row${r.dropped === 1 ? '' : 's'} from the model could not be used.`);
      if (r.shapeOnly) extra.push('Shape-only mode: only field names, types and numeric or length limits were sent.');
      setNotes(extra);
    } catch (err) {
      if (ac.signal.aborted) { dispatch({ type: 'AI_REQUEST_DONE', payload: 'dataGen' }); return; }
      const e = toAiApiError(err);
      dispatch({ type: 'AI_REQUEST_FAIL', payload: { feature: 'dataGen', code: e.code, message: e.message } });
      setError(e.message);
    } finally {
      if (abortRef.current === ac) { setBusy(false); abortRef.current = null; }
    }
  }

  const columns = rowColumns;

  function useForRun() {
    if (!rows || rows.length === 0) return;
    // The runner gets the payloads exactly as generated: no formula guard on this copy.
    const csv = buildCsv(rows, columns);
    onUse(new File([csv], 'generated-data.csv', { type: 'text/csv' }));
    onClose();
  }

  function download() {
    if (!rows || rows.length === 0) return;
    // For opening in a spreadsheet: cells that would run as a formula get a leading apostrophe.
    const blob = new Blob([buildCsv(rows, columns, { formulaGuard: true })], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'generated-data.csv';
    a.click();
    URL.revokeObjectURL(url);
  }

  const input = 'bg-slate-700 border border-slate-600 rounded px-1.5 py-1 text-xs text-slate-100 focus:outline-none focus:border-orange-500';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-label="Generate dataset" className="bg-slate-900 border border-slate-700 rounded-lg shadow-2xl w-[820px] max-w-[96vw] max-h-[90vh] flex flex-col">
        <div className="flex items-center justify-between px-4 py-3 border-b border-slate-700 shrink-0">
          <h3 className="text-sm font-semibold text-slate-100">Generate dataset</h3>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-100 text-lg leading-none" aria-label="Close">×</button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          <p role="note" data-testid="datagen-warning" className="text-xs text-amber-300 bg-amber-900/20 border border-amber-700 rounded p-2 leading-relaxed">
            Only run generated data against environments and APIs you are responsible for. Boundary, invalid and injection (lite) rows send unusual input to the request URL you configured, once per row. This is input validation testing, not a security scanner, and nothing here scans or enumerates other targets.
          </p>

          <section className="space-y-2">
            <h4 className="text-xs font-semibold text-slate-400 uppercase tracking-wide">Columns (variables used by the selected requests)</h4>
            {fields.length === 0 ? (
              <p className="text-xs text-slate-500">The selected requests use no {'{{variable}}'}. Put {'{{name}}'} placeholders in the URL, headers or body, then generate data for them.</p>
            ) : (
              <div className="border border-slate-700 rounded divide-y divide-slate-800">
                {fields.map(f => {
                  const numeric = f.type === 'integer' || f.type === 'number';
                  const texty = f.type === 'string' || f.type === 'unknown' || f.type === 'email' || f.type === 'url';
                  return (
                    <div key={f.name} className="flex flex-wrap items-center gap-2 px-2 py-1.5">
                      <input type="checkbox" className="accent-orange-500" checked={f.selected && !f.reserved} disabled={f.reserved} onChange={e => patchField(f.name, { selected: e.target.checked })} aria-label={`Use ${f.name}`} />
                      <span className="font-mono text-xs text-slate-200 w-40 truncate" title={f.name}>{f.name}</span>
                      <select className={input} value={f.type} onChange={e => patchField(f.name, { type: e.target.value as DataGenFieldType })} aria-label={`Type of ${f.name}`}>
                        {DATA_GEN_FIELD_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                      </select>
                      <label className="flex items-center gap-1 text-[11px] text-slate-400">
                        <input type="checkbox" className="accent-orange-500" checked={f.required !== false} onChange={e => patchField(f.name, { required: e.target.checked })} />
                        required
                      </label>
                      {numeric && (
                        <>
                          <input className={`${input} w-20`} placeholder="min" value={f.min ?? ''} onChange={e => patchField(f.name, { min: numOrUndef(e.target.value) })} aria-label={`Minimum of ${f.name}`} />
                          <input className={`${input} w-20`} placeholder="max" value={f.max ?? ''} onChange={e => patchField(f.name, { max: numOrUndef(e.target.value) })} aria-label={`Maximum of ${f.name}`} />
                        </>
                      )}
                      {texty && (
                        <>
                          <input className={`${input} w-24`} placeholder="min length" value={f.minLength ?? ''} onChange={e => patchField(f.name, { minLength: numOrUndef(e.target.value) })} aria-label={`Minimum length of ${f.name}`} />
                          <input className={`${input} w-24`} placeholder="max length" value={f.maxLength ?? ''} onChange={e => patchField(f.name, { maxLength: numOrUndef(e.target.value) })} aria-label={`Maximum length of ${f.name}`} />
                        </>
                      )}
                      {f.reserved ? <span className="text-[10px] text-amber-300">reserved: {f.name} is a column of the dataset itself, rename the variable to generate it</span> : !f.suggested && <span className="text-[10px] text-slate-500">credential or host variable: off by default</span>}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <h4 className="text-xs font-semibold text-slate-400 uppercase tracking-wide">Categories</h4>
              {DATA_GEN_CATEGORIES.map(c => (
                <label key={c.key} className="flex items-start gap-2 text-xs text-slate-300 cursor-pointer" title={c.hint}>
                  <input type="checkbox" className="accent-orange-500 mt-0.5" checked={categories.has(c.key)} onChange={() => toggleCategory(c.key)} />
                  <span>{c.label}<span className="block text-[10px] text-slate-500">{c.hint}</span></span>
                </label>
              ))}
            </div>
            <div className="space-y-2">
              <label className="flex items-center justify-between gap-2 text-xs text-slate-300">Rows (max {MAX_ROWS})
                <input type="number" min={1} max={MAX_ROWS} className={`${input} w-20`} value={count} onChange={e => setCount(Number(e.target.value))} />
              </label>
              <label className="flex items-center justify-between gap-2 text-xs text-slate-300">Status for accepted rows
                <input type="number" min={100} max={599} className={`${input} w-20`} value={okStatus} onChange={e => setOkStatus(Number(e.target.value) || DEFAULT_OK_STATUS)} />
              </label>
              <label className="flex items-center justify-between gap-2 text-xs text-slate-300">Status for rejected rows
                <input type="number" min={100} max={599} className={`${input} w-20`} value={invalidStatus} onChange={e => setInvalidStatus(Number(e.target.value) || DEFAULT_INVALID_STATUS)} />
              </label>
              {aiReady && (
                <label className="block text-xs text-slate-300">Hint for the model (optional)
                  <textarea rows={2} className={`${input} w-full mt-1 resize-none`} value={constraints} maxLength={500} onChange={e => setConstraints(e.target.value)} placeholder="e.g. emails must end with @example.com" />
                </label>
              )}
            </div>
          </section>

          <div className="flex flex-wrap items-center gap-2">
            <button onClick={generateLocal} disabled={!canGenerate} className="px-3 py-1.5 bg-orange-600 hover:bg-orange-500 text-white text-xs rounded font-medium transition-colors disabled:opacity-30 disabled:cursor-not-allowed">
              Generate (no AI)
            </button>
            {aiReady && (
              <button onClick={generateAi} disabled={!canGenerate || busy} className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs rounded border border-orange-500/60 text-orange-300 hover:bg-orange-500/10 font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed">
                <IconSparkle className="w-3.5 h-3.5" />
                {busy ? 'Asking the model…' : 'Generate with AI'}
              </button>
            )}
            {busy && <button className="text-xs text-slate-400 hover:text-slate-200" onClick={() => { abortRef.current?.abort(); setBusy(false); dispatch({ type: 'AI_REQUEST_DONE', payload: 'dataGen' }); }}>Cancel</button>}
          </div>
          {aiReady && (
            <p className="text-[11px] text-slate-500">
              The AI option sends only the column names, their types and limits, the categories and your hint to {destination}. Never a body, header or variable value.{' '}
              <button type="button" className="underline hover:text-slate-300" onClick={() => setShowPreview(true)} disabled={!canGenerate}>Preview what is sent</button>
            </p>
          )}
          {tooManyFields && <p role="alert" className="text-xs text-amber-300">{selected.length} columns are selected: a dataset has at most {MAX_FIELDS}. Uncheck some variables to generate.</p>}
          {error && <p role="alert" className="text-xs text-red-400">{error}</p>}

          {rows && (
            <section className="space-y-2" data-testid="datagen-result">
              <div className="flex items-center gap-2">
                <h4 className="text-xs font-semibold text-slate-400 uppercase tracking-wide">Preview ({rows.length} row{rows.length === 1 ? '' : 's'})</h4>
                {source === 'ai' && <span className="text-[10px] text-orange-400 border border-orange-500/40 rounded px-1" title="Written by an AI model: review before running.">AI-generated</span>}
              </div>
              {notes.map(n => <p key={n} className="text-[11px] text-slate-500">{n}</p>)}
              {rows.length === 0 ? <p className="text-xs text-slate-500">No row could be generated for these settings.</p> : (
                <div className="overflow-auto max-h-64 border border-slate-700 rounded">
                  <table className="text-xs w-full">
                    <thead className="sticky top-0 bg-slate-800">
                      <tr>
                        <th className="text-left px-2 py-1 text-slate-400 font-medium">case</th>
                        <th className="text-left px-2 py-1 text-slate-400 font-medium">expected_status</th>
                        {columns.map(c => <th key={c} className="text-left px-2 py-1 text-slate-400 font-medium">{c}</th>)}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((r, i) => (
                        <tr key={i} className="border-t border-slate-800">
                          <td className="px-2 py-1 text-slate-300 whitespace-nowrap">{r.case}</td>
                          <td className="px-2 py-1 text-slate-300">{r.expected_status}</td>
                          {columns.map(c => (
                            <td key={c} className="px-2 py-1 font-mono text-slate-200 max-w-[220px] truncate" title={r.values[c]}>{clip(JSON.stringify(r.values[c] ?? '').slice(1, -1), 60)}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <p className="text-[11px] text-slate-500">
                Columns <code className="text-slate-300">case</code> and <code className="text-slate-300">expected_status</code> are available as iteration data, for example <code className="text-slate-300">apx.iterationData.get(&quot;expected_status&quot;)</code> in a test script. Leading or trailing spaces and special characters are shown escaped.
              </p>
            </section>
          )}
        </div>

        <div className="px-4 py-3 border-t border-slate-700 flex justify-end gap-2 shrink-0">
          <button onClick={onClose} className="px-3 py-1.5 bg-slate-700 hover:bg-slate-600 border border-slate-600 text-slate-300 hover:text-slate-100 text-xs rounded font-medium transition-colors">Cancel</button>
          <button onClick={download} disabled={!rows || rows.length === 0} className="px-3 py-1.5 bg-slate-700 hover:bg-slate-600 border border-slate-600 text-slate-300 hover:text-slate-100 text-xs rounded font-medium transition-colors disabled:opacity-30 disabled:cursor-not-allowed" title="Cells starting with = + - or @ get a leading apostrophe so spreadsheets do not run them as formulas">
            Download CSV
          </button>
          <button onClick={useForRun} disabled={!rows || rows.length === 0} className="px-3 py-1.5 bg-orange-600 hover:bg-orange-500 text-white text-xs rounded font-medium transition-colors disabled:opacity-30 disabled:cursor-not-allowed">
            Use for this run
          </button>
        </div>
      </div>
      {showPreview && <AiPreviewDialog onClose={() => setShowPreview(false)} dataGen={payload} />}
    </div>
  );
}
