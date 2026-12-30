import { useEffect, useMemo, useRef, useState } from 'react';
import { isActive, type FlowRun, type RowRun } from '../../utils/flowRun';
import { rowTexts } from '../../utils/flowData';
import { buttonClass, fieldClass, ICON, Svg } from './flowUi';

/** More would not be read next to the steps. */
const COLUMNS_SHOWN = 4;
const TONE: Record<RowRun['status'], string> = { passed: 'text-emerald-400', failed: 'text-red-400', stopped: 'text-slate-400' };
const MARK: Record<RowRun['status'], string> = { passed: '✓', failed: '✗', stopped: '–' };

/** The rows of a run with a data file: one is chosen, to see its steps. */
export default function FlowRows({ run, shown, phone, mask, onRow, onRerun }: {
  run: FlowRun;
  /** The row whose steps are shown. */
  shown?: number;
  phone: boolean;
  /** None when the user chose to see the secret values. */
  mask?: (text: string) => string;
  onRow?: (row: number | undefined) => void;
  onRerun?: (rows: number[]) => void;
}) {
  const [onlyFailed, setOnlyFailed] = useState(false);
  const data = run.data!;
  const active = isActive(run);
  const failed = data.rows.filter(r => r.status !== 'passed');
  const rows = onlyFailed && failed.length > 0 ? failed : data.rows;
  const list = useRef<HTMLDivElement>(null);
  // follow the run, unless the user looks at a row
  useEffect(() => { if (active && run.chosenRow === undefined && list.current) list.current.scrollTop = list.current.scrollHeight; }, [data.rows.length, active, run.chosenRow]);
  // the row that is shown stays in view
  useEffect(() => {
    const [box, line] = [list.current, list.current?.querySelector<HTMLElement>('tr[data-shown]')];
    if (!box || !line) return;
    const head = box.querySelector('thead')?.clientHeight ?? 0;
    if (line.offsetTop - head < box.scrollTop) box.scrollTop = line.offsetTop - head;
    else if (line.offsetTop + line.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = line.offsetTop + line.offsetHeight - box.clientHeight;
  }, [shown, active, onlyFailed]);
  const known = useMemo(() => new Map<RowRun['values'], string[]>(), [mask, data.columns]); // eslint-disable-line react-hooks/exhaustive-deps
  const cell = (r: RowRun, c: number): string => {
    let texts = known.get(r.values);
    if (!texts) known.set(r.values, texts = rowTexts(data.columns, r.values.slice(0, data.columns.length), !!mask, mask));
    return texts[c] ?? '';
  };
  const now = active && run.row !== undefined ? run.row : undefined;
  const again = !active && onRerun && failed.length > 0 && (
    <button type="button" className={`${buttonClass} ml-auto shrink-0`} title="Run the rows that failed again" onClick={() => onRerun(failed.map(r => r.row))}><Svg d={ICON.play} className="h-3 w-3" />Run {failed.length === 1 ? 'it' : `the ${failed.length}`} again</button>
  );
  const filter = failed.length > 0 && <label className="flex shrink-0 items-center gap-1.5 text-[11px] text-slate-300"><input type="checkbox" checked={onlyFailed} onChange={e => setOnlyFailed(e.target.checked)} />Failed only ({failed.length})</label>;
  if (phone) {
    return (
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-slate-700 px-3 py-2">
        <select aria-label="Row" className={`${fieldClass} min-h-9 min-w-0 flex-1 basis-40`} value={active && run.chosenRow === undefined ? '' : shown ?? ''} onChange={e => onRow?.(e.target.value ? Number(e.target.value) : undefined)}>
          {active && <option value="">{now === undefined ? 'Starting…' : `Row ${now}, running`}</option>}
          {(rows.some(r => r.row === shown) || active ? rows : data.rows.filter(r => r.row === shown || rows.includes(r))).map(r => <option key={r.row} value={r.row}>{`${MARK[r.status]} Row ${r.row}${cell(r, 0) ? ` · ${cell(r, 0).slice(0, 40)}` : ''}`}</option>)}
        </select>
        {filter}
        {again}
      </div>
    );
  }
  return (
    <div className="flex w-[34%] max-w-xl shrink-0 flex-col border-r border-slate-700" data-testid="flow-rows">
      {(filter || again) && <div className="flex items-center gap-2 border-b border-slate-800 px-3 py-1">{filter}{again}</div>}
      <div ref={list} className="relative min-h-0 flex-1 overflow-auto">
        <table className="w-full text-left text-xs" aria-label="Rows">
          <thead className="sticky top-0 bg-slate-900 text-[10px] text-slate-400">
            <tr><th scope="col" className="px-3 py-1 font-medium">Row</th>{data.columns.slice(0, COLUMNS_SHOWN).map(name => <th key={name} scope="col" className="max-w-[10rem] truncate px-2 py-1 font-mono font-medium" title={name}>{name}</th>)}<th scope="col" className="px-3 py-1 text-right font-medium">ms</th></tr>
          </thead>
          <tbody>
            {rows.map(r => {
              const chosen = r.row === shown && (!active || run.chosenRow !== undefined);
              return (
                <tr key={r.row} data-shown={chosen || undefined} className={`cursor-pointer hover:bg-slate-800 ${chosen ? 'bg-slate-800' : ''}`} onClick={() => onRow?.(r.row)}>
                  <td className="whitespace-nowrap px-3 py-0.5"><button type="button" aria-label={`Row ${r.row}, ${r.status}`} aria-current={chosen || undefined} className="tabular-nums text-slate-200"><span className={TONE[r.status]}>{MARK[r.status]}</span> {r.row}</button></td>
                  {data.columns.slice(0, COLUMNS_SHOWN).map((name, c) => <td key={name} className="max-w-[10rem] truncate px-2 py-0.5 text-slate-300" title={cell(r, c)}>{cell(r, c)}</td>)}
                  <td className="px-3 py-0.5 text-right text-[10px] tabular-nums text-slate-500">{r.durationMs}</td>
                </tr>
              );
            })}
            {now !== undefined && !data.rows.some(r => r.row === now) && <tr className={`cursor-pointer hover:bg-slate-800 ${run.chosenRow === undefined ? 'bg-slate-800' : ''}`} onClick={() => onRow?.(undefined)}><td colSpan={COLUMNS_SHOWN + 2} className="px-3 py-0.5"><button type="button" className="text-orange-400">Row {now}, {run.status}</button></td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
