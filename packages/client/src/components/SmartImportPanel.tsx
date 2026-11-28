import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp, generateId } from '../store';
import { aiImportDocs, toAiApiError } from '../api';
import type { AppCollection, AppEnvironment, CollectionItem } from '../types';
import type { AiImportEndpoint } from '../utils/ai/aiTypes';
import { aiFeatureReady } from '../utils/ai/nlContext';
import { buildAllSecretValues } from '../utils/secretMask';
import { AI_PROVIDER_DEFAULT_BASE } from '../utils/aiDefaults';
import {
  analyzeDocs, buildCollection, countRequests, endpointKey, endpointsToItems, flattenRequests, itemKey, MAX_ENDPOINTS, MAX_INPUT_CHARS, MAX_SECTIONS, MAX_SENT_CHARS,
  proposeEnvironment, type DocsAnalysis, type Rejected,
} from '../utils/smartImport';
import { useToast } from './Toast';
import { IconSparkle } from './Icons';
import AiPreviewDialog from './AiPreviewDialog';

type Source = 'OpenAPI' | 'curl' | 'AI';
const TEXT_FILE_RE = /\.(?:txt|text|md|markdown|html?|rst|adoc)$/i;

interface Row { id: string; name: string; method: string; url: string; source: Source; path: string[] }

function rowsOf(items: CollectionItem[], source: Source): Row[] {
  return flattenRequests(items).map(({ item, path }) => {
    const u = item.request?.url;
    return { id: item.id ?? item.name, name: item.name, method: item.request?.method ?? 'GET', url: typeof u === 'string' ? u : u?.raw ?? '', source, path };
  });
}

/** Requests found without AI, as method + URL: what the model is told is already known. */
function localKnown(a: DocsAnalysis): Array<{ method: string; url: string }> {
  return [...flattenRequests(a.openApiItems), ...flattenRequests(a.curlItems)].map(({ item }) => ({ method: item.request?.method ?? 'GET', url: typeof item.request?.url === 'string' ? item.request.url : item.request?.url?.raw ?? '' }));
}

function stableIds(items: CollectionItem[]): CollectionItem[] {
  return items.map(it => (it.item ? { ...it, item: stableIds(it.item) } : { ...it, id: `ai:${itemKey(it)}` }));
}

function keepIds(items: CollectionItem[], ids: Set<string>): CollectionItem[] {
  const out: CollectionItem[] = [];
  for (const it of items) {
    if (it.item) { const kids = keepIds(it.item, ids); if (kids.length) out.push({ ...it, item: kids }); }
    else if (ids.has(it.id ?? it.name)) out.push(it);
  }
  return out;
}

/**
 * Import from unstructured documentation (pasted text, Markdown, HTML, or a text file; no PDF). The deterministic
 * pass (secrets, OpenAPI blocks, curl) runs locally and needs no AI. Only the remaining text goes to the model, in
 * sections, after you have seen the sizes; every request is validated against the Postman v2.1 schema and the
 * ones that fail are listed, not imported.
 */
export default function SmartImportPanel({ onClose }: { onClose: () => void }) {
  const { state, dispatch } = useApp();
  const toast = useToast();
  const settings = state.ai?.settings;
  const aiReady = !!settings && aiFeatureReady(settings, 'smartImport');
  const secrets = useMemo(
    () => (aiReady ? buildAllSecretValues(state.environments, state.globalVariables, state.globalVariableMeta) : new Set<string>()),
    [aiReady, state.environments, state.globalVariables, state.globalVariableMeta],
  );
  const [text, setText] = useState('');
  const [analysis, setAnalysis] = useState<DocsAnalysis | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [aiEndpoints, setAiEndpoints] = useState<AiImportEndpoint[]>([]);
  const [aiNotes, setAiNotes] = useState<string[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [name, setName] = useState('Imported documentation');
  const [createEnv, setCreateEnv] = useState(true);
  const [showPreview, setShowPreview] = useState(false);
  const [result, setResult] = useState<{ imported: number; rejected: Rejected[] } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  // Every analysis and every extraction gets a number; a result that is not from the current run is ignored.
  const runRef = useRef(0);
  const knownIds = useRef<Set<string>>(new Set());
  // On unmount: stop the call in flight and clear its in-flight flag.
  useEffect(() => () => { if (abortRef.current) { abortRef.current.abort(); dispatch({ type: 'AI_REQUEST_DONE', payload: 'smartImport' }); } }, [dispatch]);

  /** Stop the extraction in flight (if any) and make its late results harmless. */
  function cancelRun(wasBusy = busy) {
    runRef.current++;
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy(false);
    setProgress(null);
    if (wasBusy) dispatch({ type: 'AI_REQUEST_DONE', payload: 'smartImport' });
  }

  // Stable ids for model-extracted requests (their key), so selections survive each update of the list.
  const aiItems = useMemo(() => stableIds(endpointsToItems(aiEndpoints)), [aiEndpoints]);
  const rows = useMemo<Row[]>(
    () => (analysis ? [...rowsOf(analysis.openApiItems, 'OpenAPI'), ...rowsOf(analysis.curlItems, 'curl'), ...rowsOf(aiItems, 'AI')] : []),
    [analysis, aiItems],
  );
  const destination = settings?.baseUrl || (settings?.provider === 'anthropic' ? 'Anthropic' : settings ? AI_PROVIDER_DEFAULT_BASE[settings.provider] : '');

  function analyze() {
    if (busy) return;
    cancelRun(false);
    knownIds.current = new Set();
    setError(null);
    setResult(null);
    setAiEndpoints([]);
    setAiNotes([]);
    if (!text.trim()) { setError('Paste documentation text, or load a text file.'); return; }
    try {
      const a = analyzeDocs(text, settings?.maxContextTokens ?? 8000);
      setAnalysis(a);
      setSelected(new Set([...rowsOf(a.openApiItems, 'OpenAPI'), ...rowsOf(a.curlItems, 'curl')].map(r => r.id)));
      setCreateEnv(a.variables.length > 0);
    } catch (e) {
      setAnalysis(null);
      setError((e as Error).message);
    }
  }

  async function loadFile(file: File | undefined) {
    cancelRun();
    setError(null);
    if (!file) return;
    if (/\.pdf$/i.test(file.name) || file.type === 'application/pdf') { setError('PDF is not supported yet. Export it as text or Markdown, or paste the text.'); return; }
    if (!TEXT_FILE_RE.test(file.name) && !file.type.startsWith('text/')) { setError('Only text, Markdown or HTML files are supported here.'); return; }
    if (file.size > MAX_INPUT_CHARS * 4) { setError(`The file is too large (limit about ${MAX_INPUT_CHARS.toLocaleString('en-US')} characters).`); return; }
    const content = await file.text();
    cancelRun(false);
    setText(content);
    setAnalysis(null);
    setAiEndpoints([]);
  }

  async function extractWithAi() {
    if (!analysis || busy || analysis.sections.length === 0) return;
    abortRef.current?.abort();
    const run = ++runRef.current;
    const previous = aiEndpoints;
    let completed = 0;
    const current = () => runRef.current === run;
    const ac = new AbortController();
    abortRef.current = ac;
    setBusy(true);
    setError(null);
    setProgress({ done: 0, total: analysis.sections.length });
    const found: AiImportEndpoint[] = [];
    const known = localKnown(analysis);
    const keys = new Set(known.map(k => endpointKey(k.method, k.url)));
    const notes: string[] = [];
    let duplicates = 0;
    const skipped: string[] = [];
    try {
      for (let i = 0; i < analysis.sections.length; i++) {
        if (ac.signal.aborted || !current()) return;
        dispatch({ type: 'AI_REQUEST_START', payload: 'smartImport' });
        const r = await aiImportDocs({
          text: analysis.sections[i],
          knownEndpoints: [...known, ...found.map(e => ({ method: e.method, url: e.url }))].slice(-150),
          secretValues: Array.from(secrets),
        }, ac.signal);
        dispatch({ type: 'AI_REQUEST_DONE', payload: 'smartImport' });
        if (!current()) return;
        for (const e of r.endpoints) {
          const k = endpointKey(e.method, e.url);
          if (keys.has(k)) { duplicates++; if (!skipped.includes(k)) skipped.push(k); continue; }
          if (found.length >= MAX_ENDPOINTS) continue;
          keys.add(k);
          found.push(e);
        }
        duplicates += r.duplicates;
        for (const k of r.duplicateKeys ?? []) if (!skipped.includes(k)) skipped.push(k);
        for (const w of r.warnings) if (!notes.includes(w)) notes.push(w);
        completed++;
        setAiEndpoints([...found]);
        setProgress({ done: i + 1, total: analysis.sections.length });
      }
      if (found.length >= MAX_ENDPOINTS) notes.push(`Stopped at ${MAX_ENDPOINTS} endpoints.`);
      if (duplicates > 0) notes.push(`${duplicates} duplicate endpoint(s) were skipped (already found): ${skipped.slice(0, 10).join(', ')}${skipped.length > 10 ? `, and ${skipped.length - 10} more` : ''}.`);
    } catch (err) {
      if (ac.signal.aborted || !current()) return;
      const e = toAiApiError(err);
      dispatch({ type: 'AI_REQUEST_FAIL', payload: { feature: 'smartImport', code: e.code, message: e.message } });
      const msg = /[.!?]$/.test(e.message) ? e.message : `${e.message}.`;
      setError(`${msg}${found.length ? ` The ${found.length} endpoint(s) found so far are kept below.` : completed === 0 && previous.length ? ' The previous results are kept below.' : ''}`);
    } finally {
      if (current()) {
        // A run that failed before any section returned must not wipe the previous results.
        if (completed > 0 || previous.length === 0) { setAiEndpoints([...found]); setAiNotes(notes); }
        abortRef.current = null;
        setBusy(false);
        setProgress(null);
      }
    }
  }

  // Newly extracted endpoints start selected.
  useEffect(() => {
    if (!analysis) return;
    const local = new Set([...rowsOf(analysis.openApiItems, 'OpenAPI'), ...rowsOf(analysis.curlItems, 'curl')].map(r => r.id));
    // Only requests not seen before start selected: a deselection made while the list grows is kept.
    setSelected(prev => {
      const next = new Set([...prev].filter(id => local.has(id) || rowsOf(aiItems, 'AI').some(r => r.id === id)));
      for (const r of rowsOf(aiItems, 'AI')) if (!knownIds.current.has(r.id)) { next.add(r.id); knownIds.current.add(r.id); }
      return next;
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aiItems]);

  function doImport() {
    if (!analysis) return;
    // An extraction still running would keep calling the model after the import.
    cancelRun();
    const lists = [analysis.openApiItems, analysis.curlItems, aiItems].map(l => keepIds(l, selected));
    const built = buildCollection(name, lists, generateId());
    if (!built.valid) { setError('The collection as a whole did not pass the Postman v2.1 validation: nothing was imported.'); setResult({ imported: 0, rejected: built.rejected }); return; }
    if (built.count === 0) { setError('No request passed validation, nothing was imported.'); setResult({ imported: 0, rejected: built.rejected }); return; }
    dispatch({ type: 'ADD_COLLECTION', payload: built.collection as AppCollection });
    const envValues = createEnv ? proposeEnvironment(analysis.variables, built.collection.item) : [];
    if (envValues.length) {
      const env: AppEnvironment = { _id: generateId(), name: `${built.collection.info.name} (imported)`, values: envValues };
      dispatch({ type: 'ADD_ENVIRONMENT', payload: env });
    }
    toast.success(`Collection "${built.collection.info.name}" with ${built.count} request(s) imported${built.duplicates ? ` (${built.duplicates} duplicate(s) skipped)` : ''}${envValues.length ? ` and ${envValues.length} variable(s) in a new environment` : ''}.`);
    if (built.rejected.length === 0) { onClose(); return; }
    setResult({ imported: built.count, rejected: built.rejected });
  }

  const field = 'bg-slate-900 border border-slate-600 rounded px-2 py-1.5 text-slate-100 text-sm focus:outline-none focus:border-orange-500';
  const selectedCount = rows.filter(r => selected.has(r.id)).length;
  const secretCount = analysis?.variables.filter(v => v.secret).length ?? 0;
  const placeholderCount = (analysis?.variables.length ?? 0) - secretCount;

  if (result) {
    return (
      <div className="flex flex-col gap-3" data-testid="smart-import-result">
        <p className="text-sm text-slate-200">{result.imported} request(s) imported. {result.rejected.length} item(s) were rejected and not imported:</p>
        <ul className="text-xs text-slate-300 border border-slate-700 rounded divide-y divide-slate-800 max-h-56 overflow-y-auto">
          {result.rejected.map((r, i) => (
            <li key={i} className="px-2 py-1.5"><span className="font-mono text-slate-200">{r.name}</span><span className="block text-slate-500">{r.errors.join('; ')}</span></li>
          ))}
        </ul>
        <button onClick={onClose} className="self-end px-4 py-2 bg-orange-600 hover:bg-orange-500 text-white rounded text-sm font-medium transition-colors">Done</button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-slate-400 text-xs bg-slate-900/50 border border-slate-700 rounded p-2 leading-relaxed">
        Paste API documentation (text, Markdown or HTML) or load a text file. curl commands and OpenAPI blocks are turned into requests locally, without AI. Credentials are replaced by {'{{variables}}'} before anything else happens. {aiReady ? 'The rest can be extracted with AI, in sections you can preview.' : 'Enable Smart import in Settings → AI to extract endpoints from the rest of the text.'} PDF is not supported yet.
      </p>
      <textarea
        value={text}
        onChange={e => { cancelRun(); setText(e.target.value); setAnalysis(null); setAiEndpoints([]); setError(null); }}
        rows={9}
        spellCheck={false}
        aria-label="Documentation text"
        className={`${field} w-full font-mono resize-none`}
        placeholder={'## Create a user\nPOST /v1/users with a JSON body {"name", "email"}.\n\ncurl -X POST https://api.example.com/v1/users -H "Authorization: Bearer <token>" -d \'{"name":"Alice"}\''}
      />
      <div className="flex items-center gap-2">
        <input ref={fileRef} type="file" accept=".txt,.text,.md,.markdown,.html,.htm,.rst,.adoc,text/*" className="hidden" onChange={e => { void loadFile(e.target.files?.[0]); e.target.value = ''; }} />
        <button onClick={() => fileRef.current?.click()} className="px-3 py-1.5 bg-slate-700 hover:bg-slate-600 border border-slate-600 text-slate-300 hover:text-slate-100 text-xs rounded font-medium transition-colors">Load text file…</button>
        <span className="text-[11px] text-slate-500">{text.length.toLocaleString('en-US')} characters</span>
        <button onClick={analyze} disabled={!text.trim() || busy} className="ml-auto px-4 py-2 bg-orange-600 hover:bg-orange-500 text-white rounded text-sm font-medium transition-colors disabled:opacity-30 disabled:cursor-not-allowed">Analyze</button>
      </div>
      {error && <p role="alert" className="text-red-400 text-sm bg-red-900/20 border border-red-700 rounded p-2">{error}</p>}

      {analysis && (
        <div className="flex flex-col gap-3" data-testid="smart-import-analysis">
          <div className="border border-slate-700 rounded p-3 text-xs text-slate-300 space-y-1.5 bg-slate-900/40">
            <p>Found locally, without AI: <strong className="text-slate-100">{countRequests(analysis.curlItems)}</strong> request(s) from curl commands, <strong className="text-slate-100">{countRequests(analysis.openApiItems)}</strong> from OpenAPI blocks.</p>
            {analysis.variables.length > 0 && (
              <p>
                {secretCount > 0 && <><strong className="text-slate-100">{secretCount}</strong> credential(s) were replaced by variables{placeholderCount > 0 ? ' ' : '. '}</>}
                {placeholderCount > 0 && <><strong className="text-slate-100">{placeholderCount}</strong> placeholder(s) became empty variables. </>}
                Names: <span className="font-mono">{analysis.variables.map(v => `{{${v.name}}}`).join(' ')}</span>. Their values stay on this machine and are never sent.
              </p>
            )}
            {analysis.notes.map(n => <p key={n} className="text-amber-300">{n}</p>)}
            {analysis.sections.length > 0 ? (
              <p>
                Remaining text: {analysis.remainderChars.toLocaleString('en-US')} characters (about {Math.ceil(analysis.remainderChars / 4).toLocaleString('en-US')} tokens). {aiReady ? 'Would be sent' : 'Could be sent'} in <strong className="text-slate-100">{analysis.sections.length}</strong> section(s) = {analysis.sections.length} AI call(s), {analysis.sentChars.toLocaleString('en-US')} characters{aiReady ? ` to ${destination}` : ''}. Limits: {MAX_SECTIONS} sections and {MAX_SENT_CHARS.toLocaleString('en-US')} characters per import.
              </p>
            ) : (
              <p>Nothing is left for the model: everything that could be extracted was extracted locally.</p>
            )}
            {analysis.truncated && <p className="text-amber-300">The remaining text is above the limits: only the first {analysis.sections.length} section(s) would be sent. Import the rest in a second pass.</p>}
          </div>

          {analysis.sections.length > 0 && aiReady && (
            <div className="flex flex-wrap items-center gap-2">
              <button onClick={extractWithAi} disabled={busy} className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs rounded border border-orange-500/60 text-orange-300 hover:bg-orange-500/10 font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed">
                <IconSparkle className="w-3.5 h-3.5" />
                {busy ? `Asking the model… ${progress ? `${progress.done}/${progress.total}` : ''}` : aiEndpoints.length ? 'Extract again with AI' : 'Extract the rest with AI'}
              </button>
              {busy && <button className="text-xs text-slate-400 hover:text-slate-200" onClick={() => cancelRun()}>Cancel</button>}
              <button type="button" className="text-[11px] text-slate-500 underline hover:text-slate-300" onClick={() => setShowPreview(true)}>Preview what is sent (first section)</button>
            </div>
          )}
          {aiNotes.map(n => <p key={n} className="text-[11px] text-slate-500">{n}</p>)}

          {rows.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-2 text-xs">
                <span className="text-slate-400 font-medium">Requests ({selectedCount}/{rows.length} selected)</span>
                {aiEndpoints.length > 0 && <span className="text-[10px] text-orange-400 border border-orange-500/40 rounded px-1" title="Written by an AI model from the documentation: review before importing.">AI-extracted rows are marked</span>}
                <button onClick={() => setSelected(new Set(rows.map(r => r.id)))} className="ml-auto text-orange-400 hover:text-orange-300">All</button>
                <button onClick={() => setSelected(new Set())} className="text-slate-400 hover:text-slate-200">None</button>
              </div>
              <div className="max-h-56 overflow-y-auto border border-slate-700 rounded bg-slate-900/60">
                {rows.map(r => (
                  <label key={`${r.source}:${r.id}`} className="flex items-center gap-2 px-2 py-1.5 border-b border-slate-800 last:border-b-0 hover:bg-slate-800/70 cursor-pointer">
                    <input type="checkbox" className="accent-orange-500" checked={selected.has(r.id)} onChange={() => setSelected(prev => { const n = new Set(prev); if (n.has(r.id)) n.delete(r.id); else n.add(r.id); return n; })} />
                    <span className="text-[11px] font-mono font-semibold text-orange-300 w-14 shrink-0">{r.method}</span>
                    <span className="text-xs text-slate-200 truncate flex-1" title={r.url}>{r.url || r.name}</span>
                    {r.path.length > 0 && <span className="text-[10px] text-slate-500 truncate max-w-[90px]">{r.path.join(' / ')}</span>}
                    <span className={`text-[10px] px-1 rounded border ${r.source === 'AI' ? 'text-orange-400 border-orange-500/40' : 'text-slate-400 border-slate-600'}`}>{r.source}</span>
                  </label>
                ))}
              </div>
              <div className="grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-2 text-xs text-slate-400">
                <label htmlFor="smart-import-name">Collection name</label>
                <input id="smart-import-name" value={name} onChange={e => setName(e.target.value)} className={`${field} w-full`} />
                {analysis.variables.length > 0 && (
                  <>
                    <span />
                    <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                      <input type="checkbox" className="accent-orange-500" checked={createEnv} onChange={e => setCreateEnv(e.target.checked)} />
                      Create an environment with the {analysis.variables.length} variable(s) above{secretCount > 0 ? ` (${secretCount} secret, stored as secret)` : ''}
                    </label>
                  </>
                )}
              </div>
              <button onClick={doImport} disabled={selectedCount === 0} className="self-end ml-auto block px-4 py-2 bg-orange-600 hover:bg-orange-500 text-white rounded text-sm font-medium transition-colors disabled:opacity-30 disabled:cursor-not-allowed">
                Import {selectedCount} request(s)
              </button>
            </div>
          )}
        </div>
      )}
      {showPreview && analysis?.sections[0] && <AiPreviewDialog onClose={() => setShowPreview(false)} importDocs={{ text: analysis.sections[0], knownEndpoints: localKnown(analysis).slice(-150) }} />}
    </div>
  );
}

