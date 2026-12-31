// ─── Postman Format v2.1 Types ─────────────────────────────────────────────
import type {
  OAuth2Config,
  OAuth2GrantType,
  OAuth2PresetProvider,
  OAuth2CustomHeader,
  OAuth2TokenResponse,
  OAuth2TokenRefreshResult,
  OAuth2PresetConfig,
} from './oauth';

// Re-export OAuth types
export * from './docs';
export type { OAuth2Config, OAuth2GrantType, OAuth2PresetProvider, OAuth2CustomHeader, OAuth2TokenResponse, OAuth2TokenRefreshResult, OAuth2PresetConfig };

export interface CollectionAuth {
  type: 'noauth' | 'inherit' | 'bearer' | 'basic' | 'apikey' | 'oauth1' | 'oauth2' | 'digest' | 'hawk' | 'awsv4' | 'ntlm';
  bearer?: Array<{ key: string; value: string; type?: string }>;
  basic?: Array<{ key: string; value: string; type?: string }>;
  apikey?: Array<{ key: string; value: string; type?: string }>;
  oauth2?: OAuth2Config;
}

export interface CollectionHeader {
  key: string;
  value: string;
  description?: string;
  disabled?: boolean;
}

export interface CollectionQueryParam {
  key: string;
  value: string;
  description?: string;
  disabled?: boolean;
}

export interface CollectionUrl {
  raw: string;
  protocol?: string;
  host?: string[];
  port?: string;
  path?: string[];
  query?: CollectionQueryParam[];
  variable?: Array<{ key: string; value: string }>;
}

export interface CollectionBody {
  mode: 'raw' | 'urlencoded' | 'formdata' | 'file' | 'graphql' | 'none';
  raw?: string;
  urlencoded?: Array<{ key: string; value: string; description?: string; disabled?: boolean }>;
  formdata?: Array<{ key: string; value: string; type?: string; description?: string; disabled?: boolean }>;
  graphql?: { query: string; variables?: string };
  soap?: { action: string; version: '1.1' | '1.2'; wsdlUrl?: string };
  options?: {
    raw?: { language?: 'json' | 'javascript' | 'html' | 'xml' | 'text' };
  };
}

export interface MongoNamedConnectionRef {
  mode: 'named';
  connectionId: string;
}

export interface MongoDirectConnectionRef {
  mode: 'direct';
  /** May be a raw URI or a template containing variables like {{mongoUri}}. */
  uri: string;
}

export type MongoConnectionRef = MongoNamedConnectionRef | MongoDirectConnectionRef;

export interface MongoRequestAuth {
  mode?: 'scram' | 'x509' | 'ldap-plain' | 'oidc';
  username?: string;
  password?: string;
  authSource?: string;
  oidcAccessToken?: string;
}

export interface MongoConnectionAuthSettings {
  mode?: 'scram' | 'x509' | 'ldap-plain' | 'oidc';
  username?: string;
  password?: string;
  authSource?: string;
  oidcAccessToken?: string;
}

export type MongoRequestOperation =
  | 'find'
  | 'aggregate'
  | 'insert'
  | 'update'
  | 'delete'
  | 'count'
  | 'distinct'
  | 'script';

/** A gRPC call (unary or server stream). The .proto travels with the request: nothing is read from disk at run time. */
export interface GrpcRequestConfig {
  target: string;
  tls?: { mode?: 'none' | 'tls' | 'mtls'; caCert?: string; clientCert?: string; clientKey?: string; passphrase?: string; servername?: string };
  /** `source` is the .proto text; `descriptor` (base64 FileDescriptorSet) is the schema got by server reflection, used when there is no text. */
  proto: { name?: string; source: string; imports?: Record<string, string>; descriptor?: string };
  service: string;
  method: string;
  /** JSON text, {{variables}} allowed. */
  message: string;
  metadata?: Array<{ key: string; value: string; disabled?: boolean }>;
  timeoutMs?: number | string;
}

export interface MongoRequestConfig {
  connection: MongoConnectionRef;
  database: string;
  collection?: string;
  operation: MongoRequestOperation;
  limit?: number;
  filter?: string;
  projection?: string;
  sort?: string;
  skip?: number;
  pipeline?: string;
  documents?: string;
  update?: string;
  updates?: string;
  deleteMode?: 'one' | 'many';
  updateMode?: 'one' | 'many';
  distinctField?: string;
  script?: string;
  /** Imported or synced script not enabled yet. */
  apilixPendingScript?: string;
  /** The pending script came by sync: it is pushed back as it was received. */
  apilixPendingSync?: true;
  /** An imported script that was already waiting when the sync brought the pending one. */
  apilixPendingImport?: string;
  scriptContextCollection?: string;
  maxTimeMS?: number;
  useTransaction?: boolean;
  sessionId?: string;
  auth?: MongoRequestAuth;
}

export type SqlDialect = 'mysql' | 'postgres' | 'sqlite' | 'cassandra' | 'oracle' | 'mssql';

export interface SqlRequestConfig {
  connectionId: string;
  /** Optional explicit dialect; inferred from method/connection when omitted. */
  dialect?: SqlDialect;
  /** SQL statement. Supports {{variable}} placeholders. */
  query: string;
  /** JSON array string for positional query parameters. Supports placeholders. */
  params?: string;
  /** Preferred response rendering mode in UI. */
  resultView?: 'table' | 'json';
}

export type SqlDatabaseType = 'mysql' | 'postgres' | 'sqlite' | 'cassandra' | 'oracle' | 'mssql';

export interface SqlDatabaseRequestConfig {
  connectionId: string;
  databaseType: SqlDatabaseType;
  operation: 'query';
  dialect?: SqlDialect;
  query: string;
  params?: string;
  resultView?: 'table' | 'json';
}

export interface RedisRequestConfig {
  connectionId: string;
  databaseType: 'redis';
  operation: 'command';
  command: string;
  args?: string;
  resultView?: 'json';
}

export type DynamoRequestOperation = 'GetItem' | 'PutItem' | 'UpdateItem' | 'DeleteItem' | 'Query' | 'Scan';

export interface DynamoRequestConfig {
  connectionId: string;
  databaseType: 'dynamodb';
  operation: DynamoRequestOperation;
  input: string;
  resultView?: 'json';
}

export type DatabaseRequestConfig = SqlDatabaseRequestConfig | RedisRequestConfig | DynamoRequestConfig;

export interface QueryResultTable {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
}

export interface CollectionEvent {
  listen: 'prerequest' | 'test';
  script: {
    id?: string;
    type: string;
    exec: string[] | string;
  };
  /** Only in `apilixPendingEvent`: received by sync and unknown here; its place in `event` for what is pushed. */
  apilixSyncAt?: number;
}

export interface CollectionItem {
  id?: string;
  name: string;
  item?: CollectionItem[];
  request?: CollectionRequest;
  event?: CollectionEvent[];
  /** Scripts of an imported file, not run until the user enables them (utils/scriptQuarantine.ts). */
  apilixPendingEvent?: CollectionEvent[];
  variable?: CollectionVariable[];
  auth?: CollectionAuth;
  description?: string;
  /** Postman saved examples (item.response[]). Preserved on import; rendered by docs export. */
  response?: CollectionExample[];
  /** Apilix extension of a request or folder (ignored by Postman). */
  apilix?: ItemApilixExtension;
}

export interface ItemApilixExtension {
  /** Tags of this request or folder; a request also carries the tags of its folders. Lower case, [a-z0-9._:/-], max 40 chars. */
  tags?: string[];
  /** Declarative checks run after the request, next to its script tests (see `@apilix/core/assertions`). */
  assertions?: DeclarativeAssertion[];
}

/** One declarative check. `type` decides which of `op`, `name`, `path` and `value` apply. */
export interface DeclarativeAssertion {
  id?: string;
  type: 'status' | 'header' | 'json' | 'body' | 'time';
  op: string;
  /** Header name (type `header`). */
  name?: string;
  /** Path in the JSON body, such as `data.items[0].id` (type `json`). */
  path?: string;
  /** Expected value; may contain `{{variables}}`. Absent for `exists`, `is-json`, `is-empty`… A list of codes for status `in`. */
  value?: string | number[];
  enabled?: boolean;
}

/** Postman-compatible saved example response (item.response[] entry). */
export interface CollectionExample {
  id?: string;
  name?: string;
  status?: string;
  code?: number;
  _postman_previewlanguage?: string;
  header?: Array<{ key: string; value: string; disabled?: boolean }> | null;
  body?: string;
  cookie?: unknown[];
  originalRequest?: Partial<CollectionRequest>;
}

export interface RequestSettings {
  timeout?: number;
  followRedirects?: boolean;
  sslVerification?: boolean;
  proxyEnabled?: boolean;
  httpProxy?: string;
  httpsProxy?: string;
  noProxy?: string;
}

export interface CollectionRequest {
  requestType?: 'http' | 'mongodb' | 'sql' | 'database' | 'grpc';
  method: string;
  url: CollectionUrl | string;
  header?: CollectionHeader[];
  body?: CollectionBody;
  auth?: CollectionAuth;
  mongodb?: MongoRequestConfig;
  grpc?: GrpcRequestConfig;
  sql?: SqlRequestConfig;
  database?: DatabaseRequestConfig;
  requestSettings?: RequestSettings;
  description?: string;
  /** Apilix extension (ignored by Postman): response-schema links for this request. */
  apilix?: RequestApilixExtension;
}

export interface CollectionVariable {
  key: string;
  value: string;
  type?: string;
  description?: string;
  disabled?: boolean;
}

export interface BaseCollection {
  info: {
    _postman_id?: string;
    name: string;
    description?: string;
    schema: string;
  };
  item: CollectionItem[];
  event?: CollectionEvent[];
  /** Imported scripts not enabled yet (see CollectionItem.apilixPendingEvent). */
  apilixPendingEvent?: CollectionEvent[];
  variable?: CollectionVariable[];
  auth?: CollectionAuth;
  /** Apilix extension (ignored by Postman): response schemas shared by the collection's requests. */
  apilix?: CollectionApilixExtension;
}

export interface BaseEnvironment {
  id?: string;
  name: string;
  values: Array<{
    key: string;
    value: string;
    type?: string;
    enabled: boolean;
    /** When true the value is encrypted at rest on disk (Electron: OS keychain via safeStorage). */
    secret?: boolean;
  }>;
}

export interface GlobalVariableMeta {
  /** When true the value is encrypted at rest on disk (Electron: OS keychain via safeStorage). */
  secret?: boolean;
  /** Reserved for future parity with environment rows. */
  enabled?: boolean;
  type?: string;
}

// ─── App-level Types ──────────────────────────────────────────────────────────

export interface Cookie {
  name: string;
  value: string;
  domain: string;
  /** False when the site set it for its whole domain (`Domain=`); absent in older jars. */
  hostOnly?: boolean;
  path: string;
  expires: string | null;
  httpOnly: boolean;
  secure: boolean;
  sameSite: string;
  enabled: boolean;
}

export type CookieJar = Record<string, Cookie[]>;

export interface AppCollection extends BaseCollection {
  _id: string;
}

export interface AppEnvironment extends BaseEnvironment {
  _id: string;
}

export interface ScriptLog {
  level: 'log' | 'warn' | 'error' | 'info';
  args: string[];
}

export interface TestResult {
  name: string;
  passed: boolean | null;
  error: string | null;
  skipped?: boolean;
  /** true for results generated by the runner (e.g. response-schema check), not by a user script. */
  synthetic?: boolean;
  /** Only on schema results: 'warn' (violation reported but not failing) or 'fail' (strict). */
  schemaSeverity?: 'warn' | 'fail';
}

/** How a collection run treats response-schema violations. */
export type SchemaRunMode = 'off' | 'warn' | 'strict';

export interface ResponseSchemaVersion {
  version: number;
  schema: Record<string, unknown>;
  updatedAt: string;
}

/** A named JSON Schema (draft 2020-12 / 7 compatible) describing a response body. */
export interface ResponseSchema {
  id: string;
  /** Unique (case-insensitive) within a collection / workspace; used by apx.expect(...).to.matchSchema('name'). */
  name: string;
  description?: string;
  /** JSON Schema object. May use $ref to other named schemas by their name. */
  schema: Record<string, unknown>;
  /** Incremented on every update. */
  version: number;
  /** Previous versions, newest first, capped at 10. */
  history?: ResponseSchemaVersion[];
  source?: 'inferred' | 'manual';
  createdAt?: string;
  updatedAt?: string;
}

export interface ResponseSchemaLink {
  schemaId: string;
  /** Exact status ('200'), class ('2xx') or 'default'. */
  match: '200' | '2xx' | 'default' | (string & {});
  /** Per-link override of the run mode; absent = use the run's mode. */
  mode?: SchemaRunMode;
}

export interface SchemaInferenceOptions {
  /** Fraction of samples a key must appear in to be `required` (default 1). */
  requiredThreshold?: number;
  /** Emit `enum` for low-cardinality, non-volatile string fields (default false). */
  enums?: boolean;
  /** Emit min/max bounds (default false). */
  bounds?: boolean;
  /** Emit `format` for detected uuid / date-time / email / uri strings (default true). */
  formats?: boolean;
  maxDepth?: number;
  maxArrayItems?: number;
  /** Forbid unknown properties (default false). */
  additionalProperties?: boolean;
}

export interface SchemaValidationError {
  /** JSON pointer into the validated data ('' = root). */
  path: string;
  keyword: string;
  /** Never contains data values. */
  message: string;
}

export interface SchemaValidationResult {
  valid: boolean;
  errors: SchemaValidationError[];
  /** true when more than the error cap (50) were found. */
  truncated?: boolean;
  /** Set when the schema itself could not be compiled. */
  schemaError?: string;
}

export interface RequestApilixExtension {
  schemaLinks?: ResponseSchemaLink[];
}

/** A named run configuration stored in the collection (`apilix.presets`). Never holds a data file, an environment or a secret. */
export interface RunPreset {
  id: string;
  name: string;
  /** Requests to run, in order. Absent = every request of the collection. */
  requestIds?: string[];
  /** Keep the requests with any of these tags (folder tags included). Combined with `requestIds`, it narrows them. */
  tags?: string[];
  /** Drop the requests with any of these tags. */
  excludeTags?: string[];
  iterations?: number;
  delay?: number;
  executeChildRequests?: boolean;
  conditionalExecution?: boolean;
  bail?: boolean;
  maxRetries?: number;
  retryDelay?: number;
  retryBackoff?: 'fixed' | 'exponential';
  retryOn?: 'failures' | 'errors' | 'both';
  budgetMaxMs?: number;
  budgetP95Ms?: number;
}

export interface CollectionApilixExtension {
  schemas?: ResponseSchema[];
  presets?: RunPreset[];
}

export interface RedirectHop {
  /** Names of the credential headers not sent to the next hop, which is another site. */
  droppedHeaders?: string[];
  url: string;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  responseTime: number;
}

export interface TlsCertInfo {
  subject: Record<string, string> | null;
  issuer: Record<string, string> | null;
  validFrom: string | null;
  validTo: string | null;
  fingerprint: string | null;
  fingerprint256: string | null;
  serialNumber: string | null;
  subjectAltNames: string | null;
  bits: number | null;
}

export interface NetworkTimings {
  dns: number;
  tcp: number;
  tls: number;
  server: number;
  total: number;
}

export interface RequestResponse {
  protocol?: 'http' | 'mongodb' | 'sql' | 'redis' | 'dynamodb' | 'grpc';
  status: number;
  statusText: string;
  mongoStatus?: 'success' | 'partial' | 'error';
  mongoOperation?: MongoRequestOperation;
  sqlDialect?: SqlDialect;
  sqlConnectionId?: string;
  resultView?: 'table' | 'json';
  resultTable?: QueryResultTable;
  responseTime: number;
  /** True when this response was built from a saved example rather than a live request. */
  isExample?: boolean;
  resolvedUrl?: string;
  headers: Record<string, string>;
  body: string;
  /** Base64-encoded original bytes for non-text HTTP responses. */
  bodyBase64?: string;
  size: number;
  testResults: TestResult[];
  scriptLogs?: ScriptLog[];
  networkTimings?: NetworkTimings | null;
  tlsCertChain?: TlsCertInfo[] | null;
  redirectChain?: RedirectHop[];
  /** Domains a request or a script of this execution was refused by the allow list. */
  blockedHosts?: string[];
  /** Servers whose certificate was refused during this execution. */
  untrustedHosts?: UntrustedHost[];
  error: string | null;
}

/** A server whose certificate was refused: `host:port`, and why. */
export interface UntrustedHost {
  host: string;
  reason: string;
}

export interface RunnerIterationResult {
  blockedHosts?: string[];
  untrustedHosts?: UntrustedHost[];
  /** Id of the request that produced this result. Absent in runs recorded before it existed. */
  requestId?: string;
  name: string;
  method: string;
  protocol?: 'http' | 'mongodb' | 'sql' | 'redis' | 'dynamodb' | 'grpc';
  mongoOperation?: MongoRequestOperation;
  mongoStatus?: 'success' | 'partial' | 'error';
  sqlDialect?: SqlDialect;
  sqlConnectionId?: string;
  url: string;
  resolvedUrl?: string;
  requestHeaders?: Record<string, string>;
  requestBody?: string;
  status: number;
  statusText: string;
  responseTime: number;
  headers?: Record<string, string>;
  body?: string;
  size?: number;
  testResults: TestResult[];
  scriptLogs?: ScriptLog[];
  preChildRequests?: Array<{ name: string; method: string; result: RequestResponse & { resolvedUrl?: string; requestHeaders?: Record<string, string>; requestBody?: string } }>;
  testChildRequests?: Array<{ name: string; method: string; result: RequestResponse & { resolvedUrl?: string; requestHeaders?: Record<string, string>; requestBody?: string } }>;
  error: string | null;
  retryAttempts?: number;
}

export interface ConditionalFlowRecord {
  afterName: string;
  via: 'name' | 'id';
  reason: 'stopped-by-script' | 'target-not-found';
  attemptedTarget?: string;
}

export interface RunnerIteration {
  iteration: number;
  dataRow: Record<string, string>;
  results: RunnerIterationResult[];
  jumps?: Array<{ afterName: string; to: string; via: 'name' | 'id'; targetId?: string }>;
  conditionalFlowRecords?: ConditionalFlowRecord[];
}

export interface ActiveRequest {
  collectionId: string;
  item: CollectionItem;
}

/** Config snapshot stored alongside a run so it can be re-executed later. */
export interface RunnerRunConfig {
  collectionId: string;
  selectedRequestIds: string[];
  executionOrder: string[];
  iterations: number;
  delay: number;
  executeChildRequests: boolean;
  conditionalExecution: boolean;
  maxRetries?: number;
  retryDelay?: number;
  retryBackoff?: 'fixed' | 'exponential';
  retryOn?: 'failures' | 'errors' | 'both';
  /** Performance budgets in ms (absent or 0 = off). */
  budgetMaxMs?: number;
  budgetP95Ms?: number;
  /** Environment active when the run started (to warn when a re-run uses another one). */
  environmentId?: string | null;
  environmentName?: string;
  /** Set on a run that only re-ran the failed requests of another run. */
  rerunOf?: { id: string; name: string };
  /** Run preset applied in the Runner (its options or requests may have been changed since). */
  presetId?: string;
  /** The requests went to the mock server. */
  mockServer?: true;
}

/** Aggregate counts shown in the sidebar run rows. */
export interface RunnerRunSummary {
  requests: number;
  passed: number;
  failed: number;
  errors: number;
  /** Schema violations reported in warn mode (not counted in `failed`). */
  schemaWarnings?: number;
}

/** How the Runner remembers runs to spot unstable requests. */
export type RunHistoryMode = 'simple' | 'full';

/** A run reduced to what the flaky analysis needs (no bodies, no headers): see `compactRun` in @apilix/core. */
export interface CompactRun {
  iterations: Array<{ iteration: number; results: Array<Record<string, unknown>> }>;
}

export interface RunHistoryEntry {
  /** Same id as the run it comes from, so a run kept in several places counts once. */
  id: string;
  collectionId: string;
  timestamp: number;
  run: CompactRun;
}

/** A single completed run, either auto-saved (recent) or user-saved. */
export interface SavedRunnerRun {
  id: string;
  /** User-provided name for saved runs; auto-generated label for recent runs. */
  name: string;
  collectionId: string;
  collectionName: string;
  timestamp: number;
  iterations: RunnerIteration[];
  config: RunnerRunConfig;
  summary: RunnerRunSummary;
  /**
   * Id of the execution this run comes from: a saved copy of a recent run has its own `id` but keeps the
   * `sourceId` of the original, so the same execution is counted once. Absent on runs recorded before it existed.
   */
  sourceId?: string;
  /** When the run was executed. Unlike `timestamp`, it is not changed when a saved run is edited. */
  executedAt?: number;
  /** Run-level errors (timeout, circular conditional flow...). Absent when there were none. */
  errors?: string[];
  /** The user stopped the run before the end. Absent on a run that finished. */
  stopped?: boolean;
}

export interface HistoryRequest {
  id: string;
  timestamp: number;
  method: string;
  url: string;
  collectionId: string;
  itemId: string;
  requestSnapshot: CollectionItem;
  statusCode: number | null;
  statusText: string;
  responseTime: number;
  error: string | null;
  /** Sent by an agent through MCP, not by the user. */
  source?: 'agent';
}

export type AppView = 'request' | 'runner' | 'environments' | 'globals' | 'variables' | 'mock' | 'capture' | 'history' | 'database' | 'schemas' | 'schedules' | 'flows';

// ─── Application Settings ─────────────────────────────────────────────────────────────

export interface ClientCertificate {
  /** Hostname or wildcard pattern, e.g. "api.example.com" or "*.internal.corp" */
  host: string;
  /** PEM-encoded client certificate */
  cert: string;
  /** PEM-encoded private key */
  key: string;
  /** Optional passphrase for an encrypted private key */
  passphrase?: string;
  /** When false the entry is skipped without being deleted */
  enabled?: boolean;
}

export interface AppSettings {
  // Appearance
  theme?: 'dark' | 'light' | 'system';
  // Requests
  requestTimeout?: number;
  followRedirects?: boolean;
  /** Check the certificates of the servers. Default true. */
  sslVerification?: boolean;
  /** Servers whose certificate is accepted as it is (host:port, host or *.domain). Kept here, never in a collection. */
  tlsExceptions?: string[];
  /** Set once `sslVerification` holds a choice of the user: before, `false` was written for everyone as the default. */
  tlsChoiceKnown?: boolean;
  /** How many levels deep requests launched by requests (`apx.executeRequest`) may go, 0 = no limit. Default 10. */
  childRequestMaxDepth?: number;
  /** Variables flagged secret are hidden from scripts. Default true; `false` turns the protection off for every collection. */
  protectScriptSecrets?: boolean;
  /** Ids of the collections whose scripts may read secret variables while the protection is on. Kept here, never in a collection. */
  scriptSecretsAllowed?: string[];
  /** Collections may only call the domains of their list. Default true; `false` turns the check off for all. */
  checkDomains?: boolean;
  /** Allowed domains per collection id. Kept here, never in a collection. */
  allowedDomains?: Record<string, string[]>;
  /** Workspaces that existed when the check arrived and whose collections still have to be given their written domains. */
  domainSeedPending?: string[];
  /** Newest app version started with these settings: tells an update from a normal start ("What's new" tab). */
  lastSeenVersion?: string;
  /** Ask GitHub at start whether a newer version is published. Default true; `false`: no call, no notice. */
  checkUpdatesAtStart?: boolean;
  /** Version the user chose to skip: no notice until a newer one. */
  skippedVersion?: string;
  /**
   * Which runs the Runner looks at to find unstable requests. `simple`: the recent and saved runs.
   * `full`: also a compact history (up to 50 runs per collection). Default: `full` on the desktop app, `simple` on the web.
   */
  runHistoryMode?: RunHistoryMode;
  /** Time limit for one response-schema validation (ms, 100-10000, default 2000). Guards against ReDoS in `pattern`. */
  schemaValidationTimeoutMs?: number;
  /**
   * PEM-encoded CA certificate(s) to trust in addition to the system/Mozilla bundle.
   * Multiple certificates can be concatenated. Only used when sslVerification is true.
   */
  customCAs?: string;
  /**
   * Per-host client certificates for mutual TLS (mTLS).
   * Each entry pairs a hostname pattern with a PEM cert + key.
   */
  clientCertificates?: ClientCertificate[];
  // Proxy
  proxyEnabled?: boolean;
  httpProxy?: string;
  httpsProxy?: string;
  noProxy?: string;
  // CORS
  corsAllowedOrigins?: string;
  // Layout
  requestLayout?: 'stacked' | 'split';
  // Workspace Behavior
  /** When true, open tabs are saved per workspace and restored on switch / restart. */
  restoreTabsOnSwitch?: boolean;
  /** Keep the last runs of each flow on this device. On by default. */
  flowRunHistory?: boolean;
  // Security
  /** When true (default), redact known secret variable values in console, logs, and history. */
  maskSecrets?: boolean;
  // CDP Browser Capture
  cdpChromePath?: string;
  cdpPort?: number;
  /** Rules that propose a variable for a recurring field when importing captured requests or variabilizing a collection. */
  captureRules?: CaptureRule[];
  // Capture panel view preferences (persisted across restarts)
  captureViewState?: CaptureViewState;
  // Terminal
  /** Override the default shell path used by the integrated terminal. */
  terminalShellPath?: string;
  /** Agent access: let `apilix mcp --app` receive secret values (in memory) to run requests. Off by default. */
  agentShareSecrets?: boolean;
  /** Agent access: apply changes to scripts, URLs, authentication and variables without the approval window. Off by default. */
  agentSkipApproval?: boolean;
  /** Same, only for these workspace ids. */
  agentSkipApprovalFor?: string[];
  /** Agent access: the rights of the MCP server are set here (agentRights) and the command-line ones are ignored. Off by default. */
  agentRightsManaged?: boolean;
  /** The rights, as a policy document (`apilix mcp --policy` format, workspaces keyed by id). Only used when agentRightsManaged. */
  agentRights?: Record<string, unknown>;
  /** Agent access: delete without asking the user in the app. Off by default, independent of agentSkipApproval. */
  agentSkipDeleteConfirm?: boolean;
  /** Font size in the terminal pane (px). Default 13. */
  terminalFontSize?: number;
  /** Maximum number of terminal output lines to keep in memory. Default 2000. */
  terminalScrollbackLimit?: number;
  [key: string]: unknown;
}

export interface TerminalSessionState {
  connected: boolean;
  sessionId: string | null;
  cwd: string | null;
  shell: string | null;
  pid: number | null;
  exitCode: number | null;
}

export interface CaptureCookieAttribute {
  key: string;
  value: string | null;
}

export interface CaptureCookie {
  name: string;
  value: string;
  raw: string;
  attributes?: CaptureCookieAttribute[];
  domain?: string;
  path?: string;
  expires?: string;
  maxAge?: string;
  sameSite?: string;
  secure?: boolean;
  httpOnly?: boolean;
  partitioned?: boolean;
}

/** A saved proposal: a field with this name (`*` matches any run of characters) becomes `{{variable}}`. */
export interface CaptureRule {
  id: string;
  /** Where the field is: a header, a query parameter, the body, a path segment (by the segment before it), or anywhere. */
  where: 'any' | 'header' | 'query' | 'body' | 'path';
  /** Field name, case-insensitive, with `*` as a wildcard. */
  key: string;
  variable: string;
  secret: boolean;
  enabled: boolean;
}

export interface CaptureEntry {
  id: string;
  timestamp: number;
  method: string;
  url: string;
  domain?: string;
  resourceType?: string;
  requestHeaders: Record<string, string>;
  requestCookies?: CaptureCookie[];
  requestBody?: string | null;
  status?: number;
  statusText?: string;
  mimeType?: string;
  responseHeaders?: Record<string, string>;
  responseCookies?: CaptureCookie[];
  responseBody?: string | null;
  duration?: number;
  size?: number;
  state: 'pending' | 'complete' | 'failed';
  errorText?: string;
  selected: boolean;
}

export type CaptureSortKey = 'timestamp' | 'method' | 'domain' | 'url' | 'type' | 'status' | 'duration' | 'size';
export type CaptureSortDirection = 'asc' | 'desc';

export interface CaptureViewState {
  search: string;
  filterDomain: string;
  filterMethod: string;
  filterStatus: string;
  filterResourceType: string;
  sortKey: CaptureSortKey;
  sortDirection: CaptureSortDirection;
}

export interface MockCollection {
  id: string;
  name: string;
  enabled: boolean;
  description: string;
}

export interface MockLogEntry {
  id: string;
  timestamp: string;
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: string;
  matchedRouteId: string | null;
  matchedRouteName: string | null;
  matchedRoutePath: string | null;
  responseStatus: number;
  responseBody: string;
  responseDropped?: boolean;
  wsEventType?: 'ws_connect' | 'ws_disconnect' | 'ws_message_in' | 'ws_message_out';
  wsClientId?: string;
  wsMessageType?: 'string' | 'json' | 'xml';
}

export interface WsOnConnectEvent {
  id: string;
  payload: string;
  delay?: number;
}

export interface WsMessageHandler {
  id: string;
  matchPattern: string;
  response: string;
}

export interface MockRouteRule {
  id: string;
  source: 'header' | 'query' | 'body' | 'param';
  field: string;
  operator: 'exists' | 'not-exists' | 'equals' | 'not-equals' | 'contains' | 'starts-with';
  value: string;
  statusCode: number;
  responseBody: string;
}

export interface MockRouteChaos {
  enabled: boolean;
  errorRate: number;    // 0–100 — % chance to inject an error response
  errorStatus?: number; // 400–599, status of the injected error (default 500)
  jitterMs?: number;    // 0–10000 — adds a random 0..jitterMs to the route delay
  dropRate: number;     // 0–100 — % chance to destroy the socket (no response)
  throttleKbps: number; // 0 = unlimited; >0 = max KB/s for the response body
}

export interface MockRoute {
  id: string;
  enabled: boolean;
  collectionId?: string; // belongs to a MockCollection
  type?: 'http' | 'websocket';
  method: string; // GET POST PUT DELETE PATCH HEAD OPTIONS * (any)
  path: string;   // e.g. /api/users/:id
  statusCode: number;
  responseHeaders: Array<{ key: string; value: string }>;
  responseBody: string;
  delay: number;  // ms
  description: string;
  rules?: MockRouteRule[];
  script?: string;
  /** Imported or synced script not enabled yet. */
  apilixPendingScript?: string;
  /** The pending script came by sync: it is pushed back as it was received. */
  apilixPendingSync?: true;
  /** An imported script that was already waiting when the sync brought the pending one. */
  apilixPendingImport?: string;
  chaos?: MockRouteChaos;
  wsOnConnect?: WsOnConnectEvent[];
  wsMessageHandlers?: WsMessageHandler[];
}

// ─── Database Connection Types ──────────────────────────────────────────────

export type DatabaseType =
  | 'mysql'
  | 'postgres'
  | 'mongodb'
  | 'sqlite'
  | 'redis'
  | 'cassandra'
  | 'dynamodb'
  | 'oracle'
  | 'mssql';

/**
 * A Runner data set read from a database connection of the workspace, at every run: one row = one iteration, one column =
 * one `{{variable}}`. It names the connection and holds no credential. Read-only (see @apilix/core/dataset-source).
 */
export interface DataSource {
  type: 'database';
  connectionId: string;
  mode: 'table' | 'collection' | 'query';
  /** Rows to read, 1–1000 (default 100). */
  limit?: number;
  /** Table mode (SQL). */
  schema?: string;
  table?: string;
  /** Columns to read: SQL column names, or MongoDB field paths (`address.city`). Empty = all. */
  columns?: string[];
  /** Filter and sort order of the table mode: the text after WHERE and ORDER BY. */
  where?: string;
  orderBy?: string;
  /** Collection mode (MongoDB): database (default: the connection's), collection, filter and sort as JSON. */
  database?: string;
  collection?: string;
  filter?: string;
  sort?: string;
  /** Query mode: a SQL statement, or a MongoDB aggregation pipeline (JSON array) over `collection`. */
  sql?: string;
  pipeline?: string;
}

export interface DatabaseConnectionBase {
  _id: string;           // Unique identifier (generated)
  name: string;          // Display name
  type: DatabaseType;    // 'mysql' | 'postgres' | 'mongodb'
  ssl: boolean;          // Use SSL/TLS
  connectionTimeout?: number; // ms, default 10000
  queryTimeout?: number; // ms, default 30000
  createdAt: string;     // ISO-8601
  lastTestedAt?: string; // Last successful test timestamp
  testStatus?: 'success' | 'failed'; // Result of last test
  testError?: string;    // Error message if test failed
}

export interface SQLConnectionConfig extends DatabaseConnectionBase {
  type: 'mysql' | 'postgres';
  host: string;
  port: number;
  username: string;
  password: string;      // Encrypted on disk in the desktop app; supports {{variables}}
  database: string;      // Schema/database name
  sslMode?: 'require' | 'prefer' | 'disable'; // PostgreSQL-specific
  sslCert?: string;      // Optional PEM certificate
  sslCAPath?: string;    // CA file (PEM) added to the trust list
  sslRejectUnauthorized?: boolean; // Default: true
  allowPublicKeyRetrieval?: boolean; // MySQL without TLS: accept the server's key (always accepted on this computer)
  maxConnections?: number; // Pool size, default 5
}

export interface MongoDBConnectionConfig extends DatabaseConnectionBase {
  type: 'mongodb';
  connectionUri: string; // e.g., 'mongodb://user:pass@host:27017/dbname?authSource=admin'; supports {{variables}}
  database?: string;     // Optional default database for query editor and script runtime
  auth?: MongoConnectionAuthSettings; // Optional auth settings applied to URI at runtime/test time
  authMechanism?: 'SCRAM-SHA-1' | 'SCRAM-SHA-256' | 'MONGODB-X509' | 'MONGODB-CR' | 'PLAIN' | 'MONGODB-OIDC'; // Default: auto-detect
  sslCertPath?: string;  // For X509 auth
  sslKeyPath?: string;   // For X509 auth
  sslCAPath?: string;    // CA bundle for SSL verification
  sslRejectUnauthorized?: boolean; // Default: true
  maxConnections?: number; // Pool size, default 5
}

// ─── MongoDB Query Types ────────────────────────────────────────────────────

export interface MongoCollection {
  name: string;
  count?: number;
  avgSize?: number;
  totalSize?: number;
}

export interface MongoQueryResult {
  success: boolean;
  data?: unknown;
  error?: string;
  executionTime?: number;
  documentCount?: number;
}

export interface MongoQueryTab {
  id: string;
  connectionId: string;
  database: string;
  collection: string;
  query: string;
  result: MongoQueryResult | null;
  isLoading: boolean;
  history: Array<{ query: string; timestamp: number }>;
}

export interface MongoQueryState {
  collections: MongoCollection[];
  queryTabs: MongoQueryTab[];
  activeQueryTabId: string | null;
}

export interface SQLiteConnectionConfig extends DatabaseConnectionBase {
  type: 'sqlite';
  filePath: string;
  readonly?: boolean;
}

export interface RedisConnectionConfig extends DatabaseConnectionBase {
  type: 'redis';
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  connectionUri?: string;
  db?: number;
  sslCAPath?: string;    // CA file (PEM) added to the trust list
  sslRejectUnauthorized?: boolean;
  maxConnections?: number;
}

export interface CassandraConnectionConfig extends DatabaseConnectionBase {
  type: 'cassandra';
  contactPoints: string[];
  port?: number;
  localDataCenter: string;
  keyspace?: string;
  username?: string;
  password?: string;
  sslRejectUnauthorized?: boolean;
  maxConnections?: number;
}

export interface DynamoDBConnectionConfig extends DatabaseConnectionBase {
  type: 'dynamodb';
  region: string;
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
}

export interface OracleConnectionConfig extends DatabaseConnectionBase {
  type: 'oracle';
  host?: string;
  port?: number;
  username: string;
  password: string;
  database?: string;
  serviceName?: string;
  sid?: string;
  connectString?: string;
  maxConnections?: number;
}

export interface MSSQLConnectionConfig extends DatabaseConnectionBase {
  type: 'mssql';
  host: string;
  port?: number;
  username: string;
  password: string;
  database: string;
  instanceName?: string;
  encrypt?: boolean;
  trustServerCertificate?: boolean;
  maxConnections?: number;
}

export type DatabaseConnection =
  | SQLConnectionConfig
  | MongoDBConnectionConfig
  | SQLiteConnectionConfig
  | RedisConnectionConfig
  | CassandraConnectionConfig
  | DynamoDBConnectionConfig
  | OracleConnectionConfig
  | MSSQLConnectionConfig;

// ─── Workspace & Collaboration Types ─────────────────────────────────────────

export type WorkspaceRole = 'owner' | 'editor' | 'viewer';
export type WorkspaceType = 'local' | 'team';

export interface Workspace {
  id: string;
  name: string;
  description?: string;
  color?: string;
  createdAt: string;
  type: WorkspaceType;
  role?: WorkspaceRole;
}

export interface WorkspaceData {
  collections: AppCollection[];
  environments: AppEnvironment[];
  activeEnvironmentId: string | null;
  collectionVariables: Record<string, Record<string, string>>;
  globalVariables: Record<string, string>;
  /** Per-key metadata for global variables (backward compatible: may be absent in legacy snapshots). */
  globalVariableMeta?: Record<string, GlobalVariableMeta>;
  cookieJar: CookieJar;
  mockCollections: MockCollection[];
  mockRoutes: MockRoute[];
  mockPort: number;
  databases?: DatabaseConnection[];
  activeDatabaseId?: string | null;
  /** Named response schemas (JSON). Absent in workspaces saved before the feature. */
  responseSchemas?: ResponseSchema[];
  /** Flows: requests chained on a canvas. Absent in workspaces saved before the feature. */
  flows?: ApilixFlow[];
}

export type FlowNodeType = 'start' | 'request' | 'wait' | 'condition' | 'switch' | 'loop' | 'parallel' | 'flow' | 'script' | 'ai' | 'variable' | 'delay' | 'end' | 'cleanup';

/** A block of a flow. `data` depends on the type: see `@apilix/core/flow-model`, which checks it before any use. */
export interface FlowNode {
  id: string;
  type: FlowNodeType;
  x: number;
  y: number;
  label?: string;
  /** What the user wrote about it. */
  note?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: Record<string, any>;
}

/** Leaves the output `out` of a block (`next`, `success`, `failure`, `true`, `false`, `each`, `done`, `b1` to `b8`). */
export interface FlowEdge { id: string; from: string; out: string; to: string }

export interface ApilixFlow {
  id: string;
  name: string;
  description?: string;
  version: number;
  nodes: FlowNode[];
  edges: FlowEdge[];
  updatedAt?: string;
}

export type SyncProvider = 's3' | 'git' | 'http' | 'team' | 'minio';

export interface SyncMetadata {
  lastSyncedAt?: string;
  lastSyncedVersion?: string;
  lastMergeBaseSnapshotId?: string;
}

export interface SyncRemoteState {
  timestamp: string | null;
  version: string | null;
}

export interface SyncPullResult {
  data: WorkspaceData | null;
  remoteState: SyncRemoteState;
}

/**
 * Wraps an encrypted WorkspaceData payload stored on a remote provider.
 * The adapters treat this as an opaque object; syncEngine handles en/decryption.
 */
export interface EncryptedDataEnvelope {
  /** Sentinel — guards against accidentally decrypting unencrypted payloads. */
  _apilixEncrypted: true;
  /** Base64-encoded AES-256-GCM ciphertext of the JSON-serialised WorkspaceData. */
  ciphertext: string;
  /** Base64-encoded 16-byte PBKDF2 salt. */
  salt: string;
}

/**
 * Sharing policy embedded in a SyncExportPackage.
 * Integrity-protected by HMAC when the package is passphrase-encrypted.
 */
export interface SyncSharePolicy {
  /** If true, the importing workspace's readOnly is permanently forced to true. */
  forceReadOnly: boolean;
  /**
   * If false, the Export panel is hidden on imported workspaces and re-sharing
   * is disabled. If true and the source workspace used remote encryption, the
   * re-export passphrase and policy are inherited and locked.
   */
  sharingEnabled: boolean;
}

export interface SyncConfig {
  workspaceId: string;
  provider: SyncProvider;
  /** Provider-specific fields (encrypted when stored to disk) */
  config: Record<string, string>;
  metadata?: SyncMetadata;
  lastSynced?: string;
  /** When false, environment data remains local and is never pushed or overwritten. */
  syncEnvironments?: boolean;
  /** When false, global variables remain local and is never pushed or overwritten. */
  syncGlobalVariables?: boolean;
  /** When true, push operations are blocked — workspace syncs in pull-only mode */
  readOnly?: boolean;
  /** When true, workspace data is encrypted before being pushed to the remote. */
  encryptRemote?: boolean;
  /** In-memory only — decrypted from storage, never serialised directly. */
  remotePassphrase?: string;
  /** True when this workspace was created by importing a shared sync export. */
  isShared?: boolean;
  /** Sharing policy set by the exporter. Present only when isShared is true. */
  sharePolicy?: SyncSharePolicy;
  /** True when this workspace was imported from a passphrase-encrypted share package. */
  importedEncrypted?: boolean;
}

/** Format version identifier for sync export files. */
export type SyncExportVersion = '1';

/** Format version identifier for workspace data export files. */
export type WorkspaceExportVersion = '1';

/**
 * Portable workspace data package written to / read from a
 * `*.apilix-workspace.json` file. Contains the full WorkspaceData so it can
 * be restored as a new workspace on any Apilix instance.
 */
export interface WorkspaceExportPackage {
  /** Sentinel that unambiguously identifies the file format — never changes. */
  apilixWorkspaceExport: WorkspaceExportVersion;
  /** ISO-8601 timestamp of when the export was created. */
  exportedAt: string;
  workspaceName: string;
  /** Preserved so re-importing to the same machine can detect duplicates. */
  workspaceId: string;
  data: WorkspaceData;
}

/**
 * Portable sync configuration package written to / read from a .json file.
 * The `remoteWorkspaceId` is used as the S3 object key so the importer's
 * workspace resolves the same remote object without manual key renaming.
 */
export interface SyncExportPackage {
  /** Sentinel so the file is unambiguously identifiable — never changes. */
  apilixSyncExport: SyncExportVersion;
  /** UUID identifying the remote S3 object. Never the local workspace ID. */
  remoteWorkspaceId: string;
  workspaceName: string;
  provider: SyncProvider;
  /** Config fields. When `encrypted === true`, fields listed in `encryptedFields`
   *  hold base64-encoded values: [12-byte IV || AES-GCM ciphertext]. */
  config: Record<string, string>;
  encrypted: boolean;
  /** Keys within `config` whose values are AES-GCM encrypted. */
  encryptedFields: string[];
  /** Base64-encoded 16-byte PBKDF2 salt. Present only when `encrypted === true`. */
  salt?: string;
  /** Present when the source workspace had remote-data encryption enabled. */
  remoteEncryption?: { enabled: boolean };
  /** Whether environments are synced; omitted by legacy share packages. */
  syncEnvironments?: boolean;
  /** Whether global variables are synced; omitted by legacy share packages. */
  syncGlobalVariables?: boolean;
  /** Sharing restrictions set by the exporter. */
  sharePolicy?: SyncSharePolicy;
  /**
   * HMAC-SHA-256 of the sharing policy, remote workspace ID, and optional sync
   * settings, keyed on a PBKDF2-derived key from the export passphrase.
   */
  integrityHash?: string;
}

export type SyncActivityLevel = 'info' | 'success' | 'warning' | 'error';

export interface SyncActivityEntry {
  id: string;
  timestamp: string;
  provider: SyncProvider;
  action:
    | 'push'
    | 'pull'
    | 'import'
    | 'conflict-detected'
    | 'merge-opened'
    | 'merge-applied'
    | 'merge-stale-rebase'
    | 'save-config';
  level: SyncActivityLevel;
  message: string;
  detail?: string;
}

// ─── Three-way merge types ────────────────────────────────────────────────────

export type ConflictDomain =
  | 'request'
  | 'collection'
  | 'environment'
  | 'globalVariables'
  | 'collectionVariables'
  | 'mockRoute'
  | 'responseSchema'
  | 'flow';

export type ConflictKind =
  | 'field-overlap'
  | 'move-vs-edit'
  | 'delete-vs-edit'
  | 'rename-vs-rename'
  | 'json-conflict'
  | 'json-parse-fallback';

export interface MergeConflictNode {
  id: string;
  domain: ConflictDomain;
  kind: ConflictKind;
  label: string;
  /** Breadcrumb path within the collection tree (requests only) */
  path?: string[];
  /** JSON-serialised base value or null if the entity was absent */
  base: string | null;
  local: string;
  remote: string;
  /** User-chosen resolution; undefined = unresolved */
  resolved?: string;
}

export interface MergeResult {
  merged: WorkspaceData;
  conflicts: MergeConflictNode[];
  autoMergedCount: number;
}

/** Carries all three versions plus the computed merge result for the UI */
export interface ConflictPackage {
  baseData: WorkspaceData;
  localData: WorkspaceData;
  remoteData: WorkspaceData;
  /** True when the provider returned no remote workspace payload (404/empty). */
  remoteWasEmpty: boolean;
  mergeResult: MergeResult;
  /** Version tag to use for the optimistic push after resolution */
  remoteVersion: string | null;
  syncConfig: SyncConfig;
}

export interface HistoryEntry {
  snapshotId: string;
  timestamp: string;
  summary: string;
  collectionsCount: number;
}

export interface WorkspaceSnapshot {
  snapshotId: string;
  timestamp: string;
  summary: string;
  data: WorkspaceData;
}

// ─── AI (global, not per workspace; the API key is never part of this state) ───

export type AiProviderKind = 'anthropic' | 'openai-compat' | 'azure-openai';
export type AiFeatureKey =
  | 'nlGenerate' | 'assertSuggest' | 'diagnose' | 'scriptAssist' | 'docDescribe' | 'dataGen' | 'smartImport' | 'flowAi';
export type AiRequestKey = AiFeatureKey | 'test' | 'preview';
/** `needs-reentry`: the stored key could not be decrypted on this machine; `unavailable`: no OS keychain. */
export type AiKeyStatus = 'none' | 'ok' | 'needs-reentry' | 'session-only' | 'unavailable';

export interface AiSettings {
  enabled: boolean;
  provider: AiProviderKind;
  /** Optional. Defaults to the provider's public endpoint. Use e.g. http://localhost:11434/v1 for Ollama. */
  baseUrl?: string;
  model: string;
  /** Azure OpenAI only: the `api-version` query value. Defaults to a stable version when unset. */
  apiVersion?: string;
  maxContextTokens: number;
  /** Mask credential-looking values by name. Known secret values are ALWAYS masked regardless. */
  redactSecrets: boolean;
  /** false = send only the shape (types) of response bodies. */
  sendResponseBodies: boolean;
  /** True once the user has accepted the first-use disclosure. */
  consentGiven: boolean;
  /** Destination (`provider|baseUrl`) the consent was given for; a different destination revokes it. */
  consentDestination?: string;
  outputLanguage?: string;
  /** Mark AI-written content in exported docs (badge / note / `x-generated-by`). Default true when unset. */
  markAiContent?: boolean;
  features: Record<AiFeatureKey, boolean>;
}

export interface AiState {
  settings: AiSettings;
  keyStatus: AiKeyStatus;
  inFlight: Partial<Record<AiRequestKey, boolean>>;
  lastError: { code: string; message: string } | null;
}

export interface AppState {
  // ── Workspace ──────────────────────────────────────────────────────────────
  workspaces: Workspace[];
  activeWorkspaceId: string;
  storageReady: boolean;
  /** True once the saved settings are in place (the workspace is loaded before them). */
  settingsLoaded?: boolean;
  /** The "What's new" tab, when open. `since`: version updated from, null when opened by hand. `active`: shown instead of the active request.
   *  `underPreview`: it only gave way to a hover preview, and comes back with its end. */
  whatsNew?: { since: string | null; active: boolean; underPreview?: boolean } | null;
  syncStatus: Record<string, 'idle' | 'syncing' | 'error'>;
  /** Incremented whenever sync config is saved — used to re-check sync icons */
  syncConfigVersion: number;
  // ── Data ──────────────────────────────────────────────────────────────────
  collections: AppCollection[];
  environments: AppEnvironment[];
  activeEnvironmentId: string | null;
  databases: DatabaseConnection[];
  activeDatabaseId: string | null;
  mongoQueryState: MongoQueryState;
  consoleLogs: ConsoleEntry[];
  tabs: RequestTab[];
  activeTabId: string | null;
  activeRequest: ActiveRequest | null;
  response: RequestResponse | null;
  isLoading: boolean;
  view: AppView;
  runnerResults: RunnerIteration[] | null;
  isRunning: boolean;
  collectionVariables: Record<string, Record<string, string>>;
  globalVariables: Record<string, string>;
  globalVariableMeta?: Record<string, GlobalVariableMeta>;
  cookieJar: CookieJar;
  mockCollections: MockCollection[];
  mockRoutes: MockRoute[];
  mockServerRunning: boolean;
  mockPort: number;
  /** Named JSON response schemas of the active workspace (unique names, case-insensitive). */
  responseSchemas: ResponseSchema[];
  /** The flows of the active workspace, as they are stored. */
  flows: ApilixFlow[];
  /** How the runner treats schema violations (UI default: warn). */
  schemaRunMode: SchemaRunMode;
  runnerPreselection: { collectionId: string; requestIds: string[] } | null;
  captureEntries: CaptureEntry[];
  captureRunning: boolean;
  captureViewState: CaptureViewState;
  captureGeneration: number;
  settings: AppSettings;
  requestHistory: HistoryRequest[];
  recentRuns: SavedRunnerRun[];
  savedRuns: SavedRunnerRun[];
  /** Compact history of finished runs (mode `full` only), newest first. */
  runHistory: RunHistoryEntry[];
  runnerLoadedRun: SavedRunnerRun | null;
  /** A run whose failed requests the Runner panel must run again (set from the side panel). */
  runnerRerunRequest: SavedRunnerRun | null;
  /** Run to make a schedule from, until the Schedules page opens its form. */
  runToSchedule: SavedRunnerRun | null;
  /** Flow to make a schedule from, or one of its schedules to show, until the Schedules page does. */
  flowToSchedule: { flowId: string; scheduleId?: string } | null;
  terminalSession: TerminalSessionState;
  // ── AI ───────────────────────────────────────────────────────────────────
  ai: AiState;
}

export interface RequestTab {
  id: string;
  collectionId: string;
  item: CollectionItem;
  response: RequestResponse | null;
  isLoading: boolean;
  isPreview?: boolean;
  /** True when the tab was opened via OPEN_HISTORY_SNAPSHOT; cleared after a save. */
  fromHistory?: boolean;
  /** Bumped when an agent change rewrote this request: the editor drops its clean cached copy. */
  agentRev?: number;
  /** Bumped when imported scripts of this request were enabled: the editor takes them over. */
  scriptsRev?: number;
}

export interface ConsoleEntry {
  id: string;
  timestamp: number;
  /** Request tab that produced the entry (lets the console offer "Fix with AI" on that tab's script). */
  tabId?: string;
  method: string;
  url: string;
  requestHeaders: Array<{ key: string; value: string }>;
  requestBody?: string;
  scriptLogs?: ScriptLog[];
  response: RequestResponse | null;
  /** Run by an agent through the MCP server (--app): masked, without headers or body. */
  source?: 'agent';
}

export type AppAction =
  | { type: 'ADD_COLLECTION'; payload: AppCollection }
  | { type: 'APPROVE_SCRIPTS'; payload: { collectionId: string } }
  | { type: 'APPROVE_MOCK_SCRIPTS' }
  | { type: 'APPROVE_FLOW_SCRIPTS'; payload: string[] }
  | { type: 'REMOVE_COLLECTION'; payload: string }
  | { type: 'CLEAR_WORKSPACE_COLLECTIONS' }
  | { type: 'ADD_ENVIRONMENT'; payload: AppEnvironment }
  | { type: 'REMOVE_ENVIRONMENT'; payload: string }
  | { type: 'UPDATE_ENVIRONMENT'; payload: AppEnvironment }
  | { type: 'SET_ACTIVE_ENV'; payload: string | null }
  | { type: 'SET_DATABASES'; payload: DatabaseConnection[] }
  | { type: 'ADD_DATABASE'; payload: DatabaseConnection }
  | { type: 'UPDATE_DATABASE'; payload: DatabaseConnection }
  | { type: 'REMOVE_DATABASE'; payload: string }
  | { type: 'SET_ACTIVE_DATABASE'; payload: string | null }
  | { type: 'SET_DATABASE_TEST_RESULT'; payload: { databaseId: string; status: 'success' | 'failed'; error?: string } }
  | { type: 'SET_MONGO_COLLECTIONS'; payload: MongoCollection[] }
  | { type: 'OPEN_MONGO_QUERY_TAB'; payload: Omit<MongoQueryTab, 'id'> }
  | { type: 'CLOSE_MONGO_QUERY_TAB'; payload: string }
  | { type: 'SET_ACTIVE_MONGO_QUERY_TAB'; payload: string }
  | { type: 'UPDATE_MONGO_QUERY_TAB'; payload: MongoQueryTab }
  | { type: 'SET_MONGO_QUERY_RESULT'; payload: { tabId: string; result: MongoQueryResult } }
  | { type: 'SET_MONGO_QUERY_LOADING'; payload: { tabId: string; loading: boolean } }
  | { type: 'ADD_MONGO_QUERY_HISTORY'; payload: { tabId: string; query: string } }
  | { type: 'SET_ACTIVE_REQUEST'; payload: ActiveRequest | null }
  | { type: 'SET_RESPONSE'; payload: RequestResponse | null }
  | { type: 'SET_LOADING'; payload: boolean }
  | { type: 'SET_VIEW'; payload: AppView }
  | { type: 'SET_RUNNER_RESULTS'; payload: RunnerIteration[] | null }
  | { type: 'SET_RUNNING'; payload: boolean }
  | { type: 'UPDATE_COLLECTION_VARS'; payload: { collectionId: string; vars: Record<string, string>; /** Names to delete (a script unset them). */ removed?: string[] } }
  | { type: 'UPDATE_GLOBAL_VARS'; payload: Record<string, string>; removed?: string[] }
  | { type: 'SET_GLOBAL_VARS'; payload: Record<string, string> }
  | { type: 'SET_GLOBAL_VARS_WITH_META'; payload: { values: Record<string, string>; meta: Record<string, GlobalVariableMeta> } }
  | { type: 'UPDATE_ACTIVE_ENV_VARS'; payload: Record<string, string>; removed?: string[]; /** Default: the active one. */ environmentId?: string }
  | { type: 'UPDATE_COLLECTION'; payload: AppCollection }
  /** `workspaceId`: where it comes from, when it can end after the user went to another workspace; left out there. */
  | { type: 'ADD_CONSOLE_LOG'; payload: ConsoleEntry; workspaceId?: string }
  | { type: 'CLEAR_CONSOLE_LOGS' }
  | { type: 'OPEN_TAB'; payload: { collectionId: string; item: CollectionItem; response?: RequestResponse | null } }
  | { type: 'OPEN_HISTORY_SNAPSHOT'; payload: { collectionId: string; item: CollectionItem } }
  | { type: 'CLOSE_TAB'; payload: string }
  | { type: 'SET_ACTIVE_TAB'; payload: string }
  | { type: 'SET_TAB_RESPONSE'; payload: { tabId: string; response: RequestResponse | null } }
  | { type: 'SET_TAB_LOADING'; payload: { tabId: string; loading: boolean } }
  | { type: 'UPDATE_TAB_ITEM'; payload: { tabId: string; item: CollectionItem } }
  | { type: 'UPDATE_TAB'; payload: { tabId: string; collectionId: string; item: CollectionItem } }
  | { type: 'PREVIEW_TAB'; payload: { collectionId: string; item: CollectionItem } }
  | { type: 'PROMOTE_TAB'; payload: string }
  | { type: 'CLOSE_PREVIEW_TAB' }
  | { type: 'OPEN_BLANK_TAB' }
  | { type: 'OPEN_WHATS_NEW'; payload: { since: string | null } }
  | { type: 'ACTIVATE_WHATS_NEW' }
  | { type: 'LEAVE_WHATS_NEW' }
  | { type: 'CLOSE_WHATS_NEW' }
  | { type: 'DUPLICATE_TAB'; payload: string }
  | { type: 'REORDER_TABS'; payload: string[] }
  | { type: 'REORDER_COLLECTIONS'; payload: string[] }
  | { type: 'UPSERT_DOMAIN_COOKIES'; payload: { domain: string; cookies: Cookie[] } }
  | { type: 'DELETE_COOKIE'; payload: { domain: string; name: string } }
  | { type: 'CLEAR_DOMAIN_COOKIES'; payload: string }
  | { type: 'SET_COOKIE_JAR'; payload: CookieJar }
  | { type: 'FLOW_ADD'; payload: ApilixFlow }
  | { type: 'FLOW_UPDATE'; payload: { id: string; patch: Partial<Omit<ApilixFlow, 'id'>> } }
  | { type: 'FLOW_DELETE'; payload: string }
  | { type: 'SCHEMA_ADD'; payload: ResponseSchema }
  | { type: 'SCHEMA_UPDATE'; payload: { id: string; patch: Partial<Pick<ResponseSchema, 'name' | 'description' | 'schema'>> } }
  | { type: 'SCHEMA_DELETE'; payload: string }
  | { type: 'SCHEMA_SET_ALL'; payload: ResponseSchema[] }
  | { type: 'REQUEST_SET_SCHEMA_LINKS'; payload: { collectionId: string; requestId: string; links: ResponseSchemaLink[] } }
  /** Replace the OAuth tokens the server renewed, wherever the old ones are written. */
  | { type: 'SAVE_RENEWED_TOKENS'; payload: Array<{ from: OAuth2Config; tokens: { accessToken: string; refreshToken: string; expiresAt: number; tokensAt: number } }> }
  /** Replace the tags of a request or folder (`item.apilix.tags`), in the collection and in open tabs. */
  | { type: 'SET_ITEM_TAGS'; payload: { collectionId: string; itemId: string; tags: string[] } }
  /** Replace the declarative assertions of a request (`item.apilix.assertions`), in the collection and in open tabs. */
  | { type: 'SET_ITEM_ASSERTIONS'; payload: { collectionId: string; itemId: string; assertions: DeclarativeAssertion[] } }
  | { type: 'SET_SCHEMA_RUN_MODE'; payload: SchemaRunMode }
  | { type: 'ADD_MOCK_COLLECTION'; payload: MockCollection }
  | { type: 'UPDATE_MOCK_COLLECTION'; payload: MockCollection }
  | { type: 'DELETE_MOCK_COLLECTION'; payload: string }
  | { type: 'ADD_MOCK_ROUTE'; payload: MockRoute }
  | { type: 'UPDATE_MOCK_ROUTE'; payload: MockRoute }
  | { type: 'DELETE_MOCK_ROUTE'; payload: string }
  | { type: 'REORDER_MOCK_ROUTES'; payload: string[] }
  | { type: 'SET_MOCK_ROUTES'; payload: MockRoute[] }
  | { type: 'SET_MOCK_SERVER_RUNNING'; payload: boolean }
  | { type: 'SET_MOCK_PORT'; payload: number }
  | { type: 'SET_RUNNER_PRESELECTION'; payload: { collectionId: string; requestIds: string[] } | null }
  // ── Workspace actions ────────────────────────────────────────────────────
  | { type: 'HYDRATE_WORKSPACE'; payload: WorkspaceData & { workspaces: Workspace[]; activeWorkspaceId: string } }
  | { type: 'SET_STORAGE_READY'; payload: boolean }
  | { type: 'CREATE_WORKSPACE'; payload: Workspace }
  | { type: 'SWITCH_WORKSPACE'; payload: { workspace: Workspace; data: WorkspaceData } }
  | { type: 'RENAME_WORKSPACE'; payload: { id: string; name: string } }
  | { type: 'SET_WORKSPACE_COLOR'; payload: { id: string; color: string } }
  | { type: 'DELETE_WORKSPACE'; payload: { id: string; fallbackId: string } }
  | { type: 'DUPLICATE_WORKSPACE'; payload: { workspace: Workspace; data: WorkspaceData } }
  | { type: 'SET_SYNC_STATUS'; payload: { workspaceId: string; status: 'idle' | 'syncing' | 'error' } }
  | { type: 'BUMP_SYNC_CONFIG_VERSION' }
  | { type: 'RESTORE_SNAPSHOT'; payload: WorkspaceData }
  | { type: 'APPLY_AGENT_CHANGES'; payload: WorkspaceData }
  | { type: 'ADD_WORKSPACE_ENTRY'; payload: Workspace }
  // ── CDP Capture actions ──────────────────────────────────────────────────
  | { type: 'CAPTURE_ADD_ENTRY'; payload: { entry: CaptureEntry; generation: number } }
  | { type: 'CAPTURE_UPDATE_ENTRY'; payload: { entry: Partial<CaptureEntry> & { id: string }; generation?: number } }
  | { type: 'CAPTURE_CLEAR' }
  | { type: 'SET_CAPTURE_RUNNING'; payload: boolean }
  | { type: 'SET_CAPTURE_VIEW_STATE'; payload: Partial<CaptureViewState> }
  // ── Settings actions ──────────────────────────────────────────────────────────────────
  | { type: 'SET_SETTINGS'; payload: AppSettings }
  | { type: 'UPDATE_SETTINGS'; payload: Partial<AppSettings> }
  // ── AI actions (never carry the API key) ──────────────────────────────────────────────
  | { type: 'AI_SET_SETTINGS'; payload: Partial<Omit<AiSettings, 'features'>> & { features?: Partial<Record<AiFeatureKey, boolean>> } }
  | { type: 'AI_SET_KEY_STATUS'; payload: AiKeyStatus }
  | { type: 'AI_REQUEST_START'; payload: AiRequestKey }
  | { type: 'AI_REQUEST_DONE'; payload: AiRequestKey }
  | { type: 'AI_REQUEST_FAIL'; payload: { feature: AiRequestKey; code: string; message: string } }
  | { type: 'AI_CLEAR_ERROR' }
  // ── Request history actions ───────────────────────────────────────────────────────────
  | { type: 'ADD_REQUEST_HISTORY'; payload: HistoryRequest }
  | { type: 'CLEAR_REQUEST_HISTORY' }
  | { type: 'SET_REQUEST_HISTORY'; payload: HistoryRequest[] }
  | { type: 'CLEAR_TAB_HISTORY_FLAG'; payload: string }
  // ── Runner run history actions ───────────────────────────────────────────────
  | { type: 'ADD_RECENT_RUN'; payload: SavedRunnerRun }
  | { type: 'SET_RECENT_RUNS'; payload: SavedRunnerRun[] }
  | { type: 'SET_RUN_HISTORY'; payload: RunHistoryEntry[] }
  | { type: 'SAVE_RUNNER_RUN'; payload: SavedRunnerRun }
  | { type: 'UPDATE_SAVED_RUN'; payload: SavedRunnerRun }
  | { type: 'DELETE_SAVED_RUN'; payload: string }
  | { type: 'SET_SAVED_RUNS'; payload: SavedRunnerRun[] }
  | { type: 'LOAD_RUNNER_RUN'; payload: SavedRunnerRun }
  | { type: 'CLEAR_LOADED_RUNNER_RUN' }
  | { type: 'SCHEDULE_RUN'; payload: SavedRunnerRun }
  | { type: 'CLEAR_SCHEDULE_RUN' }
  | { type: 'SCHEDULE_FLOW'; payload: { flowId: string; scheduleId?: string } }
  | { type: 'CLEAR_SCHEDULE_FLOW' }
  | { type: 'RERUN_FAILED_REQUESTS'; payload: SavedRunnerRun }
  | { type: 'CLEAR_RERUN_REQUEST' }
  // ── Tab session actions ──────────────────────────────────────────────────
  | { type: 'RESTORE_TAB_SESSION'; payload: { tabs: Array<{ id: string; collectionId: string; itemId: string }>; activeTabId: string | null } }
  // ── Terminal ──────────────────────────────────────────────────────────────
  | { type: 'TERMINAL_SESSION_STARTED'; payload: { sessionId: string; pid: number; cwd: string; shell: string } }
  | { type: 'TERMINAL_SESSION_ENDED'; payload: { exitCode: number | null } };
