import type { RememberOutcome, SpecSlot } from '../utils/specMemory';

interface Props {
  specText: string;
  specName: string;
  /** Text edited or pasted: `commit` is false while typing, true when the field is left. */
  onText: (text: string, commit: boolean) => void;
  onFile: (file: File | undefined) => void;
  slot: SpecSlot | undefined;
  outcome: RememberOutcome | null;
  onForget: () => void;
}

const when = (t: number) => (t ? new Date(t).toLocaleString() : '');

/** Where the specification comes from: a file, pasted text, or the one remembered for this collection. */
export default function SpecSource({ specText, specName, onText, onFile, slot, outcome, onForget }: Props) {
  return (
    <section className="space-y-2">
      <div className="flex items-center gap-3">
        <label className="px-3 py-1.5 rounded bg-slate-800 border border-slate-600 text-xs text-slate-200 hover:bg-slate-700 cursor-pointer">
          Choose a specification…
          <input
            type="file"
            accept=".json,.yaml,.yml,application/json"
            className="hidden"
            aria-label="Specification file"
            onChange={e => { onFile(e.target.files?.[0]); e.target.value = ''; }}
          />
        </label>
        <span className="text-xs text-slate-500">{specName || 'or paste a JSON / YAML OpenAPI 3.x or Swagger 2.0 document below'}</span>
      </div>
      <textarea
        value={specText}
        onChange={e => onText(e.target.value, false)}
        onBlur={e => onText(e.target.value, true)}
        spellCheck={false}
        rows={4}
        placeholder="openapi: 3.0.3&#10;paths: …"
        aria-label="Specification text"
        className="w-full bg-slate-800 border border-slate-700 rounded px-2 py-1.5 text-xs text-slate-200 font-mono focus:outline-none focus:border-orange-500"
      />
      <p className="text-[11px] text-slate-500 flex flex-wrap items-center gap-x-3 gap-y-1">
        {slot ? (
          <>
            <span>Remembered for this collection{slot.current.name ? ` (${slot.current.name})` : ''}, {when(slot.current.savedAt)}.</span>
            {slot.previous && <span>The version it replaced is kept to compare.</span>}
            <button onClick={onForget} className="text-slate-400 underline hover:text-slate-200">Forget</button>
          </>
        ) : (
          <span>The specification you load here is remembered for this collection.</span>
        )}
        <span>Kept on this device only: not exported, not synced.</span>
      </p>
      {outcome === 'too-large' && <p role="status" className="text-xs text-amber-400">This specification is too large to be remembered; it is used for this session only.</p>}
      {outcome === 'unavailable' && <p role="status" className="text-xs text-amber-400">The browser storage is full or disabled: the specification could not be remembered.</p>}
    </section>
  );
}
