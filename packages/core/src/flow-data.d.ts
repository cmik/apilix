export interface FlowData {
  columns: string[];
  /** A value per column; null: this row does not have it. */
  rows: Array<Array<string | null>>;
}
export const MAX_ROWS: number;
export const MAX_COLUMNS: number;
export const MAX_DATA_CHARS: number;
export function readFlowData(content: string | Uint8Array, format: 'csv' | 'json'): FlowData;
export function checkFlowData(data: unknown): FlowData;
export function matchColumns(flow: { nodes: Array<{ type: string; data?: unknown }> }, columns: string[]): Array<{ name: string; input: boolean }>;
