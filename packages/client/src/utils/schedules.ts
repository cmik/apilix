import { parseInterval, checkWebhookUrl } from '@apilix/core/monitor-alerts';
import type { AppCollection, CollectionItem, DatabaseConnection, AppEnvironment, AppSettings, ResponseSchema, SchemaRunMode } from '../types';
import { scriptSecretKeys } from './scriptSecrets';
import { allowedDomainsFor } from './domains';
import { applyInheritedAuth } from './treeHelpers';
import { presetsOf, resolvePreset, DEFAULT_PRESET_OPTIONS } from './runPresets';
import { getAllRequestIds } from './treeHelpers';

// A schedule is what the user sets up here; the local server runs it while the app is open (see server/schedules.js).
// It is kept on this machine only, never in a collection or an export: the webhook URLs are secrets.

export type WebhookFormat = 'generic' | 'slack' | 'teams';

export interface ScheduleWebhook { url: string; format: WebhookFormat }

export interface Schedule {
  id: string;
  name: string;
  collectionId: string;
  /** Run preset of the collection (requests and options); absent = every request, default options. */
  presetId?: string;
  /** Environment to run with; absent = none. */
  environmentId?: string;
  every: string;
  enabled: boolean;
  webhooks: ScheduleWebhook[];
  alertAfter: number;
  onRecovery: boolean;
  repeatEvery?: string;
}

export const MAX_SCHEDULES = 20;
export const MAX_WEBHOOKS = 5;
export const EVERY_CHOICES = ['1m', '5m', '15m', '30m', '1h', '6h', '12h', '1d'];

const FORMATS: WebhookFormat[] = ['generic', 'slack', 'teams'];
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Problems of an entry the user is editing, by field; empty when it can be saved. */
export function scheduleProblems(s: Schedule, collections: AppCollection[]): Partial<Record<'name' | 'collectionId' | 'every' | 'repeatEvery' | 'alertAfter' | 'webhooks', string>> {
  const out: Partial<Record<'name' | 'collectionId' | 'every' | 'repeatEvery' | 'alertAfter' | 'webhooks', string>> = {};
  if (!s.name.trim()) out.name = 'A name is required';
  if (!collections.some(c => c._id === s.collectionId)) out.collectionId = 'Choose a collection';
  try { parseInterval(s.every); } catch { out.every = 'Between 10s and 7d, for example 15m or 1h'; }
  if (s.repeatEvery) { try { parseInterval(s.repeatEvery); } catch { out.repeatEvery = 'Between 10s and 7d, for example 6h'; } }
  if (!Number.isInteger(s.alertAfter) || s.alertAfter < 1 || s.alertAfter > 100) out.alertAfter = 'A whole number from 1 to 100';
  for (const h of s.webhooks) {
    const problem = checkWebhookUrl(h.url);
    if (problem) { out.webhooks = problem.charAt(0).toUpperCase() + problem.slice(1); break; }
  }
  if (s.webhooks.length > MAX_WEBHOOKS) out.webhooks = `At most ${MAX_WEBHOOKS} webhooks`;
  return out;
}

/** What was stored: anything unusable is dropped, the rest is cleaned. */
export function readSchedules(raw: unknown): Schedule[] {
  if (!Array.isArray(raw)) return [];
  const out: Schedule[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    if (out.length >= MAX_SCHEDULES) break;
    if (!isObject(r) || typeof r.id !== 'string' || typeof r.name !== 'string' || typeof r.collectionId !== 'string' || typeof r.every !== 'string') continue;
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    const webhooks: ScheduleWebhook[] = Array.isArray(r.webhooks)
      ? r.webhooks.filter(isObject).filter(h => typeof h.url === 'string').slice(0, MAX_WEBHOOKS)
        .map(h => ({ url: h.url as string, format: FORMATS.includes(h.format as WebhookFormat) ? h.format as WebhookFormat : 'generic' }))
      : [];
    out.push({
      id: r.id,
      name: r.name.slice(0, 80),
      collectionId: r.collectionId,
      ...(typeof r.presetId === 'string' ? { presetId: r.presetId } : {}),
      ...(typeof r.environmentId === 'string' ? { environmentId: r.environmentId } : {}),
      every: r.every,
      enabled: r.enabled !== false,
      webhooks,
      alertAfter: Number.isInteger(r.alertAfter) ? r.alertAfter as number : 1,
      onRecovery: r.onRecovery !== false,
      ...(typeof r.repeatEvery === 'string' && r.repeatEvery ? { repeatEvery: r.repeatEvery } : {}),
    });
  }
  return out;
}

export interface ScheduleContext {
  collections: AppCollection[];
  environments: AppEnvironment[];
  globals: Record<string, string>;
  collectionVariables: Record<string, Record<string, string>>;
  databases: DatabaseConnection[];
  schemas: ResponseSchema[];
  schemaMode: SchemaRunMode;
  settings?: AppSettings;
  globalVariableMeta?: Record<string, { secret?: boolean }>;
}

function requestMap(items: CollectionItem[], into = new Map<string, CollectionItem>()): Map<string, CollectionItem> {
  for (const it of items) {
    if (it.item) requestMap(it.item, into);
    else if (it.id) into.set(it.id, it);
  }
  return into;
}

/**
 * The schedules as the server takes them (`PUT /api/schedules`). A schedule whose collection is gone, or that would run
 * nothing, is left out and reported in `skipped` with the reason. Cookies are not sent: a scheduled run does not carry
 * the cookie jar of the person using the app.
 */
export function buildServerSchedules(schedules: Schedule[], ctx: ScheduleContext): { schedules: unknown[]; skipped: Record<string, string> } {
  const out: unknown[] = [];
  const skipped: Record<string, string> = {};
  for (const s of schedules) {
    const collection = ctx.collections.find(c => c._id === s.collectionId);
    if (!collection) { skipped[s.id] = 'The collection no longer exists'; continue; }
    const preset = s.presetId ? presetsOf(collection).find(p => p.id === s.presetId) : undefined;
    if (s.presetId && !preset) { skipped[s.id] = 'The run preset no longer exists'; continue; }
    const resolved = preset ? resolvePreset(preset, collection) : undefined;
    const order = resolved ? resolved.order : getAllRequestIds(collection.item);
    const options = resolved ? resolved.options : DEFAULT_PRESET_OPTIONS;
    const items = applyInheritedAuth(collection.item, collection.auth);
    const byId = requestMap(items);
    const ordered = order.map(id => byId.get(id)).filter((i): i is CollectionItem => !!i);
    if (ordered.length === 0) { skipped[s.id] = 'There is no request to run'; continue; }
    const env = s.environmentId ? ctx.environments.find(e => e._id === s.environmentId) : undefined;
    if (s.environmentId && !env) { skipped[s.id] = 'The environment no longer exists'; continue; }
    const environment: Record<string, string> = {};
    for (const v of env?.values ?? []) if (v.enabled) environment[v.key] = v.value;
    out.push({
      id: s.id,
      name: s.name,
      every: s.every,
      enabled: s.enabled,
      payload: {
        collection: { ...collection, item: ordered },
        allCollectionItems: items,
        environment,
        collectionVariables: ctx.collectionVariables[collection._id] ?? {},
        globals: ctx.globals,
        secretKeys: scriptSecretKeys(ctx, collection._id, env, collection.variable),
        allowedDomains: allowedDomainsFor(ctx.settings, collection._id),
        cookies: {},
        databases: ctx.databases,
        delay: options.delay,
        iterations: options.iterations,
        executeChildRequests: options.executeChildRequests,
        conditionalExecution: options.conditionalExecution,
        ...(options.maxRetries > 0 ? { maxRetries: options.maxRetries, retryDelay: options.retryDelay, retryBackoff: options.retryBackoff, retryOn: options.retryOn } : {}),
        ...(options.budgetMaxMs > 0 || options.budgetP95Ms > 0
          ? { budgets: { ...(options.budgetMaxMs > 0 ? { maxMs: options.budgetMaxMs } : {}), ...(options.budgetP95Ms > 0 ? { p95Ms: options.budgetP95Ms } : {}) } }
          : {}),
        schemaMode: ctx.schemaMode,
        schemas: ctx.schemas,
      },
      alerts: {
        webhooks: s.webhooks,
        alertAfter: s.alertAfter,
        onRecovery: s.onRecovery,
        ...(s.repeatEvery ? { repeatEvery: s.repeatEvery } : {}),
      },
    });
  }
  return { schedules: out, skipped };
}

// ─── What the server reports ─────────────────────────────────────────────────

export interface ScheduleStatus {
  id: string;
  name: string;
  enabled: boolean;
  everyMs: number;
  running: boolean;
  nextRunAt: number | null;
  webhooks: Array<{ format: WebhookFormat; host: string }>;
  alertState: { status: string; consecutive: number; since: number | null; alerting: boolean; undelivered: boolean };
  history: Array<{
    at: number; durationMs: number; manual: boolean; status: 'pass' | 'fail' | 'error';
    requests: number; failedRequests: number; message?: string; alert?: string;
    failures?: Array<{ request: string; method: string; url: string; status?: number; error?: string; failedTests?: string[] }>;
  }>;
}

/** "in 4m", "in 2h 5m", "now": the time left before `at`. */
export function untilLabel(at: number | null, now: number): string {
  if (at === null) return '—';
  const s = Math.round((at - now) / 1000);
  if (s <= 0) return 'now';
  if (s < 60) return `in ${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `in ${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `in ${h}h ${m % 60}m` : `in ${h}h`;
  return `in ${Math.floor(h / 24)}d`;
}

/** "10s", "15m", "2h", "1d": an interval in milliseconds. */
export function everyLabel(ms: number): string {
  if (ms % 86400000 === 0) return `${ms / 86400000}d`;
  if (ms % 3600000 === 0) return `${ms / 3600000}h`;
  if (ms % 60000 === 0) return `${ms / 60000}m`;
  return `${Math.round(ms / 1000)}s`;
}
