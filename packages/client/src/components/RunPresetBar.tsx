import { useEffect, useState } from 'react';
import type { RunPreset } from '../types';
import { presetNameTaken, MAX_PRESETS, MAX_NAME } from '../utils/runPresets';

interface Props {
  presets: RunPreset[];
  /** Preset last applied or saved, if any. */
  activeId: string | null;
  onApply: (id: string) => void;
  onSaveNew: (name: string) => void;
  onUpdate: (id: string) => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
}

type Mode = { kind: 'idle' } | { kind: 'new' } | { kind: 'rename' } | { kind: 'delete' };

const inputCls = 'flex-1 min-w-0 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-orange-500';
const linkCls = 'text-xs text-orange-400 hover:text-orange-300 transition-colors disabled:text-slate-600 disabled:cursor-not-allowed';
const mutedCls = 'text-xs text-slate-500 hover:text-slate-300 transition-colors';

/** Run presets of a collection: apply one, save the Runner's settings as a preset, update, rename, delete. */
export default function RunPresetBar({ presets, activeId, onApply, onSaveNew, onUpdate, onRename, onDelete }: Props) {
  const [mode, setMode] = useState<Mode>({ kind: 'idle' });
  const [name, setName] = useState('');
  const active = presets.find(p => p.id === activeId) ?? null;

  // Leave any edit when the preset it was about goes away.
  useEffect(() => {
    if (!active && (mode.kind === 'rename' || mode.kind === 'delete')) setMode({ kind: 'idle' });
  }, [active, mode.kind]);

  const trimmed = name.trim();
  const nameError = !trimmed
    ? 'Enter a name.'
    : presetNameTaken(presets, trimmed, mode.kind === 'rename' ? active?.id : undefined)
      ? 'A preset already has this name.'
      : null;

  function submitName() {
    if (nameError) return;
    if (mode.kind === 'new') onSaveNew(trimmed);
    else if (mode.kind === 'rename' && active) onRename(active.id, trimmed);
    setMode({ kind: 'idle' });
  }

  function startEdit(kind: 'new' | 'rename') {
    setName(kind === 'rename' && active ? active.name : '');
    setMode({ kind });
  }

  if (mode.kind === 'new' || mode.kind === 'rename') {
    return (
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <label htmlFor="runPresetName" className="text-xs text-slate-400 shrink-0">
            {mode.kind === 'new' ? 'New preset' : 'Rename preset'}
          </label>
          <input
            id="runPresetName"
            autoFocus
            value={name}
            maxLength={MAX_NAME}
            placeholder="e.g. Smoke tests"
            onChange={e => setName(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') { e.preventDefault(); submitName(); }
              if (e.key === 'Escape') { e.preventDefault(); setMode({ kind: 'idle' }); }
            }}
            className={inputCls}
          />
          <button onClick={submitName} disabled={!!nameError} className={linkCls}>Save</button>
          <button onClick={() => setMode({ kind: 'idle' })} className={mutedCls}>Cancel</button>
        </div>
        {nameError && trimmed && <p className="text-xs text-red-400">{nameError}</p>}
      </div>
    );
  }

  if (mode.kind === 'delete' && active) {
    return (
      <div className="flex items-center gap-2">
        <span className="text-xs text-slate-300 flex-1 truncate">Delete the preset "{active.name}"?</span>
        <button
          onClick={() => { onDelete(active.id); setMode({ kind: 'idle' }); }}
          className="text-xs text-red-400 hover:text-red-300 transition-colors"
        >
          Delete
        </button>
        <button onClick={() => setMode({ kind: 'idle' })} className={mutedCls}>Cancel</button>
      </div>
    );
  }

  const full = presets.length >= MAX_PRESETS;
  return (
    <div className="flex items-center gap-2 flex-wrap">
      <label htmlFor="runPreset" className="text-xs text-slate-400 shrink-0">Preset</label>
      <select
        id="runPreset"
        value={active?.id ?? ''}
        onChange={e => { if (e.target.value) onApply(e.target.value); }}
        disabled={presets.length === 0}
        title="Apply a saved selection and run options. Presets are stored in the collection and also work with 'apilix run --preset'."
        className="flex-1 min-w-[8rem] bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-orange-500 disabled:text-slate-500"
      >
        <option value="">{presets.length === 0 ? 'No presets yet' : 'Choose a preset…'}</option>
        {presets.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <button
        onClick={() => startEdit('new')}
        disabled={full}
        title={full ? `A collection holds at most ${MAX_PRESETS} presets.` : 'Save the current selection and options as a new preset'}
        className={linkCls}
      >
        Save as…
      </button>
      {active && (
        <>
          <button onClick={() => onUpdate(active.id)} title="Replace this preset with the current selection and options" className={linkCls}>
            Update
          </button>
          <button onClick={() => startEdit('rename')} className={mutedCls}>Rename</button>
          <button onClick={() => setMode({ kind: 'delete' })} className={mutedCls}>Delete</button>
        </>
      )}
    </div>
  );
}
