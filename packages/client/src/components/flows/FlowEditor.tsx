import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type KeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { Background, Controls, MarkerType, ReactFlow, ReactFlowProvider, useOnViewportChange, useReactFlow, type Connection, type Edge, type NodeChangeset, type EdgeChangeset, type OnConnectEnd } from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import { checkFlow, isEntry, MAX_NODES, nodeLabel, outputsOf, sendsRequest, subFlows } from '@apilix/core/flow-model';
import { appStateNow, useApp } from '../../store';
import type { ApilixFlow, FlowNode, FlowNodeType, RequestResponse } from '../../types';
import { addBlock, arrange, BLOCK_DRAG_TYPE, canConnect, connect, copyBlocks, drawable, drawableEdges, freeOutput, moveBlocks, newNode, pasteBlocks, patchData, placeAfter, removeFrom, requestBefore, REQUEST_DRAG_TYPE, setLabel, setNote, wellFormed, type FlowGraph, type Point } from '../../utils/flowEdit';
import { useFlowHistory } from '../../utils/flowHistory';
import { webFlowNotes } from '../../light/flowLimits';
import { useWebOnly } from '../../light/useWebOnly';
import { buildFlowPayload, flowCollections, flowEnvironment } from '../../utils/flowPayload';
import { breakpointsOf, getBreakpoints, setBreakpoint, subscribeBreakpoints } from '../../utils/breakpoints';
import { isSecretInput, knownSecrets, lastInputs, rememberInputs, secretInputNames, secretInputValues, withInputs } from '../../utils/flowInputs';
import { flowInputs } from '../../utils/schedules';
import { flowOutputs } from '../../utils/flowOutputs';
import { blockOf, chooseRow, clearFlowRun, flowRunKey, getFlowRun, isActive, isInner, pauseFlowRun, resumeFlowRun, showPastRun, shownFlowRun, startFlowRun, stepFlowRun, stopFlowRun, subscribeFlowRuns, type FlowStep } from '../../utils/flowRun';
import { getLaunch, rowSecrets, setLaunch, type DataFile } from '../../utils/flowData';
import { flowAiPreviewPayload } from '../../utils/flowAiPreview';
import { aiFeatureReady } from '../../utils/ai/nlContext';
import { historyOn, keepRun, readPastRun, type PastRun } from '../../utils/flowRunHistory';
import { buildAllSecretValues, maskDeep, maskSecrets } from '../../utils/secretMask';
import { listRequests } from '../../utils/flowRequests';
import { pendingFlowScripts, pendingScripts } from '../../utils/scriptQuarantine';
import { findItemInTree } from '../../utils/treeHelpers';
import { buildAllVariableSuggestions } from '../../utils/variableAutocomplete';
import { useIsMobile } from '../../utils/useIsMobile';
import PendingScriptsNotice from '../PendingScriptsNotice';
import { useToast } from '../Toast';
import BlockSettings from './BlockSettings';
import FlowAiPreviewDialog from './FlowAiPreviewDialog';
import FlowBlock, { TOUCH_ZOOM, TouchContext, type BlockNode, type TouchOutputs } from './FlowBlock';
import FlowDocsDialog from './FlowDocsDialog';
import FlowHistoryDialog from './FlowHistoryDialog';
import FlowRunPanel from './FlowRunPanel';
import FlowScheduleButton from './FlowScheduleButton';
import InputsDialog from './InputsDialog';
import RequestPicker from './RequestPicker';
import { BLOCKS, BlockIcon, buttonClass, ICON, outputLabel, primaryClass, Svg } from './flowUi';

const FlowDocsExport = lazy(() => import('./FlowDocsExport'));
const FlowExportDialog = lazy(() => import('./FlowExportDialog'));
const NODE_TYPES = { block: FlowBlock };
const ADDABLE: FlowNodeType[] = ['request', 'wait', 'condition', 'switch', 'loop', 'parallel', 'flow', 'script', 'ai', 'variable', 'delay', 'end', 'cleanup'];
const SET_BY_FLOW = '(set by the flow)';
/** The variables of an AI block: its answer, and each field of it. */
const aiNames = (n: FlowNode): string[] => { const name = String(n.data.name ?? '').trim(); return name ? [name, ...(n.data.output === 'json' && Array.isArray(n.data.fields) ? n.data.fields : []).flatMap((f: { name?: unknown } | null) => (typeof f?.name === 'string' && f.name.trim() ? [`${name}.${f.name.trim()}`] : []))] : []; };
const NONE: ReadonlySet<string> = new Set();
/** Copied blocks, from one flow to another too. */
let clipboard: FlowGraph | null = null;

interface Props { flow: ApilixFlow; onBack: () => void; onOpenFlow: (id: string) => void }
/** The menu that adds a block: where, and after which output (a link dropped on the empty canvas). */
interface AddMenu { screen: Point; at: Point; after: { id: string; out: string } | null; requests: boolean }

function Editor({ flow, onBack, onOpenFlow }: Props) {
  const { state, dispatch, syncAiConfig } = useApp();
  const toast = useToast();
  const phone = useIsMobile();
  const { screenToFlowPosition, fitView, setCenter, getZoom } = useReactFlow<BlockNode>();
  const box = useRef<HTMLDivElement>(null);
  const runKey = flowRunKey(state.activeWorkspaceId, flow.id);
  const run = useSyncExternalStore(subscribeFlowRuns, () => getFlowRun(runKey));
  /** What the canvas shows: one row of a run with a data file. */
  const shown = shownFlowRun(run);
  const active = isActive(run);
  const breakpoints = useSyncExternalStore(subscribeBreakpoints, () => getBreakpoints(state.activeWorkspaceId, flow.id));
  const setPause = (id: string, on: boolean | null) => setBreakpoint(state.activeWorkspaceId, flow.id, id, on);

  const write = useCallback((g: FlowGraph) => dispatch({ type: 'FLOW_UPDATE', payload: { id: flow.id, patch: { ...g, updatedAt: new Date().toISOString() } } }), [dispatch, flow.id]);
  const history = useFlowHistory(flow, write);
  const { change } = history;

  const [chosenNodes, setSelected] = useState<ReadonlySet<string>>(NONE);
  const [chosenEdges, setSelectedEdges] = useState<ReadonlySet<string>>(NONE);
  const [menu, setMenu] = useState<AddMenu | null>(null);
  /** The menu of a block (right click). */
  const [blockMenu, setBlockMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [showProblems, setShowProblems] = useState(false);
  /** The values of the inputs are asked, before a run. */
  const [asking, setAsking] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [writing, setWriting] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const latest = useRef(state);
  latest.current = state;
  const [name, setName] = useState<string | null>(null);
  const [runHeight, setRunHeight] = useState(260);
  // phone: what the sheet under the canvas shows, the output being linked, the block to bring into view
  const [sheet, setSheet] = useState<'settings' | 'run' | null>(null);
  const [linking, setLinking] = useState<{ id: string; out: string } | null>(null);
  const [toShow, setToShow] = useState<string | null>(null);

  const nodes = useMemo(() => drawable(flow.nodes), [flow.nodes]);
  const edges = useMemo(() => drawableEdges(flow.edges, nodes), [flow.edges, nodes]);
  // what an undo or a sync took away is no longer selected
  const selected = useMemo<ReadonlySet<string>>(() => new Set(nodes.filter(n => chosenNodes.has(n.id)).map(n => n.id)), [nodes, chosenNodes]);
  // and a link is not made from an output that is gone
  if (linking && !nodes.some(n => n.id === linking.id && outputsOf(n).includes(linking.out))) setLinking(null);
  if (blockMenu && !selected.has(blockMenu.id)) setBlockMenu(null);
  const selectedEdges = useMemo<ReadonlySet<string>>(() => new Set(edges.filter(e => chosenEdges.has(e.id)).map(e => e.id)), [edges, chosenEdges]);
  const webOnly = useWebOnly();
  const aiReady = aiFeatureReady(state.ai.settings, 'flowAi') && state.ai.settings.model.trim() !== '';
  const issues = useMemo(() => [
    ...checkFlow(flow, { collections: state.collections, environments: state.environments, flows: state.flows }).issues,
    ...(webOnly ? webFlowNotes(flow, { collections: state.collections, flows: state.flows, cookieJar: state.cookieJar }) : []),
  ], [flow, state.collections, state.environments, state.flows, state.cookieJar, webOnly]);
  const errors = issues.filter(i => i.level === 'error');
  const requests = useMemo(() => new Map(listRequests(state.collections).map(r => [`${r.collectionId} ${r.requestId}`, r])), [state.collections]);

  // The canvas keeps its own copy of the blocks: where they are while they are dragged, and their size.
  const toCanvas = useCallback((n: FlowNode, was?: BlockNode): BlockNode => {
    const own = issues.filter(i => i.nodeId === n.id);
    const request = sendsRequest(n) ? requests.get(`${n.data.collectionId} ${n.data.requestId}`) : undefined;
    const runs = n.type === 'flow' ? state.flows.find(f => f.id === n.data.flowId) : undefined;
    const data = { node: n, runKey, detail: request ? `${request.method} · ${request.where}` : runs && runs.name !== nodeLabel(n) ? runs.name : n.type === 'script' ? state.collections.find(c => c._id === n.data.collectionId)?.info.name : undefined, problems: own.map(i => i.message), warning: own.every(i => i.level === 'warning'), breakpoint: breakpoints[n.id] };
    const old = was?.data;
    const sameData = old && old.node === n && old.runKey === runKey && old.detail === data.detail && old.warning === data.warning && old.breakpoint === data.breakpoint && old.problems.join('\n') === data.problems.join('\n');
    return { ...was, id: n.id, type: 'block', position: was?.dragging ? was.position : { x: n.x, y: n.y }, data: sameData ? old : data, selected: selected.has(n.id), ...(phone ? { draggable: selected.has(n.id) } : { draggable: undefined }), ariaLabel: `${BLOCKS[n.type]?.label ?? 'Block'}: ${nodeLabel(n)}` };
  }, [breakpoints, issues, phone, requests, runKey, selected, state.flows, state.collections]);
  const [canvasNodes, setCanvasNodes] = useState<BlockNode[]>(() => nodes.map(n => toCanvas(n)));
  useEffect(() => { setCanvasNodes(prev => { const byId = new Map(prev.map(n => [n.id, n])); return nodes.map(n => toCanvas(n, byId.get(n.id))); }); }, [nodes, toCanvas]);

  const canvasEdges = useMemo<Edge[]>(() => edges.map(e => {
    const taken = shown?.taken.has(`${e.out} ${e.from}`) === true;
    const color = selectedEdges.has(e.id) ? '#f97316' : taken ? '#10b981' : '#64748b';
    return { id: e.id, source: e.from, sourceHandle: e.out, target: e.to, selected: selectedEdges.has(e.id), animated: active && taken, className: taken ? 'flow-taken' : undefined, style: { stroke: color, strokeWidth: 2 }, markerEnd: { type: MarkerType.ArrowClosed, color } };
  }), [edges, shown?.taken, active, selectedEdges]);

  const pick = useCallback((ids: Iterable<string>) => { setSelected(new Set(ids)); setSelectedEdges(NONE); }, []);

  const onNodesChange = useCallback((changes: NodeChangeset<BlockNode>) => {
    setCanvasNodes(prev => changes.applyTo(prev));
    const moved = new Map<string, Point>();
    const chosen = new Map<string, boolean>();
    for (const c of changes) {
      if (c.type === 'position' && !c.dragging && c.position) moved.set(c.id, c.position);
      if (c.type === 'select') chosen.set(c.id, c.selected);
    }
    if (moved.size > 0) change(g => moveBlocks(g, moved), `move ${[...moved.keys()].join()}`);
    if (chosen.size > 0) setSelected(prev => { const next = new Set(prev); for (const [id, on] of chosen) if (on) next.add(id); else next.delete(id); return next; });
  }, [change]);
  const onEdgesChange = useCallback((changes: EdgeChangeset) => {
    const chosen = [...changes].flatMap(c => (c.type === 'select' ? [c] : []));
    if (chosen.length > 0) setSelectedEdges(prev => { const next = new Set(prev); for (const c of chosen) if (c.selected) next.add(c.id); else next.delete(c.id); return next; });
  }, []);

  const add = useCallback((type: FlowNodeType, at: Point | null, after: { id: string; out: string } | null, data?: Record<string, unknown>) => {
    if (flow.nodes.length >= MAX_NODES) { toast.warning(`A flow holds ${MAX_NODES} blocks at most.`); return; }
    // it starts a path of its own: one is enough
    const already = type === 'cleanup' && nodes.find(n => n.type === 'cleanup');
    if (already) { pick([already.id]); setMenu(null); setToShow(already.id); toast.info('This flow already has a Cleanup block.'); return; }
    const node = newNode(type, at ?? { x: 0, y: 0 }, data);
    change(g => {
      // without a place: to the right of the chosen block, linked to its free output
      const only = !at && selected.size === 1 ? [...selected][0] : null;
      const from = isEntry(node) ? null : after ?? (only && freeOutput(g, only) ? { id: only, out: freeOutput(g, only)! } : null);
      const place = at ?? placeAfter(g, isEntry(node) ? null : from?.id ?? only, node);
      return addBlock(g, { ...node, x: Math.round(place.x), y: Math.round(place.y) }, from);
    });
    pick([node.id]);
    setMenu(null);
    if (phone) { setToShow(node.id); setSheet(['request', 'parallel', 'end', 'cleanup'].includes(type) ? null : 'settings'); }
  }, [change, flow.nodes.length, nodes, phone, pick, selected, toast]);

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
    if (target.closest('input, textarea, select, [contenteditable="true"], [data-add-menu]')) return;
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key.toLowerCase();
    if (e.key === 'F9' && only) setPause(only.id, breakpoints[only.id] === undefined ? true : null);
    else if (!mod && (e.key === 'Delete' || e.key === 'Backspace')) remove();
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
    if (!request && !ADDABLE.includes(block)) return;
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
    if (link.isValid || !link.fromHandle || link.fromHandle.type !== 'source' || link.toNode) return;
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

  const inputs = flowInputs(flow);
  /** `values` and `data` come from the dialog; `only`: these rows of the file again. */
  async function start(values?: Record<string, string>, data?: { file: DataFile; bail: boolean }, only?: number[]) {
    const collections = flowCollections(flow, state.collections, state.flows);
    const workspaceId = state.activeWorkspaceId;
    setShowProblems(false);
    setLinking(null);
    setMenu(null);
    if (errors.length > 0 || collections.length === 0 && nodes.length < 2) return;
    if ((inputs.length > 0 || getLaunch(runKey)) && !values) { setAsking(true); return; }
    setAsking(false);
    if (values && !only) setLaunch(runKey, data && { ...data, values });
    if (values && !only) rememberInputs(workspaceId, flow.id, values, knownSecrets(state));
    setSheet('run');
    const toRun = withInputs(flow, values ?? {});
    const payload = buildFlowPayload(toRun, state);
    payload.hiddenKeys = [...payload.hiddenKeys as string[], ...secretInputNames(flow, state.flows), ...(data?.file.columns ?? []).filter(isSecretInput)];
    const file = data?.file;
    if (file) Object.assign(payload, { data: { columns: file.columns, rows: file.rows }, bail: data.bail, ...(only ? { only } : {}) });
    const secrets = secretInputValues(toRun, state.flows, { ...payload.globals as Record<string, string>, ...payload.environment as Record<string, string> });
    const typed = new Set(state.settings?.maskSecrets === false ? [] : secrets); // the Console only knows the secrets of the workspace
    const hides = state.settings?.maskSecrets !== false;
    let ofRow: { row?: number; values: Set<string> } = { values: typed };
    const secretsNow = () => { // with those of the row that runs
      const row = getFlowRun(runKey)?.row;
      if (hides && file && row !== undefined && row !== ofRow.row) ofRow = { row, values: new Set([...typed, ...rowSecrets(file.columns, file.rows[row - 1])]) };
      return ofRow.values;
    };
    // the server only has the AI settings in memory: it may have started again since it was given them
    if (aiReady && withInner.some(f => f.nodes.some(n => n?.type === 'ai' && n.data?.mode !== 'saved'))) await syncAiConfig().catch(() => { /* the run says what is wrong */ });
    await startFlowRun(runKey, payload, entry => dispatch({ type: 'ADD_CONSOLE_LOG', payload: maskDeep(entry, secretsNow()), workspaceId }), {
      secrets,
      ...(file ? { data: { file: file.name, columns: file.columns, source: file.rows, total: only?.length ?? file.rows.length } } : {}),
      // read again during the run: a breakpoint can be set meanwhile, also in a flow it runs
      breakpoints: () => breakpointsOf(workspaceId, toRun, state.flows),
      // with the secrets of before and of after: the run can have set one
      onEnd: ended => {
        const now = appStateNow.current ?? latest.current; // the editor can be closed since
        if (!historyOn(now.settings) || (now.activeWorkspaceId === workspaceId && !now.flows.some(f => f.id === flow.id))) return;
        keepRun(workspaceId, flow.id, ended, [...secrets, ...[state, latest.current, now].flatMap(s => [...knownSecrets(s)])]).catch(() => toast.error('This run could not be kept in the history.'));
      },
    });
  }
  // as long as the file is the one of the run on the screen
  const launch = getLaunch(runKey);
  const canRerun = !active && !!run?.data?.source && run.data.source === launch?.file.rows && errors.length === 0;
  const rerun = canRerun ? (rows: number[]) => void start(launch!.values, launch, rows) : undefined;
  async function openPast(past: PastRun) {
    const kept = await readPastRun(state.activeWorkspaceId, past.id);
    if (!kept) { toast.error('The steps of this run are no longer there.'); return; }
    if (!showPastRun(runKey, past, kept)) return;
    setBrowsing(false);
    setMenu(null);
    setSheet('run');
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

  // where the run is paused comes into view when it is not
  const pausedBlock = run?.at && blockOf(run.at);
  useEffect(() => {
    const node = pausedBlock && nodes.find(n => n.id === pausedBlock);
    const r = box.current?.getBoundingClientRect();
    if (!node || !r) return;
    const from = screenToFlowPosition({ x: r.left, y: r.top });
    const to = screenToFlowPosition({ x: r.right, y: r.bottom });
    if (node.x < from.x || node.y < from.y || node.x + 208 > to.x || node.y + 60 > to.y) void setCenter(node.x + 104, node.y + 40, { zoom: getZoom(), duration: 200 });
  }, [run?.at]); // eslint-disable-line react-hooks/exhaustive-deps

  // its items are for what is selected: a press anywhere else closes it
  useEffect(() => {
    if (!blockMenu) return undefined;
    const close = (e: PointerEvent) => { if (!(e.target as HTMLElement).closest?.('[role="menu"]')) setBlockMenu(null); };
    document.addEventListener('pointerdown', close, true);
    return () => document.removeEventListener('pointerdown', close, true);
  }, [blockMenu]);

  const only = selected.size === 1 && selectedEdges.size === 0 ? nodes.find(n => selected.has(n.id)) : undefined;
  const withInner = useMemo(() => [flow, ...subFlows(flow, state.flows).flows], [flow, state.flows]);
  const hasCleanup = useMemo(() => withInner.some(f => f.nodes.some(n => n?.type === 'cleanup')), [withInner]);
  const otherFlows = useMemo(() => state.flows.filter(f => f.id !== flow.id), [state.flows, flow.id]);
  const requestBlocks = useMemo(() => nodes.filter(sendsRequest), [nodes]);
  /** `inputs`: for their values, read before the flow has a collection or a variable. */
  const suggest = (what: 'blocks' | 'inputs') => {
    const vars: Record<string, string> = { ...state.globalVariables };
    const secret = new Set(Object.entries(state.globalVariableMeta ?? {}).filter(([, m]) => m?.secret).map(([k]) => k));
    if (what === 'blocks') for (const c of flowCollections(flow, state.collections, state.flows)) for (const v of (c.variable ?? []) as Array<{ key: string; value: string; secret?: boolean; type?: string }>) { vars[v.key] = v.value; if (v.secret || v.type === 'secret') secret.add(v.key); }
    for (const v of flowEnvironment(flow, state)?.values ?? []) if (v.enabled) { vars[v.key] = v.value; if (v.secret) secret.add(v.key); }
    for (const key of secret) if (key in vars) vars[key] = '••••••';
    if (what === 'blocks') for (const n of nodes) {
      const names = n.type === 'start' && Array.isArray(n.data.inputs) ? n.data.inputs.map((i: { name?: unknown }) => i?.name) : n.type === 'variable' ? [n.data.name] : n.type === 'flow' ? flowOutputs(state.flows.find(f => f.id === n.data.flowId)) : n.type === 'ai' ? aiNames(n) : n.type === 'loop' ? [n.data.itemVar || 'item', n.data.indexVar || 'index'] : n.type === 'cleanup' ? ['flowStatus'] : [];
      for (const v of names) if (typeof v === 'string' && v.trim() && v !== '__proto__') vars[v.trim()] = SET_BY_FLOW;
    }
    return buildAllVariableSuggestions(vars);
  };
  const suggestions = useMemo(() => suggest('blocks'), [flow, nodes, state.flows, state.collections, state.environments, state.activeEnvironmentId, state.globalVariables, state.globalVariableMeta]); // eslint-disable-line react-hooks/exhaustive-deps
  const lastRun = shownFlowRun(run?.live ?? run);
  const resultOf = (id: string) => { const from = id || (only && requestBefore(wellFormed(flow), only.id)); return from ? [...(lastRun?.steps ?? [])].reverse().find(s => s.result && !s.bodyCut && s.nodeId === from && !isInner(s))?.result : undefined; };
  const bodyOf = (id: string) => resultOf(id)?.body;
  const [previewed, setPreviewed] = useState<{ name: string; payload: Record<string, unknown>; hints: string[] } | null>(null);
  function previewAi(node: FlowNode) {
    const response = node.data.attach === true ? resultOf(String(node.data.from ?? '')) : undefined;
    setPreviewed({
      name: nodeLabel(node), payload: flowAiPreviewPayload(flow, node, state, lastRun, lastInputs(state.activeWorkspaceId, flow.id), response),
      hints: [lastRun ? 'Made with the values of the last run; the long ones are shortened here.' : 'The flow has not run yet: a variable without a value stays as {{name}}.', ...(node.data.attach === true && !response ? ['The response is not in it: run the flow once.'] : [])],
    });
  }
  const aiAnswer = useMemo(() => {
    const answer = only?.type === 'ai' && !lastRun?.past ? [...(lastRun?.steps ?? [])].reverse().find(s => s.nodeId === only.id && !isInner(s) && s.ai?.calls)?.ai?.answer : undefined;
    if (answer === undefined) return {};
    // the flow is synced and exported: a secret has no place in it
    return maskSecrets(answer, new Set([...knownSecrets(state), ...(lastRun?.secrets ?? [])])) === answer ? { answer } : { answerHidden: true };
  }, [only, lastRun, state.environments, state.globalVariables, state.globalVariableMeta, state.collections, state.collectionVariables]); // eslint-disable-line react-hooks/exhaustive-deps

  function resizeRun(e: ReactMouseEvent) {
    e.preventDefault();
    const from = { y: e.clientY, height: runHeight };
    const move = (ev: MouseEvent) => setRunHeight(Math.min(Math.max(120, from.height + from.y - ev.clientY), Math.max(200, window.innerHeight - 300)));
    const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  }

  const environment = flowEnvironment(flow, state);
  const settings = only && (
    <BlockSettings key={only.id} node={only} requestBlocks={requestBlocks} collections={state.collections} environments={state.environments} flows={otherFlows} onOpenFlow={onOpenFlow} suggestions={suggestions} problems={issues.filter(i => i.nodeId === only.id).map(i => i.message)} bodyOf={bodyOf} ai={{ state: webOnly ? 'web' : aiReady ? 'ready' : 'off', ...aiAnswer, onPreview: () => previewAi(only) }} breakpoint={breakpoints[only.id]} onBreakpoint={on => setPause(only.id, on)}
      onPatch={(patch, key) => change(g => patchData(g, only.id, patch), key && `${only.id} ${key}`)} onLabel={label => change(g => setLabel(g, only.id, label), `${only.id} label`)} onNote={note => change(g => setNote(g, only.id, note), `${only.id} note`)} onOpenRequest={openRequest} />
  );
  const requestPicker = menu && <RequestPicker collections={state.collections} onPick={r => add('request', Number.isNaN(menu.at.x) ? null : menu.at, menu.after, { collectionId: r.collectionId, requestId: r.requestId, name: r.name })} />;
  const openStep = (collectionId: string, requestId: string, step: FlowStep) => openRequest(collectionId, requestId, step.bodyDropped || step.bodyCut ? null : step.result as unknown as RequestResponse);

  const blockItems = (id: string): Array<[string, () => void]> => [
    ...(breakpoints[id] === undefined ? [['Add a breakpoint', () => setPause(id, true)]] : [[breakpoints[id] ? 'Disable the breakpoint' : 'Enable the breakpoint', () => setPause(id, !breakpoints[id])], ['Remove the breakpoint', () => setPause(id, null)]]) as Array<[string, () => void]>,
    ...(nodes.find(n => n.id === id)?.type === 'start' ? [] : [...(isEntry(only) ? [] : [['Duplicate', duplicate]]), ['Delete', remove]] as Array<[string, () => void]>),
  ];

  // ---- phone ----
  const askNext = (after: { id: string; out: string } | null) => { setLinking(null); setMenu({ screen: { x: 0, y: 0 }, at: { x: NaN, y: NaN }, after, requests: false }); };
  const taken = useMemo(() => new Set(edges.map(e => `${e.out} ${e.from}`)), [edges]);
  function linkTo(id: string) {
    if (!linking) return;
    if (!canConnect(flow, linking.id, linking.out, id)) { toast.info('This block cannot come next: tap another one.'); return; }
    change(g => connect(g, linking.id, linking.out, id));
    setLinking(null);
  }
  const [small, setSmall] = useState(false);
  useOnViewportChange({ onChange: v => setSmall(v.zoom < TOUCH_ZOOM) });
  const touch = useMemo<TouchOutputs | null>(() => (phone ? {
    taken,
    small,
    linking: linking && `${linking.out} ${linking.id}`,
    // while a link is being made, anywhere on another block is that block
    onAdd: (id, out) => { if (linking && linking.id !== id) linkTo(id); else askNext({ id, out }); },
    onLink: (id, out) => { setMenu(null); if (linking && linking.id !== id) { linkTo(id); return; } setLinking(was => (was?.id === id && was.out === out ? null : { id, out })); },
  } : null), [phone, taken, small, linking, flow]); // eslint-disable-line react-hooks/exhaustive-deps
  function onBlockTap(_e: unknown, node: BlockNode) {
    if (!phone) return;
    setMenu(null);
    if (linking) linkTo(node.id);
    else if (getZoom() < TOUCH_ZOOM) setToShow(node.id);
    else if (only?.id === node.id) setSheet('settings');
  }
  const phoneSheet = menu ? 'add' : sheet === 'settings' && settings ? 'settings' : sheet === 'run' && run ? 'run' : null;
  // what the sheet is about stays in view above it
  const inView = toShow ?? (phone && phoneSheet === 'settings' ? only?.id ?? null : null);
  const drawn = canvasNodes.some(n => n.id === inView);
  useEffect(() => {
    if (!inView || !drawn) return undefined;
    const timer = setTimeout(() => {
      const node = nodes.find(n => n.id === inView);
      if (node) setCenter(node.x + 91, node.y + 60, { zoom: Math.max(0.9, getZoom()), duration: 200 });
      setToShow(null);
    }, 60); // once the canvas has its new height
    return () => clearTimeout(timer);
  }, [inView, drawn, phoneSheet]); // eslint-disable-line react-hooks/exhaustive-deps
  // the whole flow above its results
  useEffect(() => {
    if (!phone || phoneSheet !== 'run') return undefined;
    const timer = setTimeout(() => void fitView({ maxZoom: 1, padding: 0.1, duration: 200 }), 60);
    return () => clearTimeout(timer);
  }, [phone, phoneSheet, fitView]);
  const [phoneStart] = useState(() => { const s = phone ? nodes.find(n => n.type === 'start') : undefined; return s ? { x: 24 - s.x, y: 140 - s.y, zoom: 1 } : undefined; });
  const linkingFrom = linking && nodes.find(n => n.id === linking.id);
  const barButton = (label: string, icon: string, onClick: () => void, disabled = false, pressed?: boolean) => (
    <button key={label} type="button" aria-label={label} title={label} aria-pressed={pressed} disabled={disabled} onClick={onClick} className={`flex h-11 min-w-0 flex-1 items-center justify-center disabled:opacity-30 ${pressed ? 'text-orange-400' : 'text-slate-300'}`}><Svg d={icon} className="h-5 w-5" /></button>
  );
  const phoneControls = (
    <>
      {linkingFrom && (
        <div className="flex items-center gap-2 border-t border-orange-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-200" role="status">
          <span className="min-w-0 flex-1">Tap the block that comes after <strong>{nodeLabel(linkingFrom)}</strong>{outputLabel(linkingFrom, linking!.out) ? ` (${outputLabel(linkingFrom, linking!.out)})` : ''}</span>
          {taken.has(`${linking!.out} ${linking!.id}`) && <button type="button" className={`${buttonClass} min-h-9`} onClick={() => { change(g => ({ ...g, edges: g.edges.filter(e => !(e.from === linking!.id && e.out === linking!.out)) })); setLinking(null); }}>Unlink</button>}
          <button type="button" className={`${buttonClass} min-h-9`} onClick={() => setLinking(null)}>Cancel</button>
        </div>
      )}
      {phoneSheet && (
        <section className="flex h-[48dvh] shrink-0 flex-col border-t border-slate-600 bg-slate-900" aria-label={phoneSheet === 'add' ? 'Add a block' : phoneSheet === 'run' ? 'Results' : 'Settings of the block'} data-testid="flow-sheet">
          {phoneSheet === 'run' && <FlowRunPanel run={run!} onRow={row => chooseRow(runKey, row)} onRerun={rerun} height="100%" phone focusNode={only?.id ?? null} onStep={id => pick([id])} onClose={() => { clearFlowRun(runKey); setSheet(null); }} onOpenRequest={openStep} />}
          {phoneSheet !== 'run' && (
            <>
              <div className="flex items-center border-b border-slate-700 pl-3 text-xs font-semibold text-slate-200">
                <span className="min-w-0 flex-1 truncate">{phoneSheet === 'add' ? 'Add a block' : nodeLabel(only!)}</span>
                <button type="button" aria-label="Close" className="flex h-10 w-11 items-center justify-center text-slate-400" onClick={() => { if (menu) setMenu(null); else setSheet(null); }}><Svg d={ICON.close} className="h-4 w-4" /></button>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto">
                {phoneSheet === 'settings' && settings}
                {phoneSheet === 'add' && (menu!.requests ? <div className="p-2">{requestPicker}</div> : (
                  <div className="grid grid-cols-2 gap-2 p-3">
                    {ADDABLE.filter(type => type !== 'cleanup' || !menu!.after).map(type => <button key={type} type="button" className="flex min-h-11 items-center gap-2 rounded border border-slate-700 bg-slate-800 px-3 text-left text-xs text-slate-200" onClick={() => (type === 'request' ? setMenu({ ...menu!, requests: true }) : add(type, null, menu!.after))}><span className={BLOCKS[type].text}><BlockIcon type={type} /></span>{BLOCKS[type].label}</button>)}
                  </div>
                ))}
              </div>
            </>
          )}
        </section>
      )}
      <div className="flex shrink-0 items-stretch border-t border-slate-700 bg-slate-900" role="toolbar" aria-label="Edit the flow">
        {barButton('Add a block', ICON.plus, () => (menu ? setMenu(null) : askNext(null)), false, !!menu)}
        {barButton('Settings of the block', ICON.pencil, () => { setMenu(null); setSheet(s => (s === 'settings' && !menu ? null : 'settings')); }, !only, phoneSheet === 'settings')}
        {barButton('Undo', ICON.undo, history.undo, !history.canUndo)}
        {barButton('Redo', ICON.redo, history.redo, !history.canRedo)}
        {barButton('Duplicate', ICON.copy, duplicate, selected.size === 0 || isEntry(only))}
        {barButton('Delete', ICON.trash, remove, selected.size + selectedEdges.size === 0 || only?.type === 'start')}
        {barButton('Arrange', ICON.arrange, () => { change(arrange); requestAnimationFrame(() => requestAnimationFrame(() => void fitView({ maxZoom: 1, duration: 200 }))); })}
        {run && barButton('Results', ICON.play, () => { setMenu(null); setSheet(s => (s === 'run' && !menu ? null : 'run')); }, false, phoneSheet === 'run')}
      </div>
    </>
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-700 bg-slate-900 px-3 py-2">
        <button type="button" className={buttonClass} onClick={onBack}><Svg d={ICON.back} className="h-3.5 w-3.5" />Flows</button>
        <input aria-label="Name of the flow" className="min-w-[8rem] max-w-xs flex-1 rounded border border-transparent bg-transparent px-1.5 py-1 text-sm font-semibold text-slate-100 hover:border-slate-600 focus:border-orange-500 focus:outline-none" value={name ?? flow.name} maxLength={200}
          onChange={e => setName(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setName(null); }}
          onBlur={() => { if (name !== null && name.trim() && name.trim() !== flow.name) dispatch({ type: 'FLOW_UPDATE', payload: { id: flow.id, patch: { name: name.trim(), updatedAt: new Date().toISOString() } } }); setName(null); }} />
        <span className="hidden truncate text-[11px] text-slate-500 md:inline" title="The environment of this flow: change it in the Start block">{environment ? environment.name : 'No environment'}</span>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
          <button type="button" className={buttonClass} title="What this flow is for" onClick={() => setWriting(true)}><Svg d={ICON.docs} className="h-3.5 w-3.5" />{phone ? 'Docs' : 'Documentation'}</button>
          <button type="button" className={buttonClass} title="Past runs" aria-label="Past runs" onClick={() => setBrowsing(true)}><Svg d={ICON.history} className="h-3.5 w-3.5" />{!phone && 'History'}</button>
          <button type="button" className={buttonClass} title="Export the flow as a JSON file" aria-label="Export the flow" onClick={() => setSharing(true)}><Svg d={ICON.export} className="h-3.5 w-3.5" />{!phone && 'Export'}</button>
          <FlowScheduleButton flow={flow} compact={phone} />
          {issues.length > 0 && (
            <div className="relative">
              <button type="button" aria-expanded={showProblems} className={`${buttonClass} ${errors.length > 0 ? '!border-amber-700 !text-amber-300' : ''}`} onClick={() => setShowProblems(s => !s)}>{errors.length > 0 ? `${errors.length} problem${errors.length > 1 ? 's' : ''}` : `${issues.length} warning${issues.length > 1 ? 's' : ''}`}</button>
              {showProblems && (
                <ul className="fixed inset-x-2 z-30 mt-1 max-h-80 overflow-y-auto md:absolute md:inset-x-auto md:right-0 md:top-full md:w-80 rounded border border-slate-600 bg-slate-800 py-1 text-xs shadow-xl" aria-label="Problems">
                  {issues.map((i, n) => <li key={n}><button type="button" disabled={!i.nodeId} className={`w-full px-3 py-1.5 text-left hover:bg-slate-700 ${i.level === 'error' ? 'text-amber-300' : 'text-slate-400'}`} onClick={() => { show(i.nodeId!); setShowProblems(false); }}>{i.message}</button></li>)}
                </ul>
              )}
            </div>
          )}
          {!active && <button type="button" className={primaryClass} disabled={errors.length > 0} title={errors.length > 0 ? errors[0].message : 'Run the flow'} onClick={() => start()}><Svg d={ICON.play} className="h-3.5 w-3.5" />Run</button>}
          {!active && <button type="button" className={buttonClass} disabled={errors.length > 0} aria-label="Run with a data file" title="Run once per row of a CSV or JSON file" onClick={() => { setMenu(null); setLinking(null); setAsking(true); }}><Svg d={ICON.table} className="h-3.5 w-3.5" />{!phone && 'Data'}</button>}
          {active && (run!.status === 'paused'
            ? <button type="button" className={primaryClass} onClick={control(resumeFlowRun)}><Svg d={ICON.play} className="h-3.5 w-3.5" />Resume</button>
            : <button type="button" className={buttonClass} disabled={!run!.runId} onClick={control(pauseFlowRun)}><Svg d={ICON.pause} className="h-3.5 w-3.5" />Pause</button>)}
          {run?.status === 'paused' && <button type="button" className={buttonClass} title="Run one block, then pause again" onClick={control(stepFlowRun)}><Svg d={ICON.step} className="h-3.5 w-3.5" />Step</button>}
          {active && <button type="button" className={buttonClass} onClick={control(stopFlowRun)}><Svg d={ICON.stop} className="h-3.5 w-3.5" />{run!.cleaning && (!run!.data || run!.stoppedAt) ? 'Stop the cleanup' : run!.stoppedAt && hasCleanup ? 'Stop now' : 'Stop'}</button>}
        </div>
      </div>
      {flowCollections(flow, state.collections, state.flows).map(c => <PendingScriptsNotice key={c._id} name={c.info.name} scripts={pendingScripts(c, c.info.name)} onEnable={() => dispatch({ type: 'APPROVE_SCRIPTS', payload: { collectionId: c._id } })} />)}
      <PendingScriptsNotice name={flow.name} scripts={pendingFlowScripts(withInner)} onEnable={() => dispatch({ type: 'APPROVE_FLOW_SCRIPTS', payload: withInner.map(f => f.id) })} />
      {!phone && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-700 bg-slate-900 px-3 py-1.5" role="toolbar" aria-label="Blocks">
          {ADDABLE.map(type => (
            <button key={type} type="button" draggable className={`${buttonClass} cursor-grab`} title={`${BLOCKS[type].help}. Click to add, or drag onto the canvas.`}
              onDragStart={e => { e.dataTransfer.setData(BLOCK_DRAG_TYPE, type); e.dataTransfer.effectAllowed = 'move'; }}
              onClick={e => { if (type === 'request') { const r = e.currentTarget.getBoundingClientRect(); setMenu(m => (m ? null : { ...menuPlace(r.left, 0), at: { x: NaN, y: NaN }, after: null, requests: true })); } else add(type, null, null); }}>
              <span className={BLOCKS[type].text}><BlockIcon type={type} /></span>{BLOCKS[type].label}
            </button>
          ))}
          <span className="hidden text-[11px] text-slate-500 2xl:inline">Requests can also be dragged from the side panel.</span>
          <div className="ml-auto flex items-center gap-1">
            <button type="button" aria-label="Undo" title="Undo" className={buttonClass} disabled={!history.canUndo} onClick={history.undo}><Svg d={ICON.undo} className="h-3.5 w-3.5" /></button>
            <button type="button" aria-label="Redo" title="Redo" className={buttonClass} disabled={!history.canRedo} onClick={history.redo}><Svg d={ICON.redo} className="h-3.5 w-3.5" /></button>
            <button type="button" aria-label="Arrange" className={buttonClass} title="Put the blocks in order" onClick={() => { change(arrange); requestAnimationFrame(() => requestAnimationFrame(() => void fitView({ maxZoom: 1, duration: 200 }))); }}><Svg d={ICON.arrange} className="h-3.5 w-3.5" /><span className="hidden 2xl:inline">Arrange</span></button>
          </div>
        </div>
      )}
      <div className="flex min-h-0 flex-1">
        <div ref={box} tabIndex={-1} className="relative min-w-0 flex-1 outline-none" onKeyDown={onKeyDown} onDrop={onDrop} data-testid="flow-canvas"
          onDragOver={e => { if ([REQUEST_DRAG_TYPE, BLOCK_DRAG_TYPE].some(t => e.dataTransfer.types.includes(t))) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; } }}
          onPointerDownCapture={e => { setShowProblems(false); if (!(e.target as HTMLElement).closest('[data-add-menu]')) { setBlockMenu(null); setMenu(null); if (!phone && !(e.target as HTMLElement).closest('input, select, textarea, button')) box.current?.focus({ preventScroll: true }); } }}>
          <TouchContext.Provider value={touch}>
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
            nodesConnectable={!phone}
            edgesReconnectable={!phone}
            onNodeClick={onBlockTap}
            onNodeContextMenu={(e, node) => {
              if (phone) return;
              e.preventDefault();
              if (!selected.has(node.id)) pick([node.id]);
              setMenu(null);
              const r = box.current!.getBoundingClientRect();
              setBlockMenu({ id: node.id, x: Math.max(4, Math.min(e.clientX - r.left, r.width - 200)), y: Math.max(4, Math.min(e.clientY - r.top, r.height - 150)) });
            }}
            onMoveStart={() => setBlockMenu(null)}
            onPaneClick={() => setLinking(null)}
            deleteKeyCode={null}
            multiSelectionKeyCode={['Meta', 'Control', 'Shift']}
            selectionKeyCode="Shift"
            minZoom={0.1}
            maxZoom={2}
            fitView={!phone}
            defaultViewport={phoneStart}
            fitViewOptions={{ maxZoom: 1, padding: 0.2 }}
          >
            <Background gap={20} />
            <Controls showInteractive={false} />
          </ReactFlow>
          </TouchContext.Provider>
          {nodes.length <= 1 && edges.length === 0 && <p className="pointer-events-none absolute inset-x-0 bottom-8 text-center text-xs text-slate-500">{phone ? 'Tap the + of the Start block to add what comes next.' : 'Drag from the dot of the Start block, or click a block above.'}</p>}
          {blockMenu && nodes.some(n => n.id === blockMenu.id) && (
            <div data-add-menu role="menu" aria-label="Block" className="absolute z-20 w-48 rounded border border-slate-600 bg-slate-800 py-1 text-xs text-slate-200 shadow-xl" style={{ left: blockMenu.x, top: blockMenu.y }} onKeyDown={e => { if (e.key === 'Escape') { setBlockMenu(null); box.current?.focus(); } }}>
              {blockItems(blockMenu.id).map(([label, act], i) => <button key={label} type="button" role="menuitem" autoFocus={i === 0} className="block w-full px-3 py-1.5 text-left hover:bg-slate-700" onClick={() => { act(); setBlockMenu(null); box.current?.focus({ preventScroll: true }); }}>{label}</button>)}
            </div>
          )}
          {menu && !phone && (
            <div data-add-menu className="absolute z-20 w-64 rounded border border-slate-600 bg-slate-800 p-1.5 shadow-xl" style={{ left: menu.screen.x, top: menu.screen.y }} onKeyDown={e => { if (e.key === 'Escape') { setMenu(null); box.current?.focus(); } }} aria-label="Add a block" role="dialog">
              {menu.requests
                ? requestPicker
                : ADDABLE.filter(type => type !== 'cleanup').map((type, i) => <button key={type} type="button" autoFocus={i === 0} className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-slate-200 hover:bg-slate-700" onClick={() => (type === 'request' ? setMenu({ ...menu, requests: true }) : add(type, menu.at, menu.after))}><span className={BLOCKS[type].text}><BlockIcon type={type} /></span>{BLOCKS[type].label}{type === 'request' && '…'}</button>)}
            </div>
          )}
        </div>
        {!phone && (only || selected.size + selectedEdges.size > 0) && (
          <aside className={`${only?.type === 'script' || only?.type === 'ai' ? 'w-[30rem] max-w-[60%]' : 'w-72'} shrink-0 overflow-y-auto border-l border-slate-700 bg-slate-900`} aria-label="Selection">
            {only ? settings : <p className="p-3 text-xs text-slate-400">{[selected.size > 0 && `${selected.size} block${selected.size > 1 ? 's' : ''}`, selectedEdges.size > 0 && `${selectedEdges.size} link${selectedEdges.size > 1 ? 's' : ''}`].filter(Boolean).join(' and ')} selected</p>}
            {only?.type !== 'start' && (
              <div className="flex gap-1.5 border-t border-slate-700 p-3">
                {selected.size > 0 && !isEntry(only) && <button type="button" className={buttonClass} onClick={duplicate}><Svg d={ICON.copy} className="h-3.5 w-3.5" />Duplicate</button>}
                <button type="button" className={`${buttonClass} hover:!text-red-400`} onClick={remove}><Svg d={ICON.trash} className="h-3.5 w-3.5" />Delete</button>
              </div>
            )}
          </aside>
        )}
      </div>
      {phone && phoneControls}
      {previewed && <FlowAiPreviewDialog {...previewed} onClose={() => setPreviewed(null)} />}
      {sharing && <Suspense fallback={null}><FlowExportDialog flow={flow} onClose={() => setSharing(false)} /></Suspense>}
      {exporting && <Suspense fallback={null}><FlowDocsExport flow={flow} onClose={() => setExporting(false)} /></Suspense>}
      {writing && <FlowDocsDialog name={flow.name} onExport={() => { setWriting(false); setExporting(true); }} text={typeof flow.description === 'string' ? flow.description : ''} onClose={() => setWriting(false)}
        onSave={text => { dispatch({ type: 'FLOW_UPDATE', payload: { id: flow.id, patch: { description: text || undefined, updatedAt: new Date().toISOString() } } }); setWriting(false); }} />}
      {browsing && <FlowHistoryDialog workspaceId={state.activeWorkspaceId} flowId={flow.id} name={flow.name} on={historyOn(state.settings)} busy={active} shown={run?.past} onOpen={past => void openPast(past)} onClose={() => setBrowsing(false)}
        mask={text => (state.settings?.maskSecrets === false ? text : maskSecrets(text, buildAllSecretValues(state.environments, state.globalVariables, state.globalVariableMeta)))} />}
      {asking && <InputsDialog name={flow.name} inputs={inputs} last={lastInputs(state.activeWorkspaceId, flow.id)} suggestions={suggest('inputs')} data={getLaunch(runKey)} onRun={(values, data) => start(values, data)} onCancel={() => setAsking(false)} />}
      {run && !phone && (
        <>
          <div role="separator" aria-orientation="horizontal" title="Drag to resize" className="h-0.5 shrink-0 cursor-row-resize bg-slate-700 transition-colors hover:bg-orange-500" onMouseDown={resizeRun} />
          <FlowRunPanel run={run} onRow={row => chooseRow(runKey, row)} onRerun={rerun} height={runHeight} focusNode={only?.id ?? null} onStep={id => pick([id])} onClose={() => clearFlowRun(runKey)}
            onOpenRequest={openStep} />
        </>
      )}
    </div>
  );
}

export default function FlowEditor(props: Props) {
  return <ReactFlowProvider><Editor key={props.flow.id} {...props} /></ReactFlowProvider>;
}
