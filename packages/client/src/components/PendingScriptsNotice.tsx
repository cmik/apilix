import { useEffect, useState } from 'react';
import { countWaiting, type PendingScript } from '../utils/scriptQuarantine';
import { summarizeScripts } from '../utils/scriptSummary';
import { getAgent, getSavedAgentUrl } from '../light/agent';
import { isLightMode } from '../light/mode';

/** Says that imported or synced scripts are switched off, and lets the user read all of them before enabling them. */
export default function PendingScriptsNotice({ scripts, onEnable, compact, name }: { scripts: PendingScript[]; onEnable: () => void; compact?: boolean; /** Collection, when the page shows several. */ name?: string }) {
  // What the open window shows. A sync can change the list meanwhile: only what was shown can be enabled.
  const [shown, setShown] = useState<PendingScript[] | null>(null);
  const [changed, setChanged] = useState(false);
  const show = (list: PendingScript[] | null) => { setShown(list); setChanged(false); };
  const none = scripts.length === 0;
  useEffect(() => { if (none) show(null); }, [none]); // or the window would open by itself for the next ones
  if (none) return null;
  function enable() {
    if (JSON.stringify(scripts) !== JSON.stringify(shown)) { setShown(scripts); setChanged(true); return; }
    show(null);
    onEnable();
  }
  const { count } = wordsFor(scripts);
  const read = wordsFor(shown ?? scripts);
  return (
    <>
      {compact ? (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); show(scripts); }}
          title={`${count} disabled: review`}
          className="shrink-0 rounded border border-amber-700 bg-amber-900/30 px-1 text-[10px] text-amber-300 hover:bg-amber-900/60"
        >scripts off</button>
      ) : (
        <div className="flex items-center gap-3 border-b border-amber-800 bg-amber-900/20 px-3 py-1.5 text-xs text-amber-200 shrink-0">
          <span className="flex-1">{name ? `${name}: ` : ''}{count} disabled: {scripts.length === 1 ? 'it does not run until you review it' : 'they do not run until you review them'}.</span>
          <button type="button" onClick={() => show(scripts)} className="rounded bg-amber-700 px-2 py-0.5 text-white hover:bg-amber-600">Review</button>
        </div>
      )}
      {shown && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={(e) => e.stopPropagation()}>
          <div role="dialog" aria-label={read.title} className="flex max-h-[85vh] w-full max-w-3xl flex-col rounded-lg border border-slate-700 bg-slate-900 text-slate-200 shadow-xl">
            <div className="border-b border-slate-700 px-4 py-3">
              <h3 className="text-sm font-semibold">{read.title}</h3>
              <p className="mt-1 text-xs text-slate-400">{read.these} came from a file or a sync and are not enabled on this computer.{read.scripts && ' A script acts for you: it can send requests and use your databases.'}{read.blocks && ' An AI block sends a message, with values of the flow, to the AI of your settings, at your cost.'} Enable them only if you trust where this came from.</p>
              {isLightMode() && (getAgent() || getSavedAgentUrl()) && (
                <p role="alert" className="mt-2 rounded border border-red-800 bg-red-900/30 px-2 py-1 text-xs text-red-200">A local agent is set up: with it connected, they run while the app can reach your machine, its files and databases.</p>
              )}
              {changed && <p role="alert" className="mt-2 rounded border border-amber-700 bg-amber-900/30 px-2 py-1 text-xs text-amber-200">A sync changed them while you were reading. Nothing was enabled: read them again.</p>}
              {read.scripts && <ScriptSummary scripts={shown} />}
            </div>
            <div className="flex-1 min-h-0 space-y-3 overflow-auto p-4">
              {shown.map((s, i) => (
                <div key={i}>
                  <div className="mb-1 text-xs text-slate-400 break-all">{s.where} · {s.kind}</div>
                  <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all rounded border border-slate-700 bg-slate-950 p-2 text-[11px]">{s.code}</pre>
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2 border-t border-slate-700 px-4 py-3">
              <button type="button" onClick={() => show(null)} className="rounded bg-slate-700 px-3 py-1.5 text-xs hover:bg-slate-600">Keep disabled</button>
              <button type="button" onClick={enable} className="rounded bg-orange-600 px-3 py-1.5 text-xs text-white hover:bg-orange-500">Enable {read.enable}</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/** What waits can be scripts, AI blocks or both. */
function wordsFor(waiting: PendingScript[]) {
  const blocks = waiting.some(s => s.kind === 'AI');
  const scripts = waiting.some(s => s.kind !== 'AI');
  const n = waiting.length;
  const both = blocks && scripts;
  return {
    blocks, scripts, count: countWaiting(waiting, 'new '), title: both ? 'Scripts and AI blocks to review' : blocks ? 'AI blocks to review' : 'Scripts to review',
    these: both ? 'These scripts and AI blocks' : blocks ? 'These AI blocks' : 'These scripts',
    enable: n === 1 ? (blocks ? 'this AI block' : 'this script') : both ? countWaiting(waiting) : `these ${n} ${blocks ? 'AI blocks' : 'scripts'}`,
  };
}

function ScriptSummary({ scripts }: { scripts: PendingScript[] }) {
  const signals = summarizeScripts(scripts);
  return (
    <div className="mt-2 text-xs text-slate-300">
      {signals.length > 0 && (
        <>
          <p>From reading the text, they appear to:</p>
          <ul className="ml-4 list-disc">
            {signals.map((s) => <li key={s.id}>{s.label} ({s.scripts} of {scripts.length})</li>)}
          </ul>
        </>
      )}
      <p className="mt-1 text-slate-500">This summary can miss things. Read each one before enabling it.</p>
    </div>
  );
}
