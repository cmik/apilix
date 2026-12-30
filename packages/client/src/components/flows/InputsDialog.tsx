import { useState, type FormEvent } from 'react';
import type { VariableSuggestion } from '../../utils/variableAutocomplete';
import { isSecretInput } from '../../utils/flowInputs';
import VarInput from '../VarInput';
import type { DataFile } from '../../utils/flowData';
import DataFileField from './DataFileField';
import { buttonClass, fieldClass, ICON, primaryClass, Svg } from './flowUi';

/** Asks the values of the inputs and the data file before a run. The Start block is not changed. */
export default function InputsDialog({ name, inputs, last, data, suggestions, onRun, onCancel }: {
  name: string;
  /** With the default value of each. */
  inputs: Array<{ name: string; value: string; description?: string }>;
  /** What was typed for the run before. */
  last: Record<string, string>;
  /** The data file of the run before. */
  data?: { file: DataFile; bail: boolean };
  suggestions: VariableSuggestion[];
  onRun: (values: Record<string, string>, data?: { file: DataFile; bail: boolean }) => void;
  onCancel: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(inputs.map(i => [i.name, Object.prototype.hasOwnProperty.call(last, i.name) ? last[i.name] : ''])));
  const [file, setFile] = useState<DataFile | null>(data?.file ?? null);
  const [bail, setBail] = useState(data?.bail ?? false);
  const [reading, setReading] = useState(false);
  /** Every row gives it its value: what was typed before must not be used without being seen. */
  const fromFile = (input: string) => { const c = file?.columns.indexOf(input) ?? -1; return c >= 0 && file!.rows.every(row => row[c] !== null); };
  const filled = Object.values(values).some(v => v !== '');
  function submit(e: FormEvent) { e.preventDefault(); if (reading) return; onRun(Object.fromEntries(Object.entries(values).map(([k, v]) => [k, fromFile(k) ? '' : v])), file ? { file, bail } : undefined); }
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onMouseDown={e => { if (e.target === e.currentTarget) onCancel(); }} onKeyDown={e => { if (e.key === 'Escape' && !e.defaultPrevented) onCancel(); }}>
      <form role="dialog" aria-modal="true" aria-label={`Run ${name}`} className={`flex max-h-full w-full ${file ? 'max-w-2xl' : 'max-w-md'} flex-col rounded-lg border border-slate-700 bg-slate-900 shadow-2xl`} onSubmit={submit}>
        <div className="border-b border-slate-700 px-4 py-3">
          <h2 className="truncate text-sm font-semibold text-slate-100">Run {name}</h2>
          {inputs.length > 0 && <p className="mt-1 text-[11px] text-slate-400">Values for this run only. An empty field keeps the default value.</p>}
        </div>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
          {inputs.map((input, i) => {
            const secret = isSecretInput(input.name);
            if (fromFile(input.name)) return <p key={input.name} className="break-all text-[11px] text-slate-400"><span className="font-mono font-medium text-slate-300">{input.name}</span> comes from the data file</p>;
            return (
              <div key={input.name} className="space-y-1">
              <label className="block space-y-1">
                <span className="block break-all font-mono text-[11px] font-medium text-slate-300">{input.name}</span>
                <VarInput autoFocus={i === 0} aria-label={input.name} type={secret ? 'password' : undefined} autoComplete={secret ? 'new-password' : 'off'} className={fieldClass} value={values[input.name]} variableSuggestions={suggestions}
                  placeholder={secret && input.value ? 'the default value' : input.value || 'empty by default'} onChange={value => setValues(v => ({ ...v, [input.name]: value }))} />
              </label>
              {file?.columns.includes(input.name) && <p className="text-[11px] text-amber-300">For the rows of the file without this value.</p>}
              {input.description && <p className="break-words text-[11px] text-slate-400">{input.description}</p>}
              </div>
            );
          })}
          <DataFileField file={file} inputs={inputs.map(i => i.name)} bail={bail} reading={reading} onReading={setReading} onChange={setFile} onBail={setBail} />
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-slate-700 px-4 py-3">
          {filled && <button type="button" className={`${buttonClass} mr-auto`} onClick={() => setValues(v => Object.fromEntries(Object.keys(v).map(k => [k, ''])))}>Use the default values</button>}
          <button type="button" className={buttonClass} onClick={onCancel}>Cancel</button>
          <button type="submit" disabled={reading} className={primaryClass}><Svg d={ICON.play} className="h-3.5 w-3.5" />{file ? `Run ${file.rows.length} row${file.rows.length === 1 ? '' : 's'}` : 'Run'}</button>
        </div>
      </form>
    </div>
  );
}
