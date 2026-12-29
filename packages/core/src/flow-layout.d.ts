import type { ApilixFlow, FlowEdge, FlowNode } from '../types';

export interface Point { x: number; y: number }
/** What the editor changes: undo and redo go from one to another. */
export type FlowGraph = Pick<ApilixFlow, 'nodes' | 'edges'>;

export const COLUMN: number;
export const ROW: number;
export function drawable(nodes: readonly unknown[]): FlowNode[];
export function drawableEdges(edges: readonly unknown[], nodes: readonly FlowNode[]): FlowEdge[];
export function placeAfter(g: FlowGraph, id: string | null, added?: FlowNode): Point;
export function moveBlocks<G extends FlowGraph>(g: G, to: ReadonlyMap<string, Point>): G;
export function arrange<G extends FlowGraph>(g: G): G;
