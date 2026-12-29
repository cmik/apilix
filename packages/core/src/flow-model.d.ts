import type { ApilixFlow, FlowNode, FlowNodeType } from '../types';

export interface FlowIssue { level: 'error' | 'warning'; nodeId?: string; message: string }

export const FLOW_VERSION: number;
export const MAX_FLOWS: number;
export const MAX_NODES: number;
export const MAX_EDGES: number;
export const MAX_NAME: number;
export const MAX_RULES: number;
export const MAX_INPUTS: number;
export const MAX_LOOP: number;
export const DEFAULT_LOOP: number;
export const MAX_TOGETHER: number;
export const MAX_BRANCHES: number;
export const MAX_RETRIES: number;
export const MAX_WAIT_MS: number;
export const NODE_TYPES: FlowNodeType[];
export const OUTPUTS: Record<FlowNodeType, string[]>;
export function outputsOf(node: { type: string; data?: unknown } | null | undefined): string[];
export const PICKS: Array<'json' | 'header' | 'status' | 'body'>;
export const TYPE_LABEL: Record<FlowNodeType, string>;
export function readFlows(raw: unknown): ApilixFlow[];
export function checkFlow(raw: unknown, context?: { collections?: unknown[]; environments?: unknown[] }): { flow: ApilixFlow | null; issues: FlowIssue[] };
export function findFlow(flows: unknown, wanted: string): { flow: ApilixFlow | null; error?: string };
export function flowContent(flow: unknown): unknown;
export function nodeLabel(node: Pick<FlowNode, 'type' | 'label' | 'data'>): string;
export function variableNameError(name: unknown): string | null;
export function indexRequests(collections: unknown): Map<string, Map<string, string>>;
