import { useEffect, useMemo, useRef, useState } from 'react';
import { neutralizeAiText } from '@apilix/core/docs';
import { useApp } from '../store';
import { aiSuggestAssertionsDeclarative, toAiApiError } from '../api';
import type { CollectionItem, DeclarativeAssertion, RequestResponse } from '../types';
import type { AiDeclarativeSuggestion, AiSuggestDeclarativeResult } from '../utils/ai/aiTypes';
import { truncateForAi } from '../utils/ai/truncate';
import { aiFeatureReady } from '../utils/ai/nlContext';
import { buildAllSecretValues } from '../utils/secretMask';
import { AI_PROVIDER_DEFAULT_BASE } from '../utils/aiDefaults';
import { describeAssertion, sanitizeAssertion } from '../utils/itemAssertions';
import { IconSparkle } from './Icons';

interface Props {
  item: CollectionItem;
  response: RequestResponse | null;
  /** The checks the request already has, as the editor describes them: the model is told, and they are never added twice. */
  existing: DeclarativeAssertion[];
  onAdd: (assertions: DeclarativeAssertion[]) => void;
}

const CONFIDENCE_TONE = { high: 'text-green-400', medium: 'text-slate-400', low: 'text-amber-400' } as const;
const KIND_LABEL = { status: 'Status', header: 'Header', body: 'Body', schema: 'Structure', timing: 'Timing' } as const;

/**
 * "Suggest with AI" of the Assertions tab: the model proposes assertions (no code), the server keeps only those that
 * pass on the last response, and nothing is added until the user ticks and confirms. The script flavour of the same
 * feature lives in "Suggest tests" (response panel). Nothing is sent before the click.
 */
export default function AssertionsAiSuggest({ item, response, existing, onAdd }: Props) {
  const { state, dispatch } = useApp();
  const settings = state.ai.settings;
  const [result, setResult] = useState<AiSuggestDeclarativeResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);

  const have = useMemo(() => new Set(existing.map(a => describeAssertion(a))), [existing]);
  // The server cleaned them; they are cleaned again here, whatever came over the wire
  const clean = useMemo(() => {
    const out: Array<{ s: AiDeclarativeSuggestion; a: DeclarativeAssertion }> = [];
    for (const s of result?.suggestions ?? []) {
      const a = sanitizeAssertion(s.assertion) as DeclarativeAssertion | null;
      if (a) out.push({ s, a });
    }
    return out;
  }, [result]);
  const fresh = clean.filter(x => !have.has(describeAssertion(x.a)));

  if (!settings.enabled) return null;
  const ready = aiFeatureReady(settings, 'assertSuggest');
  const usable = !!response && !response.error && !response.isExample && (!response.protocol || response.protocol === 'http');
  const destination = settings.baseUrl || (settings.provider === 'anthropic' ? 'Anthropic' : AI_PROVIDER_DEFAULT_BASE[settings.provider]);

  async function ask() {
    if (!response || busy) return;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setBusy(true);
    setError(null);
    dispatch({ type: 'AI_REQUEST_START', payload: 'assertSuggest' });
    try {
      // The AI routes accept 2 MB of JSON: bound the body here and say so in the result.
      const { text: sentBody, truncated } = truncateForAi(response.bodyBase64 ? '' : response.body ?? '');
      const r = await aiSuggestAssertionsDeclarative({
        request: item.request,
        name: item.name,
        response: { status: response.status, statusText: response.statusText, headers: response.headers, body: sentBody, responseTime: response.responseTime },
        existingAssertions: existing.map(a => describeAssertion(a)),
        secretValues: Array.from(buildAllSecretValues(state.environments, state.globalVariables, state.globalVariableMeta)),
      }, ac.signal);
      dispatch({ type: 'AI_REQUEST_DONE', payload: 'assertSuggest' });
      if (ac.signal.aborted) return;
      setResult(truncated ? { ...r, truncated: true } : r);
      // High confidence and stable values are ticked; the rest is the user's call.
      setChecked(new Set(r.suggestions.filter(s => s.confidence === 'high' && !s.volatile && s.kind !== 'timing').map(s => s.id)));
    } catch (err) {
      if (ac.signal.aborted) { dispatch({ type: 'AI_REQUEST_DONE', payload: 'assertSuggest' }); return; }
      const e = toAiApiError(err);
      dispatch({ type: 'AI_REQUEST_FAIL', payload: { feature: 'assertSuggest', code: e.code, message: e.message } });
      setError(neutralizeAiText(e.message || 'The AI request failed'));
    } finally {
      if (abortRef.current === ac) setBusy(false);
    }
  }

  function add() {
    const chosen = fresh.filter(x => checked.has(x.s.id)).map(x => x.a);
    if (chosen.length === 0) return;
    onAdd(chosen);
    setResult(null);
    setChecked(new Set());
  }

  const toggle = (id: string) => setChecked(prev => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const selected = fresh.filter(x => checked.has(x.s.id)).length;

  return (
    <div className="rounded border border-slate-700 bg-slate-800/40 px-2.5 py-2 space-y-1.5" data-testid="assertions-ai">
      {!ready ? (
        <p className="text-slate-500">Turn on &ldquo;Suggest assertions from a response&rdquo; in Settings &rarr; AI to get suggestions from a model.</p>
      ) : (
        <>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={ask}
              disabled={busy || !usable}
              title={usable ? 'Ask the model for assertions that fit the last response' : 'Send the request first'}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-orange-500/60 text-orange-300 hover:bg-orange-500/10 font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <IconSparkle className="w-3.5 h-3.5" />
              {busy ? 'Asking the model…' : result ? 'Ask again' : 'Suggest with AI'}
            </button>
            {busy && <button type="button" className="text-slate-400 hover:text-slate-200" onClick={() => { abortRef.current?.abort(); setBusy(false); dispatch({ type: 'AI_REQUEST_DONE', payload: 'assertSuggest' }); }}>Cancel</button>}
          </div>
          <p className="text-[11px] text-slate-500">
            {settings.sendResponseBodies === false
              ? `Sends this request without its values and only the structure of the response (types, no values) to ${destination}.`
              : `Sends this request and a truncated copy of the response to ${destination}.`}
            {' '}Credentials and secret values are redacted first. The model answers with assertions, not code; the ones that fail on this response are dropped. For scripts instead, use &ldquo;Suggest tests&rdquo; in the response panel.
          </p>
        </>
      )}
      {error && <p role="alert" className="text-red-400">{error}</p>}
      {result && (
        <>
          <p role="status" className="text-[11px] text-slate-400">
            {clean.length} suggestion{clean.length === 1 ? '' : 's'} kept
            {result.discardedCount > 0 && `, ${result.discardedCount} dropped because they failed on this response`}
            {result.truncated && '. The response was truncated before sending'}.
          </p>
          {clean.length === 0 && <p className="text-slate-500">The model had nothing to add.</p>}
          <ul className="space-y-1">
            {clean.map(({ s, a }) => {
              const already = have.has(describeAssertion(a));
              return (
                <li key={s.id} className={`rounded border px-2 py-1 ${already ? 'border-slate-800 opacity-50' : 'border-slate-700 bg-slate-900/40'}`}>
                  <label className="flex items-start gap-2 text-slate-200 cursor-pointer">
                    <input type="checkbox" className="mt-0.5 accent-orange-500" disabled={already} checked={!already && checked.has(s.id)} onChange={() => toggle(s.id)} aria-label={neutralizeAiText(s.title)} />
                    <span className="flex-1 min-w-0">
                      <span className="break-words">{neutralizeAiText(s.title)}</span>
                      <span className="ml-2 text-[10px] text-slate-500">{KIND_LABEL[s.kind] ?? s.kind}</span>
                      <span className="ml-2 text-[10px] text-orange-400 border border-orange-500/40 rounded px-1">AI</span>
                      <span className={`ml-2 text-[10px] ${CONFIDENCE_TONE[s.confidence]}`}>{s.confidence}</span>
                      {s.volatile && <span className="ml-2 text-[10px] text-amber-400" title="This value can change between runs">may change</span>}
                      {already && <span className="ml-2 text-[10px] text-slate-400">already in the list</span>}
                      <span className="block text-[11px] text-slate-500 font-mono break-words">{describeAssertion(a)}</span>
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
          <div className="flex items-center gap-3">
            <button type="button" onClick={add} disabled={selected === 0} className="px-2 py-1 rounded bg-orange-600 hover:bg-orange-500 text-white font-medium disabled:opacity-30 disabled:cursor-not-allowed">
              {selected === 0 ? 'Add' : `Add ${selected} assertion${selected === 1 ? '' : 's'}`}
            </button>
            <button type="button" className="text-slate-400 hover:text-slate-200" onClick={() => { setResult(null); setChecked(new Set()); }}>Dismiss</button>
          </div>
        </>
      )}
    </div>
  );
}
