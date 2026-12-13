import { useEffect, useMemo, useRef, useState } from 'react';
import { convertScript, removeTests } from '@apilix/core/assertion-convert';
import type { DeclarativeAssertion } from '../types';
import { describeAssertion } from '../utils/itemAssertions';

interface Found { name: string; assertions: DeclarativeAssertion[]; start: number; end: number }

interface Props {
  /** The test script as it is in the editor. */
  script: string;
  /** Assertions the request already has: a converted check that is already there is not added twice. */
  existing: DeclarativeAssertion[];
  /** Called once with the script without the converted tests and the complete list of assertions the request ends up with. */
  onApply: (remainingScript: string, assertions: DeclarativeAssertion[], added: number) => void;
}

/**
 * Tests tab: offers to turn the simple script tests into assertions (the Assertions tab). Only what means exactly the
 * same is offered (see @apilix/core/assertion-convert); everything else stays a script. Nothing changes until the
 * user confirms in the preview.
 */
export default function ConvertTestsBar({ script, existing, onApply }: Props) {
  // the core module is plain JavaScript: its JSDoc says `object[]` for what are clean assertions
  const found = useMemo(() => convertScript(script) as unknown as { tests: Found[]; kept: Array<{ name: string; reason: string }>; unread: string | null }, [script]);
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  if (found.tests.length === 0 && !message) return null;
  return (
    <div className="mb-2 shrink-0" data-testid="convert-tests">
      {found.tests.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded border border-slate-700 bg-slate-800/60 px-2.5 py-1.5 text-xs text-slate-300">
          <span>
            {found.tests.length === 1 ? '1 test' : `${found.tests.length} tests`} can become assertions: the same checks, built from a form instead of a script.
          </span>
          <button type="button" onClick={() => { setMessage(null); setOpen(true); }} className="px-2 py-0.5 rounded border border-orange-500/60 text-orange-300 hover:bg-orange-500/10 font-medium">
            Convert to assertions…
          </button>
        </div>
      )}
      {message && <p role="status" className="mt-1 text-xs text-green-400">{message}</p>}
      {open && (
        <ConvertDialog
          script={script}
          tests={found.tests}
          kept={found.kept}
          unread={found.unread}
          existing={existing}
          onClose={() => setOpen(false)}
          onApply={(remaining, assertions, tests, added) => {
            onApply(remaining, assertions, added);
            setOpen(false);
            setMessage(`${tests} test${tests === 1 ? '' : 's'} converted into ${added} assertion${added === 1 ? '' : 's'}. Save the request to keep the change to the script.`);
          }}
        />
      )}
    </div>
  );
}

function ConvertDialog({ script, tests, kept, unread, existing, onClose, onApply }: {
  script: string;
  tests: Found[];
  kept: Array<{ name: string; reason: string }>;
  unread: string | null;
  existing: DeclarativeAssertion[];
  onClose: () => void;
  onApply: (remaining: string, assertions: DeclarativeAssertion[], tests: number, added: number) => void;
}) {
  const [checked, setChecked] = useState<Set<number>>(() => new Set(tests.map((_, i) => i)));
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { closeRef.current?.focus(); }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  // only an assertion that runs counts as already there: a switched-off one would not check anything once the test is gone
  const have = new Set(existing.filter(a => a.enabled !== false).map(a => describeAssertion(a)));
  const switchedOff = new Set(existing.filter(a => a.enabled === false).map(a => describeAssertion(a)));
  const chosen = tests.filter((_, i) => checked.has(i));
  const toggle = (i: number) => setChecked(prev => { const next = new Set(prev); if (next.has(i)) next.delete(i); else next.add(i); return next; });

  function apply() {
    const seen = new Set(have);
    const turnOn = new Set<string>();
    const added: DeclarativeAssertion[] = [];
    for (const t of chosen) {
      for (const a of t.assertions) {
        const key = describeAssertion(a);
        if (seen.has(key)) continue;
        seen.add(key);
        if (switchedOff.has(key)) turnOn.add(key); // the same check exists but is off: switch it on instead of adding a twin
        else added.push(a);
      }
    }
    const revived = existing.map(a => {
      if (a.enabled !== false || !turnOn.has(describeAssertion(a))) return a;
      const { enabled: _off, ...on } = a;
      void _off;
      return on as DeclarativeAssertion;
    });
    const all = [...revived, ...added];
    onApply(removeTests(script, chosen), all, chosen.length, added.length + turnOn.size);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-label="Convert tests to assertions" className="bg-slate-900 border border-slate-700 rounded-lg shadow-2xl w-full max-w-2xl mx-4 max-h-[85vh] flex flex-col">
        <div className="flex items-start justify-between px-4 py-3 border-b border-slate-700 shrink-0">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">Convert tests to assertions</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Each ticked test is removed from the script and replaced by the assertions below, which give the same verdict on any response.
              Their name becomes the description of the assertion. Nothing changes until you click Convert.
            </p>
          </div>
          <button ref={closeRef} type="button" onClick={onClose} aria-label="Close" className="text-slate-500 hover:text-slate-200 text-xl leading-none px-1">×</button>
        </div>

        <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3 text-xs">
          <ul className="space-y-2">
            {tests.map((t, i) => (
              <li key={`${t.start}`} className="rounded border border-slate-700 bg-slate-800/40 px-2.5 py-1.5">
                <label className="flex items-start gap-2 text-slate-200 cursor-pointer">
                  <input type="checkbox" className="mt-0.5 accent-orange-500" checked={checked.has(i)} onChange={() => toggle(i)} aria-label={t.name} />
                  <span className="flex-1 min-w-0">
                    <span className="break-words font-medium">{t.name}</span>
                    <ul className="mt-1 space-y-0.5">
                      {t.assertions.map((a, k) => {
                        const text = describeAssertion(a);
                        return (
                          <li key={k} className="text-[11px] font-mono text-slate-400 break-words">
                            → {text}{have.has(text) && <span className="ml-2 text-slate-500 font-sans">(already in the list)</span>}
                            {switchedOff.has(text) && <span className="ml-2 text-amber-400 font-sans">(in the list but switched off: it will be switched on)</span>}
                          </li>
                        );
                      })}
                    </ul>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          {kept.length > 0 && (
            <div>
              <h3 className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-1">Stay as scripts</h3>
              <ul className="space-y-0.5 text-slate-500">
                {kept.map((k, i) => <li key={i} className="break-words"><span className="text-slate-300">{k.name}</span> — {k.reason}</li>)}
              </ul>
            </div>
          )}
          {unread && <p className="text-amber-400">{unread}.</p>}
        </div>

        <div className="px-4 py-3 border-t border-slate-700 flex items-center justify-between gap-2 shrink-0">
          <div className="flex gap-3 text-xs">
            <button type="button" className="text-slate-400 hover:text-slate-200" onClick={() => setChecked(new Set(tests.map((_, i) => i)))}>Select all</button>
            <button type="button" className="text-slate-400 hover:text-slate-200" onClick={() => setChecked(new Set())}>Select none</button>
          </div>
          <div className="flex gap-2">
            <button type="button" onClick={onClose} className="px-3 py-1.5 text-xs rounded bg-slate-700 hover:bg-slate-600 border border-slate-600 text-slate-300 hover:text-slate-100 font-medium">Cancel</button>
            <button type="button" onClick={apply} disabled={chosen.length === 0} className="px-3 py-1.5 text-xs rounded bg-orange-600 hover:bg-orange-500 text-white font-medium disabled:opacity-30 disabled:cursor-not-allowed">
              {chosen.length === 0 ? 'Convert' : `Convert ${chosen.length} test${chosen.length === 1 ? '' : 's'}`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
