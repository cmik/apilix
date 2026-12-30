import axios from 'axios';
import type { AiSuggestAssertionsResult, AiSuggestDeclarativeResult, AiGenerateRequestResult, AiGenerateDataResult, AiImportDocsResult, AiExplainFailureResult, AiScriptAssistResult, AiScriptMode, AiScriptKind } from './utils/ai/aiTypes';
import type { ResponseSchema, SchemaInferenceOptions, SchemaRunMode, SchemaValidationResult, CollectionItem, BaseCollection, RequestResponse, RunnerIteration, RunnerIterationResult, ScriptLog, CookieJar, RequestSettings, AiSettings, DocAiDescription, UntrustedHost, OAuth2Config } from './types';
import type { DatabaseConnection, DataSource } from './types';
import { normalizeBaseUrl } from './utils/aiDefaults';
import { authHeaders, apiFetch } from './utils/serverAuth';
import { isWebOnly, WebVersionError } from './light/mode';
import { getAgent } from './light/agent';
import type { LoadProgress, LoadReport } from './utils/loadTest';

// When loaded via file:// (packaged Electron app), relative /api won't work.
// The preload script exposes the dynamic server port via window.electronAPI.
const electronPort = (window as any).electronAPI?.serverPort;
import type { ScheduleStatus } from './utils/schedules';

export const API_BASE = window.location.protocol === 'file:'
  ? `http://localhost:${electronPort ?? 3001}/api`
  : '/api';

const api = axios.create({ baseURL: API_BASE });

api.interceptors.request.use((config) => {
  // the web version has no server: fail at once instead of asking the host of the page
  if (isWebOnly()) return Promise.reject(new WebVersionError());
  const agent = getAgent();
  if (agent) config.baseURL = `${agent.url}/api`;
  const extra = authHeaders();
  for (const [k, v] of Object.entries(extra)) config.headers.set(k, v);
  return config;
});

export interface ExecutePayload {
  item: CollectionItem;
  environment: Record<string, string>;
  collectionVariables: Record<string, string>;
  globals: Record<string, string>;
  dataRow?: Record<string, string>;
  collVars?: Array<{ key: string; value: string; disabled?: boolean }>;
  cookies?: CookieJar;
  collectionItems?: CollectionItem[];
  /** When set, the server rewrites the request URL to this base after variable resolution. */
  mockBase?: string;
  /** Optional request-level network behavior overrides. */
  requestSettings?: RequestSettings;
  mongoConnections?: Record<string, { uri: string; database?: string }>;
  databases?: DatabaseConnection[];
  /** A data set read from a database connection, instead of a data file (never both). */
  dataSource?: DataSource;
  /** Named response schemas, so scripts can call matchSchema('name'). */
  schemas?: ResponseSchema[];
  /** Check the responses of child requests (apx.executeRequest) against their linked schema: off | warn | strict. */
  schemaMode?: SchemaRunMode;
  /** Names of the variables the scripts must not be able to read (see utils/scriptSecrets). */
  secretKeys?: string[];
  /** The only domains this run may call; absent means no check (see utils/domains). */
  allowedDomains?: string[];
}

export interface ChildRequestLog {
  name: string;
  method: string;
  result: RequestResponse & {
    resolvedUrl?: string;
    requestHeaders?: Record<string, string>;
    requestBody?: string;
    scriptLogs?: ScriptLog[];
    /** What this child request launched in turn (a request can launch itself, down to the depth set in Settings). */
    preChildRequests?: ChildRequestLog[];
    testChildRequests?: ChildRequestLog[];
  };
}

export interface ExecuteResult extends Omit<RequestResponse, never> {
  updatedEnvironment?: Record<string, string>;
  updatedCollectionVariables?: Record<string, string>;
  updatedGlobals?: Record<string, string>;
  updatedCookies?: CookieJar;
  scriptLogs?: ScriptLog[];
  resolvedUrl?: string;
  requestHeaders?: Record<string, string>;
  requestBody?: string;
  preChildRequests?: ChildRequestLog[];
  testChildRequests?: ChildRequestLog[];
}

export async function executeRequest(payload: ExecutePayload): Promise<ExecuteResult> {
  // light mode (no server): the browser sends the request itself
  if (isWebOnly()) return (await import('./light/webEngine')).executeInBrowser(payload);
  try {
    const response = await api.post<ExecuteResult>('/execute', payload);
    return response.data;
  } finally {
    requestsSent();
  }
}

// ─── OAuth tokens renewed by the server while it sent requests ────────────────

const sentListeners = new Set<() => void>();
/** Told each time a request, a run or a flow is over, whatever its result. */
export function onRequestsSent(listener: () => void): () => void {
  sentListeners.add(listener);
  return () => { sentListeners.delete(listener); };
}
function requestsSent() { sentListeners.forEach(listener => listener()); }

/** For each of these OAuth settings, the tokens that replace those it holds, or null. */
export async function fetchRenewedTokens(configs: OAuth2Config[]): Promise<Array<{ accessToken: string; refreshToken: string; expiresAt: number; tokensAt: number } | null>> {
  const response = await api.post<{ tokens: Array<{ accessToken: string; refreshToken: string; expiresAt: number; tokensAt: number } | null> }>('/oauth/renewed', { configs });
  return response.data.tokens;
}

export interface RunPayload {
  /** The only domains this run may call; absent means no check (see utils/domains). */
  allowedDomains?: string[];
  /** Names of the variables the scripts must not be able to read (see utils/scriptSecrets). */
  secretKeys?: string[];
  collection: BaseCollection;
  environment: Record<string, string>;
  collectionVariables: Record<string, string>;
  globals: Record<string, string>;
  cookies?: CookieJar;
  delay?: number;
  iterations?: number;
  executeChildRequests?: boolean;
  conditionalExecution?: boolean;
  allCollectionItems?: CollectionItem[];
  /** When set, the server rewrites every request URL to this base (after variable resolution). */
  mockBase?: string;
  maxRetries?: number;
  retryDelay?: number;
  retryBackoff?: 'fixed' | 'exponential';
  retryOn?: 'failures' | 'errors' | 'both';
  mongoConnections?: Record<string, { uri: string; database?: string }>;
  databases?: DatabaseConnection[];
  /** Response-schema checks: off | warn (default) | strict. */
  schemaMode?: SchemaRunMode;
  schemas?: ResponseSchema[];
  /** Re-run: run only these (iteration, request) pairs. Needs `iterationNumbers` when the rows are a subset. */
  /** Performance budgets in ms: a request above maxMs fails a synthetic test; the p95 of the run is judged by the client. */
  budgets?: { maxMs?: number; p95Ms?: number };
  only?: Array<{ iteration: number; requestId: string }>;
  /** Re-run: original iteration number of each data row. */
  iterationNumbers?: number[];
}

export interface TestDatabaseConnectionResponse {
  ok: boolean;
  latencyMs?: number;
  error?: string;
}

export async function testDatabaseConnection(
  config: Partial<DatabaseConnection>,
  runtimeVars?: Record<string, string>,
): Promise<TestDatabaseConnectionResponse> {
  const response = await api.post<TestDatabaseConnectionResponse>('/databases/test', {
    ...config,
    variables: runtimeVars || {},
  });
  return response.data;
}

export async function openDatabasePool(config: DatabaseConnection, runtimeVars?: Record<string, string>): Promise<{ ok: boolean; poolId?: string; error?: string }> {
  const response = await api.post<{ ok: boolean; poolId?: string; error?: string }>('/databases/pool/open', { ...config, variables: runtimeVars || {} });
  return response.data;
}

/** One read-only query on its own connection (agent): rows are capped by the server. */
export async function readOnlyDatabaseQuery(
  config: DatabaseConnection,
  runtimeVars: Record<string, string>,
  sql: string,
  limits: { maxRows?: number; timeoutMs?: number } = {},
): Promise<{ columns: string[]; rows: Record<string, unknown>[]; truncated: boolean }> {
  const response = await api.post<{ ok: boolean; columns: string[]; rows: Record<string, unknown>[]; truncated: boolean }>('/databases/query-readonly', { ...config, variables: runtimeVars, sql, ...limits });
  return response.data;
}

export async function closeDatabasePool(poolId: string): Promise<{ ok: boolean; error?: string }> {
  const response = await api.post<{ ok: boolean; error?: string }>('/databases/pool/close', { poolId });
  return response.data;
}

export interface DbQueryResult {
  rows: Record<string, unknown>[];
  columns: string[];
  rowCount: number;
}

export interface DbMongoResult {
  result: unknown;
}

export interface DbGenericResult {
  result: unknown;
}

export async function executeDbQuery(
  connectionId: string,
  sql: string,
  params?: unknown[],
): Promise<DbQueryResult> {
  const response = await api.post<DbQueryResult & { success: boolean }>('/databases/query', {
    connectionId,
    sql,
    params,
  });
  return response.data;
}

export async function executeMongoQuery(
  connectionId: string,
  operation: string,
  document: Record<string, unknown>,
  collection?: string,
  options?: Record<string, unknown>,
): Promise<DbMongoResult> {
  const response = await api.post<DbMongoResult & { success: boolean }>('/databases/query', {
    connectionId,
    operation,
    document,
    collection,
    options,
  });
  return response.data;
}

export async function executeRedisCommand(
  connectionId: string,
  command: string,
  args?: unknown[],
): Promise<DbGenericResult> {
  const response = await api.post<DbGenericResult & { success: boolean }>('/databases/query', {
    connectionId,
    command,
    args,
  });
  return response.data;
}

export async function executeDynamoOperation(
  connectionId: string,
  operation: string,
  input: Record<string, unknown>,
): Promise<DbGenericResult> {
  const response = await api.post<DbGenericResult & { success: boolean }>('/databases/query', {
    connectionId,
    operation,
    input,
  });
  return response.data;
}

export async function runCollection(
  payload: RunPayload,
  csvFile?: File
): Promise<{ results: RunnerIteration[] }> {
  const formData = new FormData();
  formData.append('data', JSON.stringify(payload));
  if (csvFile) {
    formData.append('csvFile', csvFile);
  }
  const response = await api.post<{ results: RunnerIteration[] }>('/run', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  });
  return response.data;
}

export interface RunStreamCallbacks {
  onRunId?: (runId: string) => void;
  onIterationStart?: (data: { iteration: number; dataRow: Record<string, string> }) => void;
  onResult?: (data: RunnerIterationResult & { iteration: number }) => void;
  onIterationEnd?: (data: { iteration: number }) => void;
  onNextRequest?: (data: { from: string; to: string; via: 'name' | 'id'; targetId?: string }) => void;
  onConditionalFlow?: (data: { from: string; via: 'name' | 'id'; reason: 'stopped-by-script' | 'target-not-found'; attemptedTarget?: string }) => void;
  /** The data source was read: how many rows, and whether it has more than its limit. */
  onDataset?: (data: { rows: number; truncated: boolean; limitChosen?: boolean }) => void;
  onError?: (error: string) => void;
  onStopped?: () => void;
  onDone?: () => void;
}

export async function runCollectionStream(
  payload: RunPayload,
  csvFile: File | undefined,
  callbacks: RunStreamCallbacks,
): Promise<void> {
  // light mode (no server): the collection runner runs in the browser
  if (isWebOnly()) {
    const { runCollectionInBrowser } = await import('./light/webRunner');
    return runCollectionInBrowser(payload, csvFile, { ...callbacks, onRunId: id => { webRuns.add(id); callbacks.onRunId?.(id); } });
  }
  try {
    await runCollectionOnServer(payload, csvFile, callbacks);
  } finally {
    requestsSent();
  }
}

async function runCollectionOnServer(payload: RunPayload, csvFile: File | undefined, callbacks: RunStreamCallbacks): Promise<void> {
  const formData = new FormData();
  formData.append('data', JSON.stringify(payload));
  if (csvFile) {
    formData.append('csvFile', csvFile);
  }

  const response = await apiFetch(`${API_BASE}/run`, {
    method: 'POST',
    body: formData,
  });

  if (!response.ok) {
    const text = await response.text();
    let msg = `HTTP ${response.status}`;
    try { msg = JSON.parse(text).error || msg; } catch { /* ignore */ }
    throw new Error(msg);
  }

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    // Parse SSE events from the buffer
    const parts = buffer.split('\n\n');
    buffer = parts.pop()!; // keep incomplete chunk

    for (const part of parts) {
      let eventType = 'message';
      let data = '';
      for (const line of part.split('\n')) {
        if (line.startsWith('event: ')) eventType = line.slice(7);
        else if (line.startsWith('data: ')) data = line.slice(6);
      }
      if (!data) continue;
      const parsed = JSON.parse(data);
      switch (eventType) {
        case 'run-id': callbacks.onRunId?.(parsed.runId); break;
        case 'dataset': callbacks.onDataset?.(parsed); break;
        case 'iteration-start': callbacks.onIterationStart?.(parsed); break;
        case 'result': callbacks.onResult?.(parsed); break;
        case 'iteration-end': callbacks.onIterationEnd?.(parsed); break;
        case 'error': callbacks.onError?.(parsed.error); break;
        case 'next-request': callbacks.onNextRequest?.(parsed); break;
        case 'conditional-flow': callbacks.onConditionalFlow?.(parsed); break;
        case 'stopped': callbacks.onStopped?.(); break;
        case 'done': callbacks.onDone?.(); break;
      }
    }
  }
}

/**
 * Run a flow on the server and hand over its events (run-id, step-start, step-end, flow-end, error) as they come.
 * Pause, resume and stop: `pauseRun`, `resumeRun`, `stopRun` with the id of the `run-id` event.
 */
export async function runFlowStream(payload: Record<string, unknown>, onEvent: (event: string, data: unknown) => void, signal?: AbortSignal): Promise<void> {
  if (isWebOnly()) return (await import('./light/webRunner')).runFlowInBrowser(payload, (event, data) => { if (event === 'run-id') webRuns.add((data as { runId: string }).runId); onEvent(event, data); }, signal);
  try {
    await readFlowStream(payload, onEvent, signal);
  } finally {
    requestsSent();
  }
}

async function readFlowStream(payload: Record<string, unknown>, onEvent: (event: string, data: unknown) => void, signal?: AbortSignal): Promise<void> {
  const response = await apiFetch(`${API_BASE}/flow/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try { message = (await response.json()).error || message; } catch { /* not JSON */ }
    throw new Error(message);
  }
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split('\n\n');
    buffer = parts.pop()!;
    for (const part of parts) {
      let event = 'message';
      let data = '';
      for (const line of part.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice(7);
        else if (line.startsWith('data: ')) data = line.slice(6);
      }
      if (data) onEvent(event, JSON.parse(data));
    }
  }
}

/** A load test the server did not start: a confirmation is needed (409 limits / hosts), another one runs (409 busy) or the input is wrong (400). */
export class LoadRefusal extends Error {
  status: number;
  code?: 'limits' | 'hosts' | 'busy';
  details?: unknown;
  constructor(message: string, status: number, code?: 'limits' | 'hosts' | 'busy', details?: unknown) {
    super(message);
    this.name = 'LoadRefusal';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface LoadStreamCallbacks {
  onLoadId?: (info: { loadId: string; hosts: Array<{ host: string; kind: string }>; profile: { type: string; maxUsers: number; plannedDurationMs: number } }) => void;
  onProgress?: (snapshot: LoadProgress) => void;
  onReport?: (report: LoadReport) => void;
  onError?: (message: string) => void;
}

export async function runLoadStream(
  payload: Record<string, unknown>,
  csvFile: File | undefined,
  callbacks: LoadStreamCallbacks,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await readLoadStream(payload, csvFile, callbacks, signal);
  } finally {
    requestsSent();
  }
}

async function readLoadStream(
  payload: Record<string, unknown>,
  csvFile: File | undefined,
  callbacks: LoadStreamCallbacks,
  signal?: AbortSignal,
): Promise<void> {
  const formData = new FormData();
  formData.append('data', JSON.stringify(payload));
  if (csvFile) formData.append('csvFile', csvFile);
  const response = await apiFetch(`${API_BASE}/load`, { method: 'POST', body: formData, signal });
  if (!response.ok) {
    const text = await response.text();
    let body: { error?: string; code?: 'limits' | 'hosts' | 'busy'; details?: unknown } = {};
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    throw new LoadRefusal(body.error || `HTTP ${response.status}`, response.status, body.code, body.details);
  }
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split('\n\n');
    buffer = parts.pop()!;
    for (const part of parts) {
      let eventType = 'message';
      let data = '';
      for (const line of part.split('\n')) {
        if (line.startsWith('event: ')) eventType = line.slice(7);
        else if (line.startsWith('data: ')) data = line.slice(6);
      }
      if (!data) continue;
      const parsed = JSON.parse(data);
      switch (eventType) {
        case 'load-id': callbacks.onLoadId?.(parsed); break;
        case 'progress': callbacks.onProgress?.(parsed); break;
        case 'report': callbacks.onReport?.(parsed.report); break;
        case 'error': callbacks.onError?.(parsed.error); break;
      }
    }
  }
}

export async function stopLoad(loadId: string): Promise<void> {
  await api.post(`/load/${loadId}/stop`);
}

export interface GrpcDescription {
  services: Array<{ name: string; methods: Array<{ name: string; requestType: string; responseType: string; clientStreaming: boolean; serverStreaming: boolean }> }>;
  examples: Record<string, unknown>;
}

/** The services, methods and starter messages of a .proto (the server parses it; nothing is read from disk). */
export async function describeGrpc(proto: { source: string; imports?: Record<string, string>; descriptor?: string }): Promise<{ ok: true; description: GrpcDescription } | { ok: false; error: string }> {
  try {
    const { data } = await api.post('/grpc/describe', { proto });
    return { ok: true, description: data as GrpcDescription };
  } catch (e) {
    const msg = (e as { response?: { data?: { error?: string } }; message?: string });
    return { ok: false, error: msg.response?.data?.error ?? msg.message ?? 'Could not read the .proto' };
  }
}

export interface GrpcReflectionInput {
  target: string;
  tls?: { mode?: 'none' | 'tls' | 'mtls'; caCert?: string; clientCert?: string; clientKey?: string; passphrase?: string; servername?: string };
  metadata?: Array<{ key: string; value: string; disabled?: boolean }>;
  timeoutMs?: number;
}

/** Ask a gRPC server for its schema (server reflection): a base64 descriptor to store in the request, and what the editor lists. */
export async function reflectGrpc(input: GrpcReflectionInput): Promise<{ ok: true; descriptor: string; services: string[]; description: GrpcDescription } | { ok: false; error: string; untrustedHosts?: UntrustedHost[] }> {
  try {
    const { data } = await api.post('/grpc/reflect', input);
    return { ok: true, descriptor: data.descriptor, services: data.services, description: data.description };
  } catch (e) {
    const msg = (e as { response?: { data?: { error?: string; untrustedHosts?: UntrustedHost[] } }; message?: string });
    return { ok: false, error: msg.response?.data?.error ?? msg.message ?? 'Reflection failed', untrustedHosts: msg.response?.data?.untrustedHosts };
  }
}

/** The runs this page does by itself: a local agent that is connected, or removed, meanwhile does not know them. */
const webRuns = new Set<string>();

export async function pauseRun(runId: string): Promise<void> {
  if (webRuns.has(runId)) return (await import('./light/webRunner')).pauseWebRun(runId);
  await api.post(`/run/${runId}/pause`);
}

export async function resumeRun(runId: string): Promise<void> {
  if (webRuns.has(runId)) return (await import('./light/webRunner')).resumeWebRun(runId);
  await api.post(`/run/${runId}/resume`);
}

/** One block of a flow, then pause again. */
export async function stepRun(runId: string): Promise<void> {
  if (webRuns.has(runId)) return (await import('./light/webRunner')).stepWebRun(runId);
  await api.post(`/run/${runId}/step`);
}

/** The blocks a flow that is running pauses before, per flow id. */
export async function setRunBreakpoints(runId: string, breakpoints: Record<string, string[]>): Promise<void> {
  if (webRuns.has(runId)) return (await import('./light/webRunner')).setWebBreakpoints(runId, breakpoints);
  await api.post(`/run/${runId}/breakpoints`, { breakpoints });
}

export async function stopRun(runId: string): Promise<void> {
  if (webRuns.has(runId)) return (await import('./light/webRunner')).stopWebRun(runId);
  await api.post(`/run/${runId}/stop`);
}

export async function checkHealth(): Promise<boolean> {
  try {
    await api.get('/health');
    return true;
  } catch {
    return false;
  }
}

// ─── Mock Server API ──────────────────────────────────────────────────────────

import type { MockRoute } from './types';

export interface MockStatus {
  running: boolean;
  port: number;
}

export async function getMockStatus(): Promise<MockStatus> {
  const res = await api.get<MockStatus>('/mock/status');
  return res.data;
}

export async function startMockServer(port: number, routes: MockRoute[], network = false): Promise<void> {
  await api.post('/mock/start', { port, routes, network });
}

export async function stopMockServer(): Promise<void> {
  await api.post('/mock/stop');
}

export async function syncMockRoutes(routes: MockRoute[]): Promise<void> {
  await api.put('/mock/routes', { routes });
}

export interface MockLogResponse {
  entries: import('./types').MockLogEntry[];
}

export async function getMockLog(): Promise<MockLogResponse> {
  const res = await api.get<MockLogResponse>('/mock-log');
  return res.data;
}

export async function clearMockLog(): Promise<void> {
  await api.delete('/mock-log');
}

export interface MockDbResponse {
  data: Record<string, unknown>;
  keys: string[];
}

export async function getMockDb(): Promise<MockDbResponse> {
  const res = await api.get<MockDbResponse>('/mock-db');
  return res.data;
}

export async function clearMockDb(): Promise<void> {
  await api.delete('/mock-db');
}

// ─── MongoDB Database API ─────────────────────────────────────────────────────

import type { MongoCollection, MongoQueryResult } from './types';

export async function testMongoDBConnection(uri: string): Promise<{ success: boolean; error?: string }> {
  try {
    const res = await api.post<{ success: boolean }>('/database/test-connection', { uri });
    return res.data;
  } catch (err: any) {
    return { success: false, error: err.response?.data?.error || err.message };
  }
}

export async function fetchMongoDBCollections(uri: string, database: string): Promise<{ collections: MongoCollection[]; error?: string }> {
  try {
    const res = await api.post<{ collections: MongoCollection[] }>('/database/collections', { uri, database });
    return res.data;
  } catch (err: any) {
    return { collections: [], error: err.response?.data?.error || err.message };
  }
}

export async function executeMongoDBQuery(
  uri: string,
  database: string,
  collection: string,
  query: string,
  limit?: number,
): Promise<MongoQueryResult> {
  try {
    const res = await api.post<MongoQueryResult>('/database/query', {
      uri,
      database,
      collection,
      query,
      limit: limit || 100,
    });
    return res.data;
  } catch (err: any) {
    return {
      success: false,
      error: err.response?.data?.error || err.message,
      executionTime: 0,
    };
  }
}

const GRAPHQL_INTROSPECTION_QUERY = `{__schema{queryType{name}mutationType{name}subscriptionType{name}types{kind name fields(includeDeprecated:true){name type{kind name ofType{kind name ofType{kind name ofType{kind name}}}}args{name type{kind name ofType{kind name ofType{kind name}}}}}}}}`;

export async function graphqlIntrospect(
  url: string,
  headers: Array<{ key: string; value: string }>,
): Promise<ExecuteResult> {
  const item: CollectionItem = {
    name: '__introspection__',
    request: {
      method: 'POST',
      url: { raw: url },
      header: [
        { key: 'Content-Type', value: 'application/json' },
        ...headers,
      ],
      body: {
        mode: 'graphql',
        graphql: { query: GRAPHQL_INTROSPECTION_QUERY },
      },
    },
  };
  return executeRequest({
    item,
    environment: {},
    collectionVariables: {},
    globals: {},
    collVars: [],
    cookies: {},
  });
}

export async function fetchWsdl(url: string): Promise<string> {
  const response = await api.get<string>('/wsdl', {
    params: { url },
    responseType: 'text',
  });
  return response.data;
}

/** Extract a human-readable message from an axios error, preferring the server's error body. */
function extractApiError(err: unknown): Error {
  if (
    err !== null &&
    typeof err === 'object' &&
    'isAxiosError' in err &&
    (err as { isAxiosError: boolean }).isAxiosError
  ) {
    const axErr = err as { response?: { data?: { error?: string }; status?: number } };
    const msg = axErr.response?.data?.error;
    if (msg) return new Error(msg);
  }
  return err instanceof Error ? err : new Error('Request failed');
}

export interface MongoAuthOverride {
  mode?: string;
  username?: string;
  password?: string;
  authSource?: string;
}

export interface DataSourcePreview {
  columns: string[];
  rows: Record<string, string>[];
  /** Rows the source gives (the preview shows the first 50). */
  total: number;
  /** The source has more rows than its limit. */
  truncated: boolean;
}

/** The first rows a data source gives, read-only, to check it before a run. `variables` resolve `{{..}}` in the source and the connection. */
export async function previewDataSource(source: DataSource, connection: DatabaseConnection, variables: Record<string, string>, full = false): Promise<DataSourcePreview> {
  try {
    const res = await api.post<DataSourcePreview & { ok: boolean }>('/dataset/preview', { source, databases: [connection], variables, ...(full ? { full: true } : {}) });
    return res.data;
  } catch (err) {
    throw extractApiError(err);
  }
}

/** Tables of a SQL connection, or the columns of one table (`table`), for the data source picker. */
export async function listSqlObjects(connection: DatabaseConnection, variables: Record<string, string>, table?: { table: string; schema?: string }): Promise<{ tables?: { schema?: string; name: string }[]; columns?: string[]; truncated?: boolean }> {
  try {
    const res = await api.post('/dataset/sql-objects', { connection, variables, ...(table ?? {}) });
    return res.data;
  } catch (err) {
    throw extractApiError(err);
  }
}

export async function listMongoDatabases(uri?: string, connectionId?: string, auth?: MongoAuthOverride, databases?: DatabaseConnection[]): Promise<string[]> {
  try {
    const res = await api.post<{ databases: string[] }>('/mongo/introspect/databases', { uri, connectionId, auth, databases });
    return res.data.databases;
  } catch (err) {
    throw extractApiError(err);
  }
}

export async function listMongoCollections(uri: string | undefined, database: string, connectionId?: string, auth?: MongoAuthOverride, databases?: DatabaseConnection[]): Promise<string[]> {
  try {
    const res = await api.post<{ collections: string[] }>('/mongo/introspect/collections', { uri, database, connectionId, auth, databases });
    return res.data.collections;
  } catch (err) {
    throw extractApiError(err);
  }
}

// ─── AI (loopback-only server routes; the key only ever travels client → local server) ───

/** Error from /api/ai/*. `code` is one of the server's AiError codes (AUTH, RATE_LIMIT, DISABLED, TOO_LARGE…). */
export class AiApiError extends Error {
  code: string;
  status?: number;
  constructor(message: string, code: string, status?: number) {
    super(message);
    this.name = 'AiApiError';
    this.code = code;
    this.status = status;
  }
}

export function toAiApiError(err: unknown): AiApiError {
  if (err instanceof AiApiError) return err;
  if (typeof err === 'object' && err !== null && 'isAxiosError' in err) {
    const e = err as { response?: { status?: number; data?: { error?: string; code?: string } }; message?: string };
    if (e.response) {
      if (e.response.status === 413) {
        return new AiApiError('The response is too large to send to the model. Shorten it (or turn off \u201cSend response bodies\u201d in Settings \u2192 AI) and try again.', 'TOO_LARGE', 413);
      }
      return new AiApiError(e.response.data?.error ?? e.message ?? 'AI request failed', e.response.data?.code ?? 'NETWORK', e.response.status);
    }
    return new AiApiError('Could not reach the local Apilix server', 'NETWORK');
  }
  return new AiApiError(err instanceof Error ? err.message : 'AI request failed', 'INTERNAL');
}

export interface AiPreviewPayload {
  item?: CollectionItem;
  response?: Pick<RequestResponse, 'status' | 'statusText' | 'headers' | 'body'>;
  variables?: Array<{ name: string; scope?: string; secret?: boolean }>;
  /** Plaintext values of secret variables; the server scrubs them from every section. */
  secretValues?: string[];
  settings?: Partial<Pick<AiSettings, 'maxContextTokens' | 'redactSecrets' | 'sendResponseBodies'>>;
  /** "Explain with AI": also preview the failure messages, test script and variable names. */
  explain?: { failures: Array<{ name: string; error?: string | null }>; testScript?: string; variableNames?: string[]; localDiagnosis?: string[] };
  /** Scripting assistant: preview exactly what the request would send (the request/response context is then ignored). */
  scriptAssist?: AiScriptAssistPayload;
  /** "Summarize this run": preview exactly the aggregated groups that would be sent. */
  runSummary?: AiRunSummaryPayload;
  /** "Generate dataset": preview the field names, types and constraints that would be sent. */
  dataGen?: Omit<AiGenerateDataPayload, 'secretValues' | 'language'>;
  /** "Smart import": preview the (secret-free) documentation section that would be sent. */
  importDocs?: { text: string; knownEndpoints?: Array<{ method: string; url: string }> };
}

export interface AiPreviewResult {
  sections: Array<{ label: string; text: string; truncated: boolean }>;
  /** Rough estimate (chars / 4). */
  estimatedTokens: number;
  redactions: number;
}

/** Push settings (and optionally the key) to the server. `apiKey`: undefined = keep, null = clear. */
export async function aiPutConfig(settings: AiSettings, apiKey?: string | null): Promise<{ ok: boolean; hasKey: boolean }> {
  try {
    const { consentGiven: _consentGiven, consentDestination: _consentDestination, ...rest } = settings;
    const baseUrl = normalizeBaseUrl(rest.baseUrl);
    const serverSettings = { ...rest, ...(baseUrl ? { baseUrl } : {}) };
    const res = await api.put<{ ok: boolean; hasKey: boolean }>('/ai/config', {
      settings: serverSettings,
      ...(apiKey !== undefined ? { apiKey } : {}),
    });
    return res.data;
  } catch (err) {
    throw toAiApiError(err);
  }
}

export async function aiClearConfig(): Promise<void> {
  try {
    await api.delete('/ai/config');
  } catch (err) {
    throw toAiApiError(err);
  }
}

export async function aiTest(): Promise<{ ok: boolean; model: string; latencyMs: number }> {
  try {
    const res = await api.post<{ ok: boolean; model: string; latencyMs: number }>('/ai/test', {}, { timeout: 70000 });
    return res.data;
  } catch (err) {
    throw toAiApiError(err);
  }
}

export async function aiPreview(payload: AiPreviewPayload): Promise<AiPreviewResult> {
  try {
    const res = await api.post<AiPreviewResult>('/ai/preview', payload);
    return res.data;
  } catch (err) {
    throw toAiApiError(err);
  }
}

export interface AiDescribeDocsResult {
  descriptions: Record<string, DocAiDescription>;
  warnings: string[];
  /** Number of undocumented entries that were submitted. */
  requested: number;
}

/**
 * Ask the model to describe what a collection leaves undocumented. The collection must already be
 * masked (see `maskCollectionForAi`); the server redacts it again before anything leaves the machine.
 */
export async function aiDescribeDocs(payload: {
  collection: unknown;
  folder?: string;
  language?: string;
  secretValues?: string[];
}, signal?: AbortSignal): Promise<AiDescribeDocsResult> {
  try {
    const res = await api.post<AiDescribeDocsResult>('/ai/describe-docs', payload, { timeout: 300000, signal });
    return res.data;
  } catch (err) {
    throw toAiApiError(err);
  }
}

export interface AiSuggestAssertionsPayload {
  request?: CollectionItem['request'];
  name?: string;
  response: Pick<RequestResponse, 'status' | 'statusText' | 'headers' | 'body'> & { responseTime?: number };
  existingTests?: string;
  /** Plaintext values of secret variables from every environment; the server scrubs them. */
  secretValues?: string[];
  language?: string;
}

/** Ask the model for assertions; the server returns only those that pass on `response`. */
export async function aiSuggestAssertions(payload: AiSuggestAssertionsPayload, signal?: AbortSignal): Promise<AiSuggestAssertionsResult> {
  try {
    const res = await api.post<AiSuggestAssertionsResult>('/ai/suggest-assertions', payload, { timeout: 120000, signal });
    return res.data;
  } catch (err) {
    throw toAiApiError(err);
  }
}

/**
 * Same question, answered as assertions the Assertions tab understands (no script). Only the ones that pass on
 * `response` come back. `existingAssertions` are the descriptions of the checks the request already has.
 */
export async function aiSuggestAssertionsDeclarative(payload: AiSuggestAssertionsPayload & { existingAssertions?: string[] }, signal?: AbortSignal): Promise<AiSuggestDeclarativeResult> {
  try {
    const res = await api.post<AiSuggestDeclarativeResult>('/ai/suggest-assertions', { ...payload, format: 'declarative' }, { timeout: 120000, signal });
    return res.data;
  } catch (err) {
    throw toAiApiError(err);
  }
}

export interface AiExplainFailurePayload {
  request?: CollectionItem['request'];
  name?: string;
  response: Pick<RequestResponse, 'status' | 'statusText' | 'headers' | 'body'> & { responseTime?: number };
  /** The failed assertions: name and error message. */
  failures: Array<{ name: string; error: string | null }>;
  testScript?: string;
  /** Variable NAMES only. */
  variableNames?: string[];
  /** Rule ids from diagnoseLocal (ids only: the server maps them to its own fixed wording). */
  localDiagnosis?: string[];
  /** Plaintext values of secret variables from every environment; the server scrubs them. */
  secretValues?: string[];
  language?: string;
}

/** Ask the model why assertions failed. The answer is text for display only. */
export async function aiExplainFailure(payload: AiExplainFailurePayload, signal?: AbortSignal): Promise<AiExplainFailureResult> {
  try {
    const res = await api.post<AiExplainFailureResult>('/ai/explain-failure', payload, { timeout: 120000, signal });
    return res.data;
  } catch (err) {
    throw toAiApiError(err);
  }
}

export interface AiRunSummaryPayload {
  totals: { requests: number; failedRequests: number; groups: number };
  groups: Array<{
    key: string; count: number; method: string; url: string; status: number; message: string;
    examples: Array<{ name: string; method: string; url: string; status: number; failures: Array<{ name: string; error: string }> }>;
  }>;
  /** Plaintext values of secret variables from every environment; the server scrubs them. */
  secretValues?: string[];
  language?: string;
}

export interface AiRunSummaryResult {
  summary: string;
  /** Notes keyed `g1`, `g2`... in the order the groups were sent. */
  groups: Array<{ id: string; cause: string; nextStep?: string }>;
  sentGroups: number;
  omittedGroups: number;
  shapeOnly: boolean;
}

/** Ask the model to summarise the failure groups of a run. Aggregated metadata only; the answer is text. */
export async function aiSummarizeRun(payload: AiRunSummaryPayload, signal?: AbortSignal): Promise<AiRunSummaryResult> {
  try {
    const res = await api.post<AiRunSummaryResult>('/ai/summarize-run', payload, { timeout: 120000, signal });
    return res.data;
  } catch (err) {
    throw toAiApiError(err);
  }
}

export interface AiScriptAssistPayload {
  mode: AiScriptMode;
  kind?: AiScriptKind;
  /** The script being worked on (current editor content). */
  script?: string;
  /** `generate`: what the script should do. */
  instruction?: string;
  /** `fix`: the console / test error. */
  error?: string;
  /** Variable NAMES only. */
  variableNames?: string[];
  /** Plaintext values of secret variables from every environment; the server scrubs them. */
  secretValues?: string[];
  language?: string;
}

/** Ask the scripting assistant. The proposal is text: it is never run or applied by this call. */
export async function aiScriptAssist(payload: AiScriptAssistPayload, signal?: AbortSignal): Promise<AiScriptAssistResult> {
  try {
    const res = await api.post<AiScriptAssistResult>('/ai/script-assist', payload, { timeout: 180000, signal });
    return res.data;
  } catch (err) {
    throw toAiApiError(err);
  }
}

export interface AiGenerateRequestPayload {
  instruction: string;
  /** Present = modify this request instead of creating one. */
  current?: CollectionItem;
  /** Up to 5 neighbouring requests, used as style examples. */
  neighbors?: CollectionItem[];
  /** Variable NAMES only. */
  variables?: Array<{ name: string; scope?: string; secret?: boolean }>;
  secretValues?: string[];
  language?: string;
}

export async function aiGenerateRequest(payload: AiGenerateRequestPayload, signal?: AbortSignal): Promise<AiGenerateRequestResult> {
  try {
    const res = await api.post<AiGenerateRequestResult>('/ai/generate-request', payload, { timeout: 180000, signal });
    return res.data;
  } catch (err) {
    throw toAiApiError(err);
  }
}

export interface AiGenerateDataPayload {
  /** Variable NAMES with a type and constraints. Never values. */
  fields: Array<{ name: string; type?: string; required?: boolean; minLength?: number; maxLength?: number; min?: number; max?: number; enum?: string[] }>;
  categories: string[];
  count?: number;
  okStatus?: number;
  invalidStatus?: number;
  /** Optional sentence typed by the user for this call (not sent in shape-only mode). */
  constraints?: string;
  secretValues?: string[];
  language?: string;
}

/** Ask the model for test data rows. Structured rows only; nothing is applied or run by this call. */
export async function aiGenerateData(payload: AiGenerateDataPayload, signal?: AbortSignal): Promise<AiGenerateDataResult> {
  try {
    const res = await api.post<AiGenerateDataResult>('/ai/generate-data', payload, { timeout: 180000, signal });
    return res.data;
  } catch (err) {
    throw toAiApiError(err);
  }
}

export interface AiImportDocsPayload {
  /** One section of documentation, already stripped of secrets (they are {{variables}}). */
  text: string;
  /** Endpoints already found: the server returns only new ones. */
  knownEndpoints?: Array<{ method: string; url: string }>;
  secretValues?: string[];
  language?: string;
}

/** Ask the model to extract endpoints from one section of documentation. Nothing is applied by this call. */
export async function aiImportDocs(payload: AiImportDocsPayload, signal?: AbortSignal): Promise<AiImportDocsResult> {
  try {
    const res = await api.post<AiImportDocsResult>('/ai/import-docs', payload, { timeout: 180000, signal });
    return res.data;
  } catch (err) {
    throw toAiApiError(err);
  }
}

// ─── Response schemas ────────────────────────────────────────────────────────

/** Infer a JSON Schema from response bodies (strings) or already parsed samples. */
export async function inferSchema(
  input: { bodies?: string[]; samples?: unknown[] },
  options?: SchemaInferenceOptions,
): Promise<Record<string, unknown>> {
  const response = await api.post<{ schema: Record<string, unknown> }>('/schemas/infer', { ...input, options });
  return response.data.schema;
}

/** Validate a body (string) or parsed data against a schema; `schemas` is the registry for $ref by name. */
export async function validateSchema(
  input: { schema: Record<string, unknown>; body?: string; data?: unknown; schemas?: Array<{ name: string; schema: Record<string, unknown> }>; allErrors?: boolean },
): Promise<SchemaValidationResult> {
  const response = await api.post<SchemaValidationResult>('/schemas/validate', input);
  return response.data;
}

export interface ConformanceResultInput {
  requestId?: string;
  name: string;
  method: string;
  url: string;
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

export interface ConformanceError { path: string; message: string }
export interface ConformanceEntry {
  requestId?: string;
  name: string;
  method: string;
  url: string;
  status: number;
  path?: string;
  valid?: boolean;
  errors?: ConformanceError[];
  moreErrors?: boolean;
  skipped?: string;
}
export interface ConformanceResponse {
  entries: ConformanceEntry[];
  violations: ConformanceEntry[];
  summary: {
    results: number;
    checked: number;
    conforming: number;
    violating: number;
    skipped: number;
    skippedReasons: Record<string, number>;
    unresolvedReferences: number;
  };
}

/** Check the response bodies of a run against the schemas of a (parsed) OpenAPI / Swagger document; done by the server. */
export async function checkConformance(spec: Record<string, unknown>, results: ConformanceResultInput[]): Promise<ConformanceResponse> {
  const response = await api.post<ConformanceResponse>('/conformance', { spec, results });
  return response.data;
}

// ─── Schedules (run by the local server while the app is open) ────────────────

export async function putSchedules(schedules: unknown[]): Promise<ScheduleStatus[]> {
  const response = await api.put<{ schedules: ScheduleStatus[] }>('/schedules', { schedules });
  return response.data.schedules;
}

export async function getScheduleStatuses(): Promise<ScheduleStatus[]> {
  const response = await api.get<{ schedules: ScheduleStatus[] }>('/schedules');
  return response.data.schedules;
}

export async function runScheduleNow(id: string): Promise<void> {
  await api.post(`/schedules/${encodeURIComponent(id)}/run`);
}
