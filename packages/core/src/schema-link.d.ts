export type SchemaRunMode = 'off' | 'warn' | 'strict';
export interface SchemaLinkEntry { schemaId: string; match: string; mode?: SchemaRunMode }
export interface SchemaTestResult { name: string; passed: boolean | null; error: string | null; synthetic: true; skipped?: boolean; schemaSeverity?: 'fail' | 'warn' }
export const SCHEMA_MODES: SchemaRunMode[];
export function normalizeSchemaMode(mode: unknown): SchemaRunMode;
export function effectiveSchemaMode(runMode: SchemaRunMode, linkMode?: unknown): SchemaRunMode;
export function resolveSchemaLink(links: SchemaLinkEntry[] | undefined, status: number): SchemaLinkEntry | null;
export function buildSchemaTest(result: unknown, links: SchemaLinkEntry[] | undefined, schemas: unknown[], runMode: SchemaRunMode, ctx?: { registry?: unknown[]; timedOut?: Map<unknown, unknown> }): SchemaTestResult | null;
export function createSchemaChecker(opts?: { schemas?: unknown[]; links?: Record<string, SchemaLinkEntry[]>; mode?: unknown; ctx?: { registry?: unknown[]; timedOut?: Map<unknown, unknown> } }): ((item: unknown, result: unknown) => SchemaTestResult | null) | null;
export function schemaStatus(result: unknown): number | null;
