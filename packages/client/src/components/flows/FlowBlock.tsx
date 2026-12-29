import { memo, useSyncExternalStore } from 'react';
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { nodeLabel } from '@apilix/core/flow-model';
import type { FlowNode } from '../../types';
import { outputsOf } from '../../utils/flowEdit';
import { getFlowRun, subscribeFlowRuns } from '../../utils/flowRun';
import { BLOCKS, BlockIcon, blockSummary, OUTPUT_LABEL } from './flowUi';

export type BlockNode = Node<{ node: FlowNode; runKey: string; /** Method and collection of a request block. */ detail?: string; problems: string[]; warning: boolean }, 'block'>;

const OUTPUT_TONE: Record<string, string> = { success: 'text-emerald-400', true: 'text-emerald-400', failure: 'text-red-400', false: 'text-red-400' };
const HANDLE = '!h-3 !w-3 !rounded-full !border-2 !border-slate-900 !bg-slate-400 hover:!bg-orange-500';

/** A block on the canvas. It reads its own state in the run, so that a step redraws one block and not the canvas. */
function FlowBlock({ id, data, selected, isConnectable }: NodeProps<BlockNode>) {
  const { node, runKey, detail, problems, warning } = data;
  const run = useSyncExternalStore(subscribeFlowRuns, () => getFlowRun(runKey)?.nodes.get(id));
  const kind = BLOCKS[node.type];
  const name = nodeLabel(node);
  const summary = detail ?? blockSummary(node);
  const border = run?.state === 'running' ? 'border-orange-400 animate-pulse' : run?.state === 'failed' ? 'border-red-500' : run?.state === 'ok' ? 'border-emerald-500' : problems.length > 0 && !warning ? 'border-amber-600' : 'border-slate-600';
  return (
    <div className={`w-52 rounded-lg border bg-slate-800 text-xs shadow-lg ${border} ${selected ? 'ring-2 ring-orange-500' : ''}`} data-block={node.type} data-run={run?.state}>
      {node.type !== 'start' && <Handle type="target" position={Position.Left} isConnectable={isConnectable} className={HANDLE} />}
      <div className="flex items-center gap-2 px-3 pt-2">
        <span className={kind?.text ?? 'text-slate-400'}><BlockIcon type={node.type} /></span>
        <span className="min-w-0 flex-1 truncate font-medium text-slate-100" title={name}>{name}</span>
        {problems.length > 0 && <span role="img" aria-label={warning ? 'Warning' : 'Problem'} title={problems.join('\n')} className={`shrink-0 font-bold ${warning ? 'text-slate-400' : 'text-amber-300'}`}>!</span>}
      </div>
      <div className="flex min-h-[1.25rem] items-center gap-2 px-3 pb-1.5 pt-0.5 text-[10px] text-slate-400">
        <span className="min-w-0 flex-1 truncate" title={summary}>{name === kind?.label ? summary : `${kind?.label ?? 'Unknown block'}${summary ? ` · ${summary}` : ''}`}</span>
        {run && run.count > 0 && <span className={`shrink-0 tabular-nums ${run.state === 'failed' ? 'text-red-400' : 'text-slate-400'}`}>{run.status !== undefined ? `${run.status} · ` : ''}{run.ms} ms{run.count > 1 ? ` · ×${run.count}` : ''}</span>}
      </div>
      {outputsOf(node.type).map(out => (
        <div key={out} className={`relative h-5 pr-3 text-right text-[10px] leading-5 ${OUTPUT_TONE[out] ?? 'text-slate-400'} ${OUTPUT_LABEL[out] ? 'border-t border-slate-700/60' : '-mt-5'}`}>
          {OUTPUT_LABEL[out]}
          <Handle type="source" id={out} position={Position.Right} isConnectable={isConnectable} className={HANDLE} aria-label={`Output ${OUTPUT_LABEL[out] || out}`} />
        </div>
      ))}
    </div>
  );
}

export default memo(FlowBlock);
