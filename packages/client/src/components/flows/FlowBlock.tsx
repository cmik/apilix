import { createContext, memo, useContext, useEffect, useSyncExternalStore } from 'react';
import { Handle, Position, type Node, type NodeProps, useUpdateNodeInternals } from '@xyflow/react';
import { isEntry, nodeLabel, outputsOf } from '@apilix/core/flow-model';
import type { FlowNode } from '../../types';
import { blockOf, getFlowRun, shownFlowRun, subscribeFlowRuns } from '../../utils/flowRun';
import { BLOCKS, BlockIcon, blockSummary, ICON, outputLabel, Svg } from './flowUi';

export type BlockNode = Node<{ node: FlowNode; runKey: string; /** Method and collection of a request block. */ detail?: string; problems: string[]; warning: boolean; /** false: kept, but the runs do not pause there. */ breakpoint?: boolean }, 'block'>;

/** On a phone a link is not drawn with the finger: an output has a button that adds the next block, and one that asks for it. */
export interface TouchOutputs { taken: ReadonlySet<string>; linking: string | null; /** seen from too far to tap one output */ small: boolean; onAdd: (id: string, out: string) => void; onLink: (id: string, out: string) => void }
/** Under this zoom the outputs are too small for a finger: a tap is for the whole block. */
export const TOUCH_ZOOM = 0.6;
export const TouchContext = createContext<TouchOutputs | null>(null);

const OUTPUT_TONE: Record<string, string> = { success: 'text-emerald-400', ready: 'text-emerald-400', timeout: 'text-amber-400', true: 'text-emerald-400', failure: 'text-red-400', false: 'text-red-400' };
const HANDLE = '!h-3 !w-3 !rounded-full !border-2 !border-slate-900 !bg-slate-400 hover:!bg-orange-500';

/** A block on the canvas. It reads its own state in the run, so that a step redraws one block and not the canvas. */
function FlowBlock({ id, data, selected, isConnectable }: NodeProps<BlockNode>) {
  const { node, runKey, detail, problems, warning, breakpoint } = data;
  const run = useSyncExternalStore(subscribeFlowRuns, () => shownFlowRun(getFlowRun(runKey))?.nodes.get(id));
  const pausedHere = useSyncExternalStore(subscribeFlowRuns, () => { const at = getFlowRun(runKey)?.at; return !!at && blockOf(at) === id; });
  const touch = useContext(TouchContext);
  const outs = outputsOf(node);
  // cases that are moved keep the size of the block: the canvas must be told that the links leave from elsewhere
  const order = node.type === 'switch' ? outs.join() : '';
  const measure = useUpdateNodeInternals();
  useEffect(() => { if (order) measure(id); }, [order, id, measure]);
  const kind = BLOCKS[node.type];
  const name = nodeLabel(node);
  const summary = detail ?? blockSummary(node);
  const border = pausedHere ? 'border-amber-300 ring-4 ring-amber-300/40' : run?.state === 'running' ? 'border-orange-400 animate-pulse' : run?.state === 'failed' ? 'border-red-500' : run?.state === 'ok' ? 'border-emerald-500' : problems.length > 0 && !warning ? 'border-amber-600' : 'border-slate-600';
  return (
    <div className={`w-52 rounded-lg border bg-slate-800 text-xs shadow-lg ${border} ${selected && !pausedHere ? 'ring-2 ring-orange-500' : ''}`} data-block={node.type} data-run={run?.state} data-paused={pausedHere || undefined}>
      {breakpoint !== undefined && <span role="img" aria-label={breakpoint ? 'Breakpoint' : 'Disabled breakpoint'} title={breakpoint ? 'Runs pause before this block' : 'Disabled breakpoint'} className={`absolute -left-1.5 -top-1.5 z-10 h-3.5 w-3.5 rounded-full border-2 ${breakpoint ? 'border-slate-900 bg-red-500' : 'border-red-500 bg-slate-900'}`} />}
      {!isEntry(node) && <Handle type="target" position={Position.Left} isConnectable={isConnectable} className={HANDLE} />}
      <div className="flex items-center gap-2 px-3 pt-2">
        <span className={kind?.text ?? 'text-slate-400'}><BlockIcon type={node.type} /></span>
        <span className="min-w-0 flex-1 truncate font-medium text-slate-100" title={name}>{name}</span>
        {typeof node.note === 'string' && node.note.trim() && <span role="img" aria-label={`Note: ${node.note}`} title={node.note} className="shrink-0 text-sky-300"><Svg d={ICON.note} className="h-3.5 w-3.5" /></span>}
        {problems.length > 0 && <span role="img" aria-label={warning ? 'Warning' : 'Problem'} title={problems.join('\n')} className={`shrink-0 font-bold ${warning ? 'text-slate-400' : 'text-amber-300'}`}>!</span>}
      </div>
      <div className="flex min-h-[1.25rem] items-center gap-2 px-3 pb-1.5 pt-0.5 text-[10px] text-slate-400">
        <span className="min-w-0 flex-1 truncate" title={summary}>{name === kind?.label ? summary : `${kind?.label ?? 'Unknown block'}${summary ? ` · ${summary}` : ''}`}</span>
        {run && run.count > 0 && <span className={`shrink-0 tabular-nums ${run.state === 'failed' ? 'text-red-400' : 'text-slate-400'}`}>{run.status !== undefined ? `${run.status} · ` : ''}{run.ms} ms{run.count > 1 ? ` · ×${run.count}` : ''}</span>}
      </div>
      {touch && outs.map(out => {
        const label = outputLabel(node, out) || 'next';
        const linking = touch.linking === `${out} ${id}`;
        return (
          <div key={out} className={`relative flex h-8 items-stretch justify-end border-t border-slate-700/60 pr-2 text-[11px] ${touch.small ? 'pointer-events-none' : ''} ${OUTPUT_TONE[out] ?? 'text-slate-400'}`}>
            <button type="button" aria-pressed={linking} aria-label={`Link ${label} of ${name}`} className={`nodrag min-w-0 flex-1 truncate px-3 text-right ${linking ? 'bg-orange-600 text-white' : ''}`} onClick={e => { e.stopPropagation(); touch.onLink(id, out); }}>{label}</button>
            {!touch.taken.has(`${out} ${id}`) && <button type="button" aria-label={`Add after ${label} of ${name}`} className="nodrag flex w-10 items-center justify-center text-orange-400" onClick={e => { e.stopPropagation(); touch.onAdd(id, out); }}><Svg d={ICON.plus} className="h-4 w-4" /></button>}
            <Handle type="source" id={out} position={Position.Right} isConnectable={false} className={HANDLE} />
          </div>
        );
      })}
      {!touch && outs.map(out => (
        <div key={out} className={`relative h-5 pl-3 pr-3 text-right text-[10px] leading-5 ${OUTPUT_TONE[out] ?? 'text-slate-400'} ${outputLabel(node, out) ? 'border-t border-slate-700/60' : '-mt-5'}`}>
          <span className="block truncate" title={outputLabel(node, out)}>{outputLabel(node, out)}</span>
          <Handle type="source" id={out} position={Position.Right} isConnectable={isConnectable} className={HANDLE} aria-label={`Output ${outputLabel(node, out) || out}`} />
        </div>
      ))}
    </div>
  );
}

export default memo(FlowBlock);
