import { useRef, useState } from 'react';
import type { DataFile } from '../../utils/flowData';
import { isSecretInput } from '../../utils/flowInputs';
import { SECRET_MASK } from '../../utils/secretMask';
import { buttonClass, ICON, Svg } from './flowUi';

const ROWS_SHOWN = 5;

/** The data file of a run: chosen here, with its first rows and what the flow does with each column. */
export default function DataFileField({ file, inputs, bail, onChange, onBail }: {
  file: DataFile | null;
  /** The names of the inputs of the flow. */
  inputs: string[];
  bail: boolean;
  onChange: (file: DataFile | null) => void;
  onBail: (on: boolean) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState('');
  async function choose(chosen: File | undefined) {
    if (!chosen) return;
    setProblem('');
    try {
      const { readDataFile } = await import('../../utils/flowDataFile');
      onChange(await readDataFile(chosen));
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    }
  }
  const count = file ? `${file.rows.length} row${file.rows.length === 1 ? '' : 's'}` : '';
  return (
    <div className="space-y-2" role="group" aria-label="Data file">
      <p className="text-[11px] font-medium text-slate-300">Data file</p>
      <input ref={picker} type="file" accept=".csv,.tsv,.json,text/csv,application/json" className="hidden" data-testid="flow-data-file" onChange={e => { void choose(e.target.files?.[0]); e.target.value = ''; }} />
      <div className="flex items-center gap-2">
        {file && <span className="min-w-0 truncate text-xs text-slate-200" title={file.name}>{file.name} <span className="text-slate-400">· {count}</span></span>}
        <button type="button" className={`${buttonClass} shrink-0`} onClick={() => picker.current?.click()}>{file ? 'Change' : 'Choose a CSV or JSON file'}</button>
        {file && <button type="button" aria-label="Remove the data file" title="Remove" className="shrink-0 p-1 text-slate-300 hover:text-red-400" onClick={() => { setProblem(''); onChange(null); }}><Svg d={ICON.trash} className="h-4 w-4" /></button>}
      </div>
      {problem && <p role="alert" className="break-words text-xs text-red-300">{problem}</p>}
      {!file && <p className="text-[11px] text-slate-400">The flow runs once per row. A column gives its value to the input of the same name; any other is a variable of the flow.</p>}
      {file && (
        <>
          <div className="overflow-x-auto rounded border border-slate-700">
            <table className="w-full text-left text-[11px]" aria-label="The first rows">
              <thead className="bg-slate-800">
                <tr>{file.columns.map(name => (
                  <th key={name} scope="col" className="whitespace-nowrap px-2 py-1 font-medium text-slate-200">
                    <span className="block max-w-[14rem] truncate font-mono" title={name}>{name}</span>
                    <span className={`block text-[10px] font-normal ${inputs.includes(name) ? 'text-emerald-400' : 'text-sky-300'}`}>{inputs.includes(name) ? 'input' : 'variable'}</span>
                  </th>
                ))}</tr>
              </thead>
              <tbody>
                {file.rows.slice(0, ROWS_SHOWN).map((row, i) => (
                  <tr key={i} className="border-t border-slate-800">{row.map((value, c) => <td key={c} className="max-w-[14rem] truncate whitespace-nowrap px-2 py-1 text-slate-300">{value === null ? <span className="text-slate-500">none</span> : isSecretInput(file.columns[c]) && value ? SECRET_MASK : value.slice(0, 200)}</td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
          {file.rows.length > ROWS_SHOWN && <p className="text-[11px] text-slate-400">The first {ROWS_SHOWN} of {count}.</p>}
          {inputs.length > 0 && !file.columns.some(c => inputs.includes(c)) && <p className="text-[11px] text-amber-300">No column has the name of an input of the flow: {inputs.join(', ')}.</p>}
          <label className="flex items-center gap-2 text-xs text-slate-300"><input type="checkbox" checked={bail} onChange={e => onBail(e.target.checked)} />Stop at the first row that fails</label>
        </>
      )}
    </div>
  );
}
