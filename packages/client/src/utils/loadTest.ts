// Pieces of the load-test view that need no React: the form, its validation, the report types and the chart geometry.
// The numbers and the guard-rails come from the server (see @apilix/core/load-runner); the two default limits are
// repeated here only to warn before sending.

export const LOAD_DEFAULT_LIMITS = { users: 50, durationMs: 60000 } as const;
export const LOAD_HARD_LIMITS = { users: 1000, durationMs: 3600000 } as const;

export type LoadProfileType = 'constant' | 'ramp' | 'steps';
export type HostKind = 'local' | 'private' | 'public' | 'unknown';

export interface LoadForm {
  type: LoadProfileType;
  users: string;
  duration: string;
  ramp: string;
  steps: string;
  delay: string;
  noScripts: boolean;
  p95: string;
  max: string;
  errorRate: string;
  abortRate: string;
}

export const DEFAULT_LOAD_FORM: LoadForm = {
  type: 'constant', users: '10', duration: '30s', ramp: '10s', steps: '10:20s,50:30s',
  delay: '', noScripts: false, p95: '', max: '', errorRate: '', abortRate: '50',
};

export interface LatencySummary { count: number; min?: number; mean?: number; p50?: number; p90?: number; p95?: number; p99?: number; max?: number }
export interface LoadSeriesPoint { t: number; users: number; requests: number; errors: number; avgMs: number; p95Ms: number; maxMs: number; partial?: boolean }
export interface LoadProgress { elapsedMs: number; users: number; requests: number; errors: number; p95Ms: number; last: LoadSeriesPoint | null }
export interface LoadReport {
  version: number;
  startedAt: string;
  durationMs: number;
  profile: { type: string; maxUsers: number; plannedDurationMs: number };
  stopReason: 'completed' | 'stopped' | 'circuit-breaker' | 'unconfirmed-host' | 'error';
  hosts: Array<{ host: string; kind: HostKind }>;
  totals: { requests: number; errors: number; errorRatePct: number; assertionFailures: number; bytes: number; requestsPerSecond: number };
  latency: LatencySummary;
  statuses: Record<string, number>;
  byRequest: Array<{ name: string; method: string; count: number; errors: number; latency: LatencySummary }>;
  series: LoadSeriesPoint[];
  warnings: string[];
  untrustedHosts?: Array<{ host: string; reason: string }>;
  thresholds?: { breached: Array<{ metric: string; message: string }>; passed: boolean };
}

/** "30", "30s", "1500ms", "2m", "1h" -> milliseconds, or null when it is not a duration. */
export function parseDurationMs(text: string): number | null {
  const t = text.trim().toLowerCase();
  let unit = 1000;
  let digits = t;
  if (t.endsWith('ms')) { unit = 1; digits = t.slice(0, -2); }
  else if (t.endsWith('s')) digits = t.slice(0, -1);
  else if (t.endsWith('m')) { unit = 60000; digits = t.slice(0, -1); }
  else if (t.endsWith('h')) { unit = 3600000; digits = t.slice(0, -1); }
  if (digits === '' || !/^\d+(\.\d+)?$/.test(digits)) return null;
  const ms = Math.round(Number(digits) * unit);
  return ms > 0 ? ms : null;
}

function wholeNumber(text: string, min: number, max: number): number | null {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= min && n <= max ? n : null;
}

export function parseSteps(text: string): Array<{ users: number; durationMs: number; raw: { users: string; duration: string } }> | string {
  const parts = text.split(',').map(s => s.trim()).filter(Boolean);
  if (parts.length === 0) return 'Add at least one step, for example 10:20s,50:30s';
  if (parts.length > 50) return 'At most 50 steps';
  const out = [];
  for (const part of parts) {
    const i = part.indexOf(':');
    if (i <= 0 || i === part.length - 1) return `Step "${part}" must look like 10:20s (users:duration)`;
    const users = wholeNumber(part.slice(0, i), 0, LOAD_HARD_LIMITS.users);
    const durationMs = parseDurationMs(part.slice(i + 1));
    if (users === null) return `Step "${part}": users must be a whole number from 0 to ${LOAD_HARD_LIMITS.users}`;
    if (durationMs === null) return `Step "${part}": the duration must look like 20s, 2m or 1500ms`;
    out.push({ users, durationMs, raw: { users: String(users), duration: part.slice(i + 1) } });
  }
  return out;
}

export interface BuiltLoad {
  error?: string;
  profile?: Record<string, unknown>;
  thresholds?: { p95Ms?: number; maxMs?: number; maxErrorRatePct?: number };
  delay?: number;
  abortErrorRatePct?: number;
  /** Peak users and planned duration, to warn before the server refuses. */
  maxUsers?: number;
  durationMs?: number;
}

function optionalMs(text: string, label: string): { value?: number; error?: string } {
  if (text.trim() === '') return {};
  const n = wholeNumber(text, 1, 3600000);
  return n === null ? { error: `${label} must be a number of milliseconds (1 to 3 600 000)` } : { value: n };
}

/** The request the server expects, or the first thing that is wrong in the form. */
export function buildLoad(form: LoadForm): BuiltLoad {
  let profile: Record<string, unknown>;
  let maxUsers: number;
  let durationMs: number;
  if (form.type === 'steps') {
    const steps = parseSteps(form.steps);
    if (typeof steps === 'string') return { error: steps };
    maxUsers = Math.max(...steps.map(s => s.users));
    durationMs = steps.reduce((sum, s) => sum + s.durationMs, 0);
    if (maxUsers < 1) return { error: 'At least one step needs a user' };
    if (durationMs > LOAD_HARD_LIMITS.durationMs) return { error: 'The steps add up to more than 1 hour' };
    profile = { type: 'steps', steps: steps.map(s => s.raw) };
  } else {
    const users = wholeNumber(form.users, 1, LOAD_HARD_LIMITS.users);
    if (users === null) return { error: `Users must be a whole number from 1 to ${LOAD_HARD_LIMITS.users}` };
    const d = parseDurationMs(form.duration);
    if (d === null) return { error: 'The duration must look like 30s, 2m or 1h' };
    if (d > LOAD_HARD_LIMITS.durationMs) return { error: 'The duration cannot exceed 1 hour' };
    maxUsers = users;
    durationMs = d;
    profile = { type: form.type, users, duration: form.duration.trim() };
    if (form.type === 'ramp') {
      const r = parseDurationMs(form.ramp);
      if (r === null) return { error: 'The ramp must look like 10s or 1m' };
      if (r > d) return { error: 'The ramp cannot be longer than the duration' };
      profile.ramp = form.ramp.trim();
    }
  }
  const p95 = optionalMs(form.p95, 'The p95 limit');
  const max = optionalMs(form.max, 'The max limit');
  const delay = form.delay.trim() === '' ? { value: undefined } : { value: wholeNumber(form.delay, 0, 5000) ?? undefined };
  if (p95.error) return { error: p95.error };
  if (max.error) return { error: max.error };
  if (form.delay.trim() !== '' && delay.value === undefined) return { error: 'The think time must be a number of milliseconds from 0 to 5000' };
  let maxErrorRatePct: number | undefined;
  if (form.errorRate.trim() !== '') {
    const n = Number(form.errorRate);
    if (!Number.isFinite(n) || n < 0 || n > 100) return { error: 'The error-rate limit must be a percentage from 0 to 100' };
    maxErrorRatePct = n;
  }
  let abortErrorRatePct: number | undefined;
  if (form.abortRate.trim() !== '') {
    const n = Number(form.abortRate);
    if (!Number.isFinite(n) || n < 0 || n > 100) return { error: 'The circuit breaker must be a percentage from 0 to 100 (0 turns it off)' };
    abortErrorRatePct = n;
  }
  const thresholds = { ...(p95.value !== undefined ? { p95Ms: p95.value } : {}), ...(max.value !== undefined ? { maxMs: max.value } : {}), ...(maxErrorRatePct !== undefined ? { maxErrorRatePct } : {}) };
  return { profile, thresholds: Object.keys(thresholds).length ? thresholds : undefined, delay: delay.value, abortErrorRatePct, maxUsers, durationMs };
}

/** True when the load is above the default limits (the server will ask for a confirmation). */
export function exceedsDefaults(maxUsers: number, durationMs: number): boolean {
  return maxUsers > LOAD_DEFAULT_LIMITS.users || durationMs > LOAD_DEFAULT_LIMITS.durationMs;
}

// ─── Charts ─────────────────────────────────────────────────────────────────────

export function niceMax(v: number): number {
  if (!(v > 0)) return 1;
  const pow = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 5, 10]) if (v <= m * pow) return m * pow;
  return 10 * pow;
}

type SeriesKey = Exclude<keyof LoadSeriesPoint, 't' | 'partial'>;
export interface ChartLine { key: SeriesKey; label: string; color: string }
export interface ChartGeometry { yMax: number; lines: Array<{ key: string; label: string; color: string; d: string }>; ticks: Array<{ y: number; label: string }>; lastT: number }

/** Path data for each line of a chart in a W x H box with room for axes. At most 600 points are drawn. */
export function chartGeometry(allPoints: LoadSeriesPoint[], lines: ChartLine[], W = 560, H = 150): ChartGeometry | null {
  const series = allPoints.filter(p => !p.partial); // the last second is only partly elapsed
  if (series.length < 2) return null;
  let pts = series;
  if (pts.length > 600) {
    const k = Math.ceil(pts.length / 600);
    pts = [];
    for (let i = 0; i < series.length; i += k) {
      const group = series.slice(i, i + k);
      const pick = (key: SeriesKey) => Math.max(...group.map(p => p[key]));
      pts.push({ t: group[0].t, users: pick('users'), requests: pick('requests'), errors: pick('errors'), avgMs: pick('avgMs'), p95Ms: pick('p95Ms'), maxMs: pick('maxMs') });
    }
  }
  const L = 44, R = 8, T = 8, B = 20;
  const yMax = niceMax(Math.max(...lines.flatMap(l => pts.map(p => p[l.key]))));
  const x = (i: number) => L + (i / (pts.length - 1)) * (W - L - R);
  const y = (v: number) => T + (1 - v / yMax) * (H - T - B);
  const round = (n: number) => Math.round(n * 10) / 10;
  return {
    yMax,
    lastT: pts[pts.length - 1].t,
    ticks: [0, 0.5, 1].map(f => ({ y: round(y(yMax * f)), label: String(round(yMax * f)) })),
    lines: lines.map(l => ({ key: l.key, label: l.label, color: l.color, d: pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${round(x(i))} ${round(y(p[l.key]))}`).join('') })),
  };
}

/** The live series: one point per second, kept in order, the same second replaced by the newest. */
export function appendSeries(series: LoadSeriesPoint[], point: LoadSeriesPoint | null): LoadSeriesPoint[] {
  if (!point) return series;
  const last = series[series.length - 1];
  if (last && point.t < last.t) return series;
  if (last && point.t === last.t) return [...series.slice(0, -1), point];
  return [...series, point];
}

export function stopReasonText(reason: LoadReport['stopReason']): string {
  switch (reason) {
    case 'circuit-breaker': return 'Stopped by the circuit breaker: most of the last requests failed.';
    case 'unconfirmed-host': return 'Stopped: a request went to a host that was not confirmed.';
    case 'stopped': return 'Stopped before the planned end.';
    case 'error': return 'Stopped by an internal error.';
    default: return '';
  }
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 102.4) / 10} KB`;
  return `${Math.round(n / 104857.6) / 10} MB`;
}

/** Items of the collection that can be loaded: the folders and the requests, with their path as the label. */
export function listLoadTargets(items: Array<{ id?: string; name: string; item?: unknown[]; request?: unknown }>): Array<{ id: string; label: string; kind: 'folder' | 'request' }> {
  const out: Array<{ id: string; label: string; kind: 'folder' | 'request' }> = [];
  const walk = (nodes: typeof items, path: string[]) => {
    for (const n of nodes) {
      if (!n || !n.id) continue;
      const here = [...path, n.name];
      if (Array.isArray(n.item)) { out.push({ id: n.id, label: here.join(' / '), kind: 'folder' }); walk(n.item as typeof items, here); }
      else if (n.request) out.push({ id: n.id, label: here.join(' / '), kind: 'request' });
    }
  };
  walk(items, []);
  return out;
}

/** The items to send for a target ('' = the whole collection). null when it is gone. */
export function itemsForTarget<T extends { id?: string; item?: T[]; request?: unknown }>(items: T[], targetId: string): T[] | null {
  if (!targetId) return items;
  const find = (nodes: T[]): T[] | null => {
    for (const n of nodes) {
      if (n.id === targetId) return Array.isArray(n.item) ? n.item : [n];
      if (Array.isArray(n.item)) { const found = find(n.item); if (found) return found; }
    }
    return null;
  };
  return find(items);
}
