import type { ReactNode } from 'react';
import { caseLabel, MAX_BRANCHES } from '@apilix/core/flow-model';
import type { FlowNode, FlowNodeType } from '../../types';

/** How each kind of block looks and is explained. */
export const BLOCKS: Record<FlowNodeType, { label: string; help: string; dot: string; text: string; icon: ReactNode }> = {
  start: { label: 'Start', help: 'Where the flow begins: its inputs and its environment', dot: 'bg-emerald-500', text: 'text-emerald-400', icon: <path d="M8 5v14l11-7z" /> },
  request: { label: 'Request', help: 'Send a request of a collection', dot: 'bg-orange-500', text: 'text-orange-400', icon: <path d="M4 12h14m-6-6 6 6-6 6" /> },
  wait: { label: 'Wait until', help: 'Send a request again and again until its response is the one expected', dot: 'bg-yellow-500', text: 'text-yellow-300', icon: <path d="M7 3h10M7 21h10M8 3c0 5 8 6 8 9s-8 4-8 9M16 3c0 5-8 6-8 9s8 4 8 9" /> },
  condition: { label: 'Condition', help: 'Go one way or the other, after the response or a variable', dot: 'bg-sky-500', text: 'text-sky-300', icon: <path d="M4 12h6m0 0 8-6m-8 6 8 6" /> },
  switch: { label: 'Switch', help: 'Go one of several ways, after a value: the first case that is true, or “other”', dot: 'bg-lime-500', text: 'text-lime-300', icon: <path d="M4 12h5m0 0 6-7h5M9 12h11M9 12l6 7h5" /> },
  loop: { label: 'Loop', help: 'Do the same thing for each item of a list, or a number of times', dot: 'bg-purple-500', text: 'text-purple-400', icon: <path d="M4 9a8 8 0 0 1 14-2l2 2m0-5v5h-5M20 15a8 8 0 0 1-14 2l-2-2m0 5v-5h5" /> },
  parallel: { label: 'Parallel', help: 'Do several things at the same time, then go on when all are done', dot: 'bg-teal-500', text: 'text-teal-300', icon: <path d="M4 12h4m0 0V6h12M8 12h12M8 12v6h12" /> },
  flow: { label: 'Flow', help: 'Run another flow of this workspace, and use the values it returns', dot: 'bg-indigo-500', text: 'text-indigo-300', icon: <path d="M4 4h6v6H4zM14 14h6v6h-6zM7 10v4a3 3 0 0 0 3 3h4" /> },
  script: { label: 'Script', help: 'Compute, check or send with JavaScript, using the variables and responses of the flow', dot: 'bg-pink-500', text: 'text-pink-300', icon: <path d="M8 7l-5 5 5 5M16 7l5 5-5 5" /> },
  ai: { label: 'AI', help: 'Send a message to the AI of the settings, and use its answer in the next blocks', dot: 'bg-fuchsia-500', text: 'text-fuchsia-300', icon: <path d="M12 4l1.8 5.2L19 11l-5.2 1.8L12 18l-1.8-5.2L5 11l5.2-1.8zM19 16v4M17 18h4" /> },
  variable: { label: 'Variable', help: 'Keep a value of a response, or any text, for the next blocks', dot: 'bg-amber-500', text: 'text-amber-300', icon: <path d="M8 4c-3 0-1 7-4 8 3 1 1 8 4 8m8-16c3 0 1 7 4 8-3 1-1 8-4 8" /> },
  delay: { label: 'Delay', help: 'Wait before going on', dot: 'bg-slate-500', text: 'text-slate-400', icon: <path d="M12 7v5l3 2m6-2a9 9 0 1 1-18 0 9 9 0 0 1 18 0z" /> },
  end: { label: 'End', help: 'Stop here, as a success or a failure', dot: 'bg-red-500', text: 'text-red-400', icon: <path d="M6 6h12v12H6z" /> },
  cleanup: { label: 'Cleanup', help: 'What to run at the end of the flow, whatever happened: delete the test data, sign out…', dot: 'bg-cyan-500', text: 'text-cyan-300', icon: <path d="M19 4 12 12M9 11l5 5M8 10c-1 4-3 6-5 7l6 4c3-1 5-3 6-6z" /> },
};

export const OUTPUT_LABEL: Record<string, string> = { next: '', success: 'success', failure: 'failure', ready: 'ready', timeout: 'timeout', true: 'true', false: 'false', each: 'each item', done: 'when done', ...Object.fromEntries(Array.from({ length: MAX_BRANCHES }, (_, i) => [`b${i + 1}`, `branch ${i + 1}`])) };

/** What stands on an output of a block: a case of a Switch block goes by its name, or by what it compares with. */
export function outputLabel(node: FlowNode | undefined, out: string): string {
  if (node?.type !== 'switch') return OUTPUT_LABEL[out] ?? '';
  return out === 'other' ? 'other' : caseLabel(Array.isArray(node.data?.cases) ? node.data.cases.find((c: { id?: unknown } | null) => c?.id === out) : undefined);
}

export function BlockIcon({ type, className = 'w-3.5 h-3.5' }: { type: string; className?: string }) {
  return (
    <svg className={`${className} shrink-0`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {BLOCKS[type as FlowNodeType]?.icon ?? <path d="M6 6h12v12H6z" />}
    </svg>
  );
}

export function Svg({ d, className = 'w-4 h-4' }: { d: string; className?: string }) {
  return <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;
}

export const ICON = {
  play: 'M7 5v14l11-7z', history: 'M4 5v4h4M4.5 9a8 8 0 1 1-.5 4M12 8v4l3 2', step: 'M5 5v14l9-7zM18 5v14', note: 'M5 4h14v11l-5 5H5zM14 20v-5h5M8.5 9h7M8.5 12.5h4', docs: 'M6 3h9l4 4v14H6zM15 3v4h4M9 12h7M9 16h7', pause: 'M8 5v14M16 5v14', stop: 'M6 6h12v12H6z', back: 'M15 5l-7 7 7 7', undo: 'M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3', redo: 'M15 14l5-5-5-5M20 9H10a6 6 0 0 0 0 12h3',
  export: 'M12 15V4M8 8l4-4 4 4M5 14v6h14v-6', import: 'M12 4v11M8 11l4 4 4-4M5 14v6h14v-6',
  arrange: 'M4 5h5v5H4zM15 5h5v5h-5zM15 15h5v5h-5zM9 7.5h6M12 7.5v10h3', trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3', copy: 'M9 9h11v11H9zM5 15H4V4h11v1', plus: 'M12 5v14M5 12h14', table: 'M4 5h16v14H4zM4 10h16M4 14.5h16M10 5v14', close: 'M6 6l12 12M18 6 6 18', pencil: 'M4 20h4L19 9l-4-4L4 16z',
};

export const fieldClass = 'w-full bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-orange-500';
export const buttonClass = 'inline-flex items-center gap-1.5 px-2 py-1 rounded text-xs font-medium border border-slate-600 bg-slate-700 text-slate-300 hover:bg-slate-600 hover:text-slate-100 transition-colors disabled:opacity-40 disabled:cursor-not-allowed';
export const primaryClass = 'inline-flex items-center gap-1.5 px-3 py-1 rounded text-xs font-medium bg-orange-600 hover:bg-orange-500 text-white transition-colors disabled:opacity-40 disabled:cursor-not-allowed';

const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

const readSummary = (d: Record<string, unknown>): string => (d.pick === 'header' ? `header ${str(d.header)}` : d.pick === 'json' || !d.pick ? str(d.path) || 'response' : str(d.pick));

/** What a block does, in a line under its name. */
export function blockSummary(node: FlowNode): string {
  const d = node.data;
  switch (node.type) {
    case 'start': { const n = Array.isArray(d.inputs) ? d.inputs.filter((i: { name?: unknown }) => i?.name).length : 0; return n > 0 ? `${n} input${n > 1 ? 's' : ''}` : ''; }
    case 'condition': { const n = Array.isArray(d.rules) ? d.rules.length : 0; return `${n} rule${n === 1 ? '' : 's'}${n > 1 ? `, ${d.match === 'any' ? 'any' : 'all'}` : ''}`; }
    case 'switch': return d.mode === 'response' ? readSummary(d) : str(d.value) || 'nothing to compare yet';
    case 'wait': return d.requestId ? `every ${Number(d.interval ?? 2000) / 1000} s, ${Number(d.timeout ?? 60000) / 1000} s at most` : 'no request yet';
    case 'loop': return `${d.mode === 'count' ? `${str(d.count) || '1'} times` : d.mode === 'variable' ? `items of {{${str(d.variable)}}}` : `items of ${str(d.path) || 'the response'}`}${Number(d.together) > 1 ? `, ${str(d.together)} at once` : ''}`;
    case 'parallel': return d.onFailure === 'wait' ? 'waits for every branch' : 'stops at the first failure';
    case 'script': { if (d.apilixPendingScript || d.apilixPendingImport) return 'waits for your review'; const n = typeof d.script === 'string' && d.script.trim() ? d.script.trim().split('\n').length : 0; return `${n} line${n === 1 ? '' : 's'}`; }
    case 'ai': return d.apilixPendingScript || d.apilixPendingImport ? 'waits for your review' : d.name ? `{{${str(d.name)}}}${d.mode === 'saved' ? ' ← saved answer' : ''}` : 'no variable yet';
    case 'variable': return d.name ? `{{${str(d.name)}}}${d.mode === 'response' ? ` ← ${readSummary(d)}` : ''}` : 'no name yet';
    case 'delay': return `${Number(d.ms ?? 1000) / 1000} s`;
    case 'end': { const n = Array.isArray(d.values) ? d.values.filter((v: { name?: unknown }) => v?.name).length : 0; return `${d.status === 'failure' ? 'failure' : 'success'}${n > 0 ? `, returns ${n} value${n > 1 ? 's' : ''}` : ''}`; }
    default: return '';
  }
}
