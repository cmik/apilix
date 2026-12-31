import type { ApilixFlow, FlowNode, FlowNodeType } from '../types';

export interface FlowIssue { level: 'error' | 'warning'; nodeId?: string; message: string }

export const FLOW_VERSION: number;
export const MAX_FLOWS: number;
export const MAX_NODES: number;
export const MAX_EDGES: number;
export const MAX_NAME: number;
export const MAX_DESCRIPTION: number;
export const MAX_NOTE: number;
/** Characters of a value, of a message to the AI, of its saved answer. */
export const MAX_VALUE: number;
export const MAX_VALUE_NOTE: number;
export const MAX_RULES: number;
export const MAX_INPUTS: number;
export const MAX_LOOP: number;
export const DEFAULT_LOOP: number;
export const MAX_TOGETHER: number;
export const MAX_BRANCHES: number;
/** Of a Switch block. */
export const MAX_CASES: number;
export const MAX_CASE_NAME: number;
export const MAX_FLOW_LEVELS: number;
export const MAX_SCRIPT: number;
/** Of an AI block: the fields of its answer, its length, how long to wait for it. */
export const MAX_FIELDS: number;
export const MAX_ANSWER_TOKENS: number;
export const MIN_AI_MS: number;
export const MAX_AI_MS: number;
export const MAX_RETRIES: number;
export const MAX_WAIT_MS: number;
/** Of a Wait until block, in milliseconds: between two requests, and in all. */
export const MIN_INTERVAL: number;
export const MAX_UNTIL_MS: number;
export const NODE_TYPES: FlowNodeType[];
export const OUTPUTS: Record<FlowNodeType, string[]>;
/** How a case of a Switch block can compare. */
export const CASE_OPS: string[];
/** What stands on the output of a case: its name, or what it compares with. */
export function caseLabel(c: unknown): string;
export function outputsOf(node: { type: string; data?: unknown } | null | undefined): string[];
/** Start or Cleanup: nothing leads to it, and a flow has one of each at most. */
export function isEntry(node: { type?: unknown } | null | undefined): boolean;
/** Does this block send a request of a collection, whose response the next ones can read? */
export function sendsRequest(node: { type?: unknown } | null | undefined): boolean;
export const PICKS: Array<'json' | 'header' | 'status' | 'body'>;
export const TYPE_LABEL: Record<FlowNodeType, string>;
export function readFlows(raw: unknown): ApilixFlow[];
export function checkFlow(raw: unknown, context?: { collections?: unknown[]; environments?: unknown[]; flows?: unknown[]; checked?: Map<string, FlowIssue | null> }): { flow: ApilixFlow | null; issues: FlowIssue[] };
/** The flows a flow runs, and those they run, without the flow itself. `via`: the block of the flow that leads to each. */
export function subFlows(flow: Pick<ApilixFlow, 'id' | 'name' | 'nodes'>, flows: unknown): { flows: ApilixFlow[]; via: Map<string, string>; problems: Array<{ nodeId: string; message: string }> };
/** Does this flow, or one it runs, have a script that goes by no collection? */
export function hasLooseScript(flow: Pick<ApilixFlow, 'id' | 'name' | 'nodes'>, flows: unknown): boolean;
/** The first block that calls the AI when this flow runs, in it or in a flow it runs. */
export function liveAiBlock(flow: Pick<ApilixFlow, 'id' | 'name' | 'nodes'>, flows: unknown): { flowId: string; node: FlowNode } | null;
export function findFlow(flows: unknown, wanted: string): { flow: ApilixFlow | null; error?: string };
export function flowContent(flow: unknown): unknown;
/** The beginning of a description on one line, without the marks of Markdown. */
export function firstWords(markdown: unknown, max?: number): string;
/** The values of a workspace that are flagged secret, of 4 characters or more. */
export function workspaceSecrets(workspace: { environments?: unknown; globalVariables?: unknown; globalVariableMeta?: unknown; collections?: unknown; collectionVariables?: unknown }): Set<string>;
export function nodeLabel(node: Pick<FlowNode, 'type' | 'label' | 'data'>): string;
export function variableNameError(name: unknown): string | null;
export function indexRequests(collections: unknown): Map<string, Map<string, string>>;
/** Stop a run, from the state it reads: its cleanup still runs. Asked again, or while the cleanup runs, it cuts that too. */
export function stopFlow(runState: { paused?: boolean; stopped?: boolean; cleaning?: boolean; cut?: boolean }): void;
