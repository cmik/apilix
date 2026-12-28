export interface LoadProfileSpec {
  type?: 'constant' | 'ramp' | 'steps';
  users?: number | string;
  duration?: number | string;
  ramp?: number | string;
  steps?: Array<{ users: number | string; duration: number | string }>;
}
export interface LoadProfile {
  type: 'constant' | 'ramp' | 'steps';
  durationMs: number;
  maxUsers: number;
  rampMs?: number;
  steps?: Array<{ users: number; durationMs: number }>;
  usersAt(tMs: number): number;
}
export interface LoadThresholds { maxMs?: number; p95Ms?: number; maxErrorRatePct?: number }
export interface LatencySummary { count: number; min?: number; mean?: number; p50?: number; p90?: number; p95?: number; p99?: number; max?: number }
export interface LoadSeriesPoint { t: number; users: number; requests: number; errors: number; avgMs: number; p95Ms: number; maxMs: number; partial?: boolean }
export type LoadStopReason = 'completed' | 'stopped' | 'circuit-breaker' | 'unconfirmed-host' | 'error';
export interface LoadReport {
  version: 1;
  startedAt: string;
  durationMs: number;
  profile: { type: string; maxUsers: number; plannedDurationMs: number; rampMs?: number; steps?: Array<{ users: number; durationMs: number }> };
  stopReason: LoadStopReason;
  hosts: Array<{ host: string; kind: HostKind }>;
  totals: { requests: number; errors: number; errorRatePct: number; assertionFailures: number; bytes: number; requestsPerSecond: number };
  latency: LatencySummary;
  statuses: Record<string, number>;
  byRequest: Array<{ name: string; method: string; count: number; errors: number; latency: LatencySummary }>;
  series: LoadSeriesPoint[];
  warnings: string[];
  /** Servers whose certificate was refused. */
  untrustedHosts?: Array<{ host: string; reason: string }>;
  thresholds?: LoadThresholds & { breached: Array<{ metric: string; limit: number; value: number; message: string }>; passed: boolean };
}
export type HostKind = 'local' | 'private' | 'public' | 'unknown';
export interface LoadProgress { elapsedMs: number; users: number; requests: number; errors: number; p95Ms: number; last: LoadSeriesPoint | null }
export interface LoadOptions {
  confirmLarge?: boolean;
  confirmHosts?: boolean;
  signal?: AbortSignal;
  onReady?(info: { hosts: Array<{ host: string; kind: HostKind }>; profile: { type: string; maxUsers: number; plannedDurationMs: number } }): void;
  onProgress?(snapshot: LoadProgress): void;
  csvText?: string | null;
  jsonRows?: unknown[] | null;
  now?(): number;
  sleep?(ms: number): Promise<void>;
  runIteration?(prepared: unknown, options: unknown): Promise<unknown>;
}
export const DEFAULT_LIMITS: Readonly<{ users: number; durationMs: number }>;
export const HARD_LIMITS: Readonly<{ users: number; durationMs: number }>;
export class LoadInputError extends Error {}
export class LoadGuardError extends Error { code: 'limits' | 'hosts'; details: unknown }
export function parseDuration(value: unknown, label?: string): number;
export function buildProfile(spec: LoadProfileSpec): LoadProfile;
export function exceedsDefaultLimits(profile: LoadProfile): { users?: number; durationMs?: number } | null;
export function classifyHost(hostname: string): HostKind;
export function hostOf(url: string): string;
export function declaredHosts(requests: unknown[], vars: Record<string, unknown>): Array<{ host: string; kind: HostKind }>;
export function isHttpRequest(item: unknown): boolean;
export function selectItems(items: unknown[], selector?: { folder?: string; request?: string }): unknown[] | null;
export function evaluateLoadThresholds(report: LoadReport, thresholds: LoadThresholds): NonNullable<LoadReport['thresholds']>;
export function normalizeThresholds(input: unknown): LoadThresholds | undefined;
export function runLoad(payload: Record<string, unknown> & { profile: LoadProfileSpec; thresholds?: LoadThresholds; abortErrorRatePct?: number; noScripts?: boolean }, options?: LoadOptions): Promise<LoadReport>;
