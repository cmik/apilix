import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type KeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { Background, Controls, MarkerType, ReactFlow, ReactFlowProvider, useReactFlow, type Connection, type Edge, type NodeChangeset, type EdgeChangeset, type OnConnectEnd } from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import { checkFlow, MAX_NODES, nodeLabel, subFlows } from '@apilix/core/flow-model';
import { useApp } from '../../store';
import type { ApilixFlow, FlowNode, FlowNodeType, RequestResponse } from '../../types';
import { addBlock, arrange, BLOCK_DRAG_TYPE, canConnect, connect, copyBlocks, drawable, drawableEdges, freeOutput, moveBlocks, newNode, pasteBlocks, patchData, placeAfter, removeFrom, requestBefore, REQUEST_DRAG_TYPE, setLabel, wellFormed, type FlowGraph, type Point } from '../../utils/flowEdit';
import { useFlowHistory } from '../../utils/flowHistory';
import { webFlowNotes } from '../../light/flowLimits';
import { useWebOnly } from '../../light/useWebOnly';
import { buildFlowPayload, flowCollections, flowEnvironment } from '../../utils/flowPayload';
import { flowOutputs } from '../../utils/flowOutputs';
import { clearFlowRun, flowRunKey, getFlowRun, isActive, isInner, pauseFlowRun, resumeFlowRun, startFlowRun, stopFlowRun, subscribeFlowRuns, type FlowStep } from '../../utils/flowRun';
import { listRequests } from '../../utils/flowRequests';
import { pendingFlowScripts, pendingScripts } from '../../utils/scriptQuarantine';
import { findItemInTree } from '../../utils/treeHelpers';
import { buildAllVariableSuggestions } from '../../utils/variableAutocomplete';
import { useIsMobile } from '../../utils/useIsMobile';
import PendingScriptsNotice from '../PendingScriptsNotice';
import { useToast } from '../Toast';
import BlockSettings from './BlockSettings';
import FlowBlock, { type BlockNode } from './FlowBlock';
import FlowRunPanel from './FlowRunPanel';
import RequestPicker from './RequestPicker';
import { BLOCKS, BlockIcon, buttonClass, ICON, primaryClass, Svg } from './flowUi';

const NODE_TYPES = { block: FlowBlock };
const ADDABLE: FlowNodeType[] = ['request', 'condition', 'loop', 'parallel', 'flow', 'script', 'variable', 'delay', 'end'];
const NONE: ReadonlySet<string> = new Set();
/** Copied blocks, from one flow to another too. */
let clipboard: FlowGraph | null = null;

interface Props { flow: ApilixFlow; onBack: () => void; onOpenFlow: (id: string) => void }
/** The menu that adds a block: where, and after which output (a link dropped on the empty canvas). */
interface AddMenu { screen: Point; at: Point; after: { id: string; out: string } | null; requests: boolean }

function Editor({ flow, onBack, onOpenFlow }: Props) {
  const { state, dispatch } = useApp();
  const toast = useToast();
  const readOnly = useIsMobile();
  const { screenToFlowPosition, fitView, setCenter, getZoom } = useReactFlow<BlockNode>();
  const box = useRef<HTMLDivElement>(null);
  const runKey = flowRunKey(state.activeWorkspaceId, flow.id);
  const run = useSyncExternalStore(subscribeFlowRuns, () => getFlowRun(runKey));
  const active = isActive(run);

  const write = useCallback((g: FlowGraph) => dispatch({ type: 'FLOW_UPDATE', payload: { id: flow.id, patch: { ...g, updatedAt: new Date().toISOString() } } }), [dispatch, flow.id]);
  const history = useFlowHistory(flow, write);
  const { change } = history;

  const [chosenNodes, setSelected] = useState<ReadonlySet<string>>(NONE);
  const [chosenEdges, setSelectedEdges] = useState<ReadonlySet<string>>(NONE);
  const [menu, setMenu] = useState<AddMenu | null>(null);
  const [showProblems, setShowProblems] = useState(false);
  const [name, setName] = useState<string | null>(null);
  const [runHeight, setRunHeight] = useState(260);

  const nodes = useMemo(() => drawable(flow.nodes), [flow.nodes]);
  const edges = useMemo(() => drawableEdges(flow.edges, nodes), [flow.edges, nodes]);
  // what an undo or a sync took away is no longer selected
  const selected = useMemo<ReadonlySet<string>>(() => new Set(nodes.filter(n => chosenNodes.has(n.id)).map(n => n.id)), [nodes, chosenNodes]);
  const selectedEdges = useMemo<ReadonlySet<string>>(() => new Set(edges.filter(e => chosenEdges.has(e.id)).map(e => e.id)), [edges, chosenEdges]);
  const webOnly = useWebOnly();
  const issues = useMemo(() => [
    ...checkFlow(flow, { collections: state.collections, environments: state.environments, flows: state.flows }).issues,
    ...(webOnly ? webFlowNotes(flow, { collections: state.collections, flows: state.flows, cookieJar: state.cookieJar }) : []),
  ], [flow, state.collections, state.environments, state.flows, state.cookieJar, webOnly]);
  const errors = issues.filter(i => i.level === 'error');
  const requests = useMemo(() => new Map(listRequests(state.collections).map(r => [`${r.collectionId} ${r.requestId}`, r])), [state.collections]);

  // The canvas keeps its own copy of the blocks: where they are while they are dragged, and their size.
  const toCanvas = useCallback((n: FlowNode, was?: BlockNode): BlockNode => {
    const own = issues.filter(i => i.nodeId === n.id);
    const request = n.type === 'request' ? requests.get(`${n.data.collectionId} ${n.data.requestId}`) : undefined;
    const runs = n.type === 'flow' ? state.flows.find(f => f.id === n.data.flowId) : undefined;
    const data = { node: n, runKey, detail: request ? `${request.method} · ${request.where}` : runs && runs.name !== nodeLabel(n) ? runs.name : n.type === 'script' ? state.collections.find(c => c._id === n.data.collectionId)?.info.name : undefined, problems: own.map(i => i.message), warning: own.every(i => i.level === 'warning') };
    const old = was?.data;
    const sameData = old && old.node === n && old.runKey === runKey && old.detail === data.detail && old.warning === data.warning && old.problems.join('\n') === data.problems.join('\n');
    return { ...was, id: n.id, type: 'block', position: was?.dragging ? was.position : { x: n.x, y: n.y }, data: sameData ? old : data, selected: selected.has(n.id), ariaLabel: `${BLOCKS[n.type]?.label ?? 'Block'}: ${nodeLabel(n)}` };
  }, [issues, requests, runKey, selected, state.flows, state.collections]);
  const [canvasNodes, setCanvasNodes] = useState<BlockNode[]>(() => nodes.map(n => toCanvas(n)));
  useEffect(() => { setCanvasNodes(prev => { const byId = new Map(prev.map(n => [n.id, n])); return nodes.map(n => toCanvas(n, byId.get(n.id))); }); }, [nodes, toCanvas]);

  const canvasEdges = useMemo<Edge[]>(() => edges.map(e => {
    const taken = run?.taken.has(`${e.out} ${e.from}`) === true;
    const color = selectedEdges.has(e.id) ? '#f97316' : taken ? '#10b981' : '#64748b';
    return { id: e.id, source: e.from, sourceHandle: e.out, target: e.to, selected: selectedEdges.has(e.id), animated: active && taken, className: taken ? 'flow-taken' : undefined, style: { stroke: color, strokeWidth: 2 }, markerEnd: { type: MarkerType.ArrowClosed, color } };
  }), [edges, run?.taken, active, selectedEdges]);

  const pick = useCallback((ids: Iterable<string>) => { setSelected(new Set(ids)); setSelectedEdges(NONE); }, []);

  const onNodesChange = useCallback((changes: NodeChangeset<BlockNode>) => {
    setCanvasNodes(prev => changes.applyTo(prev));
    const moved = new Map<string, Point>();
    const chosen = new Map<string, boolean>();
    for (const c of changes) {
      if (c.type === 'position' && !c.dragging && c.position) moved.set(c.id, c.position);
      if (c.type === 'select') chosen.set(c.id, c.selected);
    }
    if (moved.size > 0 && !readOnly) change(g => moveBlocks(g, moved), `move ${[...moved.keys()].join()}`);
    if (chosen.size > 0) setSelected(prev => { const next = new Set(prev); for (const [id, on] of chosen) if (on) next.add(id); else next.delete(id); return next; });
  }, [change, readOnly]);
  const onEdgesChange = useCallback((changes: EdgeChangeset) => {
    const chosen = [...changes].flatMap(c => (c.type === 'select' ? [c] : []));
    if (chosen.length > 0) setSelectedEdges(prev => { const next = new Set(prev); for (const c of chosen) if (c.selected) next.add(c.id); else next.delete(c.id); return next; });
  }, []);

  const add = useCallback((type: FlowNodeType, at: Point | null, after: { id: string; out: string } | null, data?: Record<string, unknown>) => {
    if (flow.nodes.length >= MAX_NODES) { toast.warning(`A flow holds ${MAX_NODES} blocks at most.`); return; }
    const node = newNode(type, at ?? { x: 0, y: 0 }, data);
    change(g => {
      // without a place: to the right of the chosen block, linked to its free output
      const only = !at && selected.size === 1 ? [...selected][0] : null;
      const from = after ?? (only && freeOutput(g, only) ? { id: only, out: freeOutput(g, only)! } : null);
      const place = at ?? placeAfter(g, from?.id ?? only);
      return addBlock(g, { ...node, x: Math.round(place.x), y: Math.round(place.y) }, from);
    });
    pick([node.id]);
    setMenu(null);
  }, [change, flow.nodes.length, pick, selected, toast]);

  const remove = useCallback(() => {
    change(g => removeFrom(g, selected, selectedEdges));
    if ([...selected].some(id => nodes.find(n => n.id === id)?.type === 'start')) toast.info('The Start block cannot be deleted.');
    setSelected(NONE);
    setSelectedEdges(NONE);
  }, [change, nodes, selected, selectedEdges, toast]);

  const paste = useCallback((clip: FlowGraph | null) => {
    if (!clip || clip.nodes.length === 0) return;
    const { graph, ids } = pasteBlocks(wellFormed({ nodes: flow.nodes, edges: flow.edges }), clip, { x: 40, y: 40 });
    if (ids.length === 0) { toast.warning(`A flow holds ${MAX_NODES} blocks at most.`); return; }
    change(() => graph);
    pick(ids);
  }, [change, flow.edges, flow.nodes, pick, toast]);
  const duplicate = () => paste(copyBlocks(flow, selected));

  function onKeyDown(e: KeyboardEvent) {
    const target = e.target as HTMLElement;
    if (readOnly || target.closest('input, textarea, select, [contenteditable="true"], [data-add-menu]')) return;
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key.toLowerCase();
    if (!mod && (e.key === 'Delete' || e.key === 'Backspace')) remove();
    else if (mod && key === 'z') { if (e.shiftKey) history.redo(); else history.undo(); } else if (mod && key === 'y') history.redo();
    // a text chosen in the results is what the user copies
    else if (mod && key === 'c' && selected.size > 0 && !window.getSelection()?.toString()) { clipboard = copyBlocks(flow, selected); } else if (mod && key === 'v' && clipboard) { paste(clipboard); clipboard = { ...clipboard, nodes: clipboard.nodes.map(n => ({ ...n, x: n.x + 40, y: n.y + 40 })) }; } else if (mod && key === 'd' && selected.size > 0) duplicate();
    else if (mod && key === 'a') pick(nodes.map(n => n.id));
    else return;
    e.preventDefault();
    e.stopPropagation();
  }

  function onDrop(e: DragEvent) {
    const request = e.dataTransfer.getData(REQUEST_DRAG_TYPE);
    const block = e.dataTransfer.getData(BLOCK_DRAG_TYPE) as FlowNodeType;
    if (readOnly || (!request && !ADDABLE.includes(block))) return;
    e.preventDefault();
    const p = screenToFlowPosition({ x: e.clientX, y: e.clientY });
    const at = { x: p.x - 104, y: p.y - 20 };
    if (!request) { add(block, at, null); return; }
    try {
      const r = requests.get(`${JSON.parse(request).collectionId} ${JSON.parse(request).requestId}`);
      if (r) add('request', at, null, { collectionId: r.collectionId, requestId: r.requestId, name: r.name });
    } catch { /* not ours */ }
  }

  const onConnectEnd: OnConnectEnd = (event, link) => {
    // a link let go on the empty canvas: offer the block to put there
    if (link.isValid || !link.fromHandle || link.fromHandle.type !== 'source' || link.toNode || readOnly) return;
    const p = 'changedTouches' in event ? event.changedTouches[0] : event;
    // where the pointer is, not the target of the event: that one can be the output the link comes from
    const under = document.elementFromPoint(p.clientX, p.clientY);
    if (!under?.closest('[data-testid="flow-canvas"]')) return;
    const block = under.closest('.react-flow__node')?.getAttribute('data-id');
    if (block) { const { nodeId, id } = link.fromHandle; change(g => connect(g, nodeId, id ?? 'next', block)); return; } // anywhere on a block will do
    const at = screenToFlowPosition({ x: p.clientX, y: p.clientY });
    setMenu({ ...menuPlace(p.clientX, p.clientY), at: { x: at.x, y: at.y - 30 }, after: { id: link.fromHandle.nodeId, out: link.fromHandle.id ?? 'next' }, requests: false });
  };
  function menuPlace(x: number, y: number): { screen: Point } {
    const r = box.current!.getBoundingClientRect();
    return { screen: { x: Math.max(4, Math.min(x - r.left, r.width - 270)), y: Math.max(4, Math.min(y - r.top, r.height - 340)) } };
  }

  async function start() {
    const collections = flowCollections(flow, state.collections, state.flows);
    const workspaceId = state.activeWorkspaceId;
    setShowProblems(false);
    if (errors.length > 0 || collections.length === 0 && nodes.length < 2) return;
    await startFlowRun(runKey, buildFlowPayload(flow, state), entry => dispatch({ type: 'ADD_CONSOLE_LOG', payload: entry, workspaceId }));
  }
  const control = (act: (key: string) => Promise<void>) => () => { act(runKey).catch(e => toast.error((e as Error).message)); };

  function openRequest(collectionId: string, requestId: string, response?: RequestResponse | null) {
    const item = findItemInTree(state.collections.find(c => c._id === collectionId)?.item ?? [], requestId);
    if (!item) { toast.error('This request no longer exists.'); return; }
    dispatch({ type: 'OPEN_TAB', payload: { collectionId, item, ...(response ? { response } : {}) } });
    dispatch({ type: 'SET_VIEW', payload: 'request' });
  }

  function show(id: string) {
    const node = nodes.find(n => n.id === id);
    if (!node) return;
    pick([id]);
    setCenter(node.x + 104, node.y + 40, { zoom: Math.max(0.8, getZoom()), duration: 200 });
  }

  const only = selected.size === 1 && selectedEdges.size === 0 ? nodes.find(n => selected.has(n.id)) : undefined;
  const withInner = useMemo(() => [flow, ...subFlows(flow, state.flows).flows], [flow, state.flows]);
  const otherFlows = useMemo(() => state.flows.filter(f => f.id !== flow.id), [state.flows, flow.id]);
  const requestBlocks = useMemo(() => nodes.filter(n => n.type === 'request'), [nodes]);
  const suggestions = useMemo(() => {
    const vars: Record<string, string> = { ...state.globalVariables };
    const secret = new Set(Object.entries(state.globalVariableMeta ?? {}).filter(([, m]) => m?.secret).map(([k]) => k));
    for (const c of flowCollections(flow, state.collections, state.flows)) for (const v of (c.variable ?? []) as Array<{ key: string; value: string; secret?: boolean; type?: string }>) { vars[v.key] = v.value; if (v.secret || v.type === 'secret') secret.add(v.key); }
    for (const v of flowEnvironment(flow, state)?.values ?? []) if (v.enabled) { vars[v.key] = v.value; if (v.secret) secret.add(v.key); }
    for (const key of secret) if (key in vars) vars[key] = '••••••';
    for (const n of nodes) {
      const names = n.type === 'start' && Array.isArray(n.data.inputs) ? n.data.inputs.map((i: { name?: unknown }) => i?.name) : n.type === 'variable' ? [n.data.name] : n.type === 'flow' ? flowOutputs(state.flows.find(f => f.id === n.data.flowId)) : n.type === 'loop' ? [n.data.itemVar || 'item', n.data.indexVar || 'index'] : [];
      for (const v of names) if (typeof v === 'string' && v.trim() && v !== '__proto__') vars[v.trim()] = '(set by the flow)';
    }
    return buildAllVariableSuggestions(vars);
  }, [flow, nodes, state.flows, state.collections, state.environments, state.activeEnvironmentId, state.globalVariables, state.globalVariableMeta]); // eslint-disable-line react-hooks/exhaustive-deps
  const bodyOf = (id: string) => { const from = id || (only && requestBefore(wellFormed(flow), only.id)); return from ? [...(run?.steps ?? [])].reverse().find(s => s.result && s.nodeId === from && !isInner(s))?.result?.body : undefined; };

  function resizeRun(e: ReactMouseEvent) {
    e.preventDefault();
    const from = { y: e.clientY, height: runHeight };
    const move = (ev: MouseEvent) => setRunHeight(Math.min(Math.max(120, from.height + from.y - ev.clientY), Math.max(200, window.innerHeight - 300)));
    const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  }

  const environment = flowEnvironment(flow, state);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-700 bg-slate-900 px-3 py-2">
        <button type="button" className={buttonClass} onClick={onBack}><Svg d={ICON.back} className="h-3.5 w-3.5" />Flows</button>
        <input aria-label="Name of the flow" readOnly={readOnly} className="min-w-[8rem] max-w-xs flex-1 rounded border border-transparent bg-transparent px-1.5 py-1 text-sm font-semibold text-slate-100 hover:border-slate-600 focus:border-orange-500 focus:outline-none" value={name ?? flow.name} maxLength={200}
          onChange={e => setName(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setName(null); }}
          onBlur={() => { if (name !== null && name.trim() && name.trim() !== flow.name) dispatch({ type: 'FLOW_UPDATE', payload: { id: flow.id, patch: { name: name.trim(), updatedAt: new Date().toISOString() } } }); setName(null); }} />
        <span className="truncate text-[11px] text-slate-500" title="The environment of this flow: change it in the Start block">{environment ? environment.name : 'No environment'}</span>
        <div className="ml-auto flex items-center gap-1.5">
          {issues.length > 0 && (
            <div className="relative">
              <button type="button" aria-expanded={showProblems} className={`${buttonClass} ${errors.length > 0 ? '!border-amber-700 !text-amber-300' : ''}`} onClick={() => setShowProblems(s => !s)}>{errors.length > 0 ? `${errors.length} problem${errors.length > 1 ? 's' : ''}` : `${issues.length} note${issues.length > 1 ? 's' : ''}`}</button>
              {showProblems && (
                <ul className="absolute right-0 top-full z-30 mt-1 max-h-80 w-80 overflow-y-auto rounded border border-slate-600 bg-slate-800 py-1 text-xs shadow-xl" aria-label="Problems">
                  {issues.map((i, n) => <li key={n}><button type="button" disabled={!i.nodeId} className={`w-full px-3 py-1.5 text-left hover:bg-slate-700 ${i.level === 'error' ? 'text-amber-300' : 'text-slate-400'}`} onClick={() => { show(i.nodeId!); setShowProblems(false); }}>{i.message}</button></li>)}
                </ul>
              )}
            </div>
          )}
          {!active && <button type="button" className={primaryClass} disabled={errors.length > 0} title={errors.length > 0 ? errors[0].message : 'Run the flow'} onClick={start}><Svg d={ICON.play} className="h-3.5 w-3.5" />Run</button>}
          {active && (run!.status === 'paused'
            ? <button type="button" className={primaryClass} onClick={control(resumeFlowRun)}><Svg d={ICON.play} className="h-3.5 w-3.5" />Resume</button>
            : <button type="button" className={buttonClass} disabled={!run!.runId} onClick={control(pauseFlowRun)}><Svg d={ICON.pause} className="h-3.5 w-3.5" />Pause</button>)}
          {active && <button type="button" className={buttonClass} onClick={control(stopFlowRun)}><Svg d={ICON.stop} className="h-3.5 w-3.5" />Stop</button>}
        </div>
      </div>
      {flowCollections(flow, state.collections, state.flows).map(c => <PendingScriptsNotice key={c._id} name={c.info.name} scripts={pendingScripts(c, c.info.name)} onEnable={() => dispatch({ type: 'APPROVE_SCRIPTS', payload: { collectionId: c._id } })} />)}
      <PendingScriptsNotice name={flow.name} scripts={pendingFlowScripts(withInner)} onEnable={() => dispatch({ type: 'APPROVE_FLOW_SCRIPTS', payload: withInner.map(f => f.id) })} />
      {!readOnly && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-700 bg-slate-900 px-3 py-1.5" role="toolbar" aria-label="Blocks">
          {ADDABLE.map(type => (
            <button key={type} type="button" draggable className={`${buttonClass} cursor-grab`} title={`${BLOCKS[type].help}. Click to add, or drag onto the canvas.`}
              onDragStart={e => { e.dataTransfer.setData(BLOCK_DRAG_TYPE, type); e.dataTransfer.effectAllowed = 'move'; }}
              onClick={e => { if (type === 'request') { const r = e.currentTarget.getBoundingClientRect(); setMenu(m => (m ? null : { ...menuPlace(r.left, 0), at: { x: NaN, y: NaN }, after: null, requests: true })); } else add(type, null, null); }}>
              <span className={BLOCKS[type].text}><BlockIcon type={type} /></span>{BLOCKS[type].label}
            </button>
          ))}
          <span className="hidden text-[11px] text-slate-500 lg:inline">Requests can also be dragged from the side panel.</span>
          <div className="ml-auto flex items-center gap-1">
            <button type="button" aria-label="Undo" title="Undo" className={buttonClass} disabled={!history.canUndo} onClick={history.undo}><Svg d={ICON.undo} className="h-3.5 w-3.5" /></button>
            <button type="button" aria-label="Redo" title="Redo" className={buttonClass} disabled={!history.canRedo} onClick={history.redo}><Svg d={ICON.redo} className="h-3.5 w-3.5" /></button>
            <button type="button" className={buttonClass} title="Put the blocks in order" onClick={() => { change(arrange); requestAnimationFrame(() => requestAnimationFrame(() => void fitView({ maxZoom: 1, duration: 200 }))); }}><Svg d={ICON.arrange} className="h-3.5 w-3.5" />Arrange</button>
          </div>
        </div>
      )}
      <div className="flex min-h-0 flex-1">
        <div ref={box} tabIndex={-1} className="relative min-w-0 flex-1 outline-none" onKeyDown={onKeyDown} onDrop={onDrop} data-testid="flow-canvas"
          onDragOver={e => { if (!readOnly && [REQUEST_DRAG_TYPE, BLOCK_DRAG_TYPE].some(t => e.dataTransfer.types.includes(t))) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; } }}
          onPointerDownCapture={e => { setShowProblems(false); if (!(e.target as HTMLElement).closest('[data-add-menu]')) { setMenu(null); if (!(e.target as HTMLElement).closest('input, select, textarea, button')) box.current?.focus({ preventScroll: true }); } }}>
          <ReactFlow<BlockNode>
            nodes={canvasNodes}
            edges={canvasEdges}
            nodeTypes={NODE_TYPES}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={(c: Connection) => change(g => connect(g, c.source, c.sourceHandle ?? 'next', c.target))}
            onConnectEnd={onConnectEnd}
            onReconnect={(old, c) => change(g => (canConnect(g, c.source, c.sourceHandle ?? 'next', c.target) ? connect(removeFrom(g, NONE, new Set([old.id])), c.source, c.sourceHandle ?? 'next', c.target) : g))}
            isValidConnection={c => canConnect(flow, c.source, c.sourceHandle ?? 'next', c.target)}
            nodesDraggable={!readOnly}
            nodesConnectable={!readOnly}
            edgesReconnectable={!readOnly}
            deleteKeyCode={null}
            multiSelectionKeyCode={['Meta', 'Control', 'Shift']}
            selectionKeyCode="Shift"
            minZoom={0.1}
            maxZoom={2}
            fitView
            fitViewOptions={{ maxZoom: 1, padding: 0.2 }}
          >
            <Background gap={20} />
            <Controls showInteractive={false} />
          </ReactFlow>
          {nodes.length <= 1 && edges.length === 0 && <p className="pointer-events-none absolute inset-x-0 bottom-8 text-center text-xs text-slate-500">Drag from the dot of the Start block, or click a block above.</p>}
          {menu && (
            <div data-add-menu className="absolute z-20 w-64 rounded border border-slate-600 bg-slate-800 p-1.5 shadow-xl" style={{ left: menu.screen.x, top: menu.screen.y }} onKeyDown={e => { if (e.key === 'Escape') { setMenu(null); box.current?.focus(); } }} aria-label="Add a block" role="dialog">
              {menu.requests
                ? <RequestPicker collections={state.collections} onPick={r => add('request', Number.isNaN(menu.at.x) ? null : menu.at, menu.after, { collectionId: r.collectionId, requestId: r.requestId, name: r.name })} />
                : ADDABLE.map((type, i) => <button key={type} type="button" autoFocus={i === 0} className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-slate-200 hover:bg-slate-700" onClick={() => (type === 'request' ? setMenu({ ...menu, requests: true }) : add(type, menu.at, menu.after))}><span className={BLOCKS[type].text}><BlockIcon type={type} /></span>{BLOCKS[type].label}{type === 'request' && '…'}</button>)}
            </div>
          )}
        </div>
        {!readOnly && (only || selected.size + selectedEdges.size > 0) && (
          <aside className={`${only?.type === 'script' ? 'w-[30rem] max-w-[60%]' : 'w-72'} shrink-0 overflow-y-auto border-l border-slate-700 bg-slate-900`} aria-label="Selection">
            {only ? (
              <BlockSettings key={only.id} node={only} requestBlocks={requestBlocks} collections={state.collections} environments={state.environments} flows={otherFlows} onOpenFlow={onOpenFlow} suggestions={suggestions} problems={issues.filter(i => i.nodeId === only.id).map(i => i.message)} bodyOf={bodyOf}
                onPatch={(patch, key) => change(g => patchData(g, only.id, patch), key && `${only.id} ${key}`)} onLabel={label => change(g => setLabel(g, only.id, label), `${only.id} label`)} onOpenRequest={openRequest} />
            ) : <p className="p-3 text-xs text-slate-400">{[selected.size > 0 && `${selected.size} block${selected.size > 1 ? 's' : ''}`, selectedEdges.size > 0 && `${selectedEdges.size} link${selectedEdges.size > 1 ? 's' : ''}`].filter(Boolean).join(' and ')} selected</p>}
            {only?.type !== 'start' && (
              <div className="flex gap-1.5 border-t border-slate-700 p-3">
                {selected.size > 0 && <button type="button" className={buttonClass} onClick={duplicate}><Svg d={ICON.copy} className="h-3.5 w-3.5" />Duplicate</button>}
                <button type="button" className={`${buttonClass} hover:!text-red-400`} onClick={remove}><Svg d={ICON.trash} className="h-3.5 w-3.5" />Delete</button>
              </div>
            )}
          </aside>
        )}
      </div>
      {run && (
        <>
          <div role="separator" aria-orientation="horizontal" title="Drag to resize" className="h-0.5 shrink-0 cursor-row-resize bg-slate-700 transition-colors hover:bg-orange-500" onMouseDown={resizeRun} />
          <FlowRunPanel run={run} height={runHeight} focusNode={only?.id ?? null} onStep={id => pick([id])} onClose={() => clearFlowRun(runKey)}
            onOpenRequest={(collectionId: string, requestId: string, step: FlowStep) => openRequest(collectionId, requestId, step.bodyDropped ? null : step.result as unknown as RequestResponse)} />
        </>
      )}
    </div>
  );
}

export default function FlowEditor(props: Props) {
  return <ReactFlowProvider><Editor key={props.flow.id} {...props} /></ReactFlowProvider>;
}
