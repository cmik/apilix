import type { GrpcRequestConfig } from '../types';
import { resolveVariables } from './variableResolver';

export const GRPC_METHOD = 'GRPC';

export function defaultGrpcConfig(): GrpcRequestConfig {
  return {
    target: 'localhost:50051',
    tls: { mode: 'none' },
    proto: { source: '' },
    service: '',
    method: '',
    message: '{}',
    metadata: [],
  };
}

/** The config stored as JSON in the request body field; anything unreadable gives the default. */
export function parseGrpcConfig(text: string): GrpcRequestConfig {
  try {
    const parsed = JSON.parse(text || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const base = defaultGrpcConfig();
      return {
        ...base,
        ...parsed,
        proto: { ...base.proto, ...(parsed.proto && typeof parsed.proto === 'object' ? parsed.proto : {}) },
        tls: { ...base.tls, ...(parsed.tls && typeof parsed.tls === 'object' ? parsed.tls : {}) },
        metadata: Array.isArray(parsed.metadata) ? parsed.metadata : [],
      };
    }
  } catch { /* fall through */ }
  return defaultGrpcConfig();
}

export function stringifyGrpcConfig(cfg: GrpcRequestConfig): string {
  return JSON.stringify(cfg, null, 2);
}

/** The paths named by the `import "…";` lines of a .proto, scanned by hand (the text is untrusted). */
export function protoImportPaths(source: string): string[] {
  const out: string[] = [];
  for (const rawLine of source.split('\n')) {
    let line = rawLine.trim();
    if (!line.startsWith('import')) continue;
    line = line.slice('import'.length).trim();
    if (line.startsWith('public ')) line = line.slice(7).trim();
    else if (line.startsWith('weak ')) line = line.slice(5).trim();
    const quote = line[0];
    if (quote !== '"' && quote !== "'") continue;
    const end = line.indexOf(quote, 1);
    if (end > 1) out.push(line.slice(1, end));
    if (out.length >= 200) break;
  }
  return out;
}

const baseName = (p: string) => p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1);

/**
 * Match the files picked by the user to the import paths of the main .proto, by file name: the key is the path the
 * import statement uses, so relative paths and folders work. `google/protobuf/*.proto` is built in. Files of imports
 * (transitively) are matched too. Returns the imports map and the paths that no file answers.
 */
export function matchImports(mainSource: string, files: Array<{ name: string; text: string }>): { imports: Record<string, string>; missing: string[] } {
  const byName = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const f of files) {
    const n = baseName(f.name);
    if (byName.has(n) && byName.get(n) !== f.text) ambiguous.add(n);
    byName.set(n, f.text);
  }
  const imports: Record<string, string> = {};
  const missing: string[] = [];
  const queue = protoImportPaths(mainSource);
  const seen = new Set<string>();
  while (queue.length && seen.size < 50) {
    const path = queue.shift()!;
    if (seen.has(path)) continue;
    seen.add(path);
    if (path.startsWith('google/protobuf/')) continue;
    const text = byName.get(baseName(path));
    if (text === undefined) { missing.push(path); continue; }
    if (ambiguous.has(baseName(path))) { missing.push(`${path} (several different files are named ${baseName(path)})`); continue; }
    imports[path] = text;
    queue.push(...protoImportPaths(text));
  }
  return { imports, missing };
}

export interface GrpcMethodChoice { service: string; method: string; requestType: string; clientStreaming: boolean; serverStreaming: boolean }

const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * A `grpcurl` command for a gRPC request. Variables must already be resolved in `cfg`. The .proto is referenced by the
 * name of its main file (grpcurl reads files, so save the text of the Proto tab under that name, imports next to it).
 * Certificates are referenced by file name too: the PEM text is not put in the command.
 */
export interface GrpcurlOptions {
  /** the app verifies server certificates (the SSL verification setting); off adds -insecure */
  verifyCertificates?: boolean;
  /** deadline of the app (ms) when the request has none */
  defaultTimeoutMs?: number;
  /** headers the app adds as metadata (authorization…), the metadata of the request win */
  extraHeaders?: Array<{ key: string; value: string }>;
}

export function buildGrpcurl(cfg: GrpcRequestConfig, opts: GrpcurlOptions = {}): string {
  const parts: string[] = ['grpcurl'];
  const mode = cfg.tls?.mode ?? 'none';
  const target = cfg.target.trim();
  // an explicit mode wins over the scheme of the target, as in the app
  if (mode === 'none') parts.push('-plaintext');
  else {
    if (opts.verifyCertificates !== true) parts.push('-insecure');
    if (cfg.tls?.caCert) parts.push('-cacert', 'ca.pem');
    if (mode === 'mtls') parts.push('-cert', 'client.pem', '-key', 'client.key');
    if (cfg.tls?.servername) parts.push('-servername', shQuote(cfg.tls.servername));
  }
  if (cfg.proto.source.trim()) {
    parts.push('-import-path', '.', '-proto', shQuote(cfg.proto.name || 'service.proto'));
  }
  const headers = new Map<string, { key: string; value: string }>();
  for (const h of opts.extraHeaders ?? []) if (h.key.trim()) headers.set(h.key.trim().toLowerCase(), { key: h.key.trim(), value: h.value });
  for (const m of cfg.metadata ?? []) if (!m.disabled && m.key.trim()) headers.set(m.key.trim().toLowerCase(), { key: m.key.trim(), value: m.value });
  for (const h of headers.values()) parts.push('-H', shQuote(`${h.key}: ${h.value}`));
  const timeout = Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : (opts.defaultTimeoutMs ?? 0);
  if (timeout > 0) parts.push('-max-time', String(Math.max(1, Math.ceil(timeout / 1000))));
  // the message as typed (a JSON round-trip would change big integers)
  const message = cfg.message.trim();
  parts.push('-d', shQuote(message === '' ? '{}' : message));
  parts.push(shQuote(target.replace(/^grpcs?:\/\//, '')), shQuote(`${cfg.service.trim()}/${cfg.method.trim()}`));
  return parts.join(' ');
}

/** The config with {{variables}} resolved in the fields a command shows (target, message, metadata, names). */
export function resolveGrpcConfig(cfg: GrpcRequestConfig, vars: Record<string, string>): GrpcRequestConfig {
  const r = (s: string) => resolveVariables(String(s ?? ''), vars);
  return {
    ...cfg,
    target: r(cfg.target),
    service: r(cfg.service),
    method: r(cfg.method),
    message: r(typeof cfg.message === 'string' ? cfg.message : JSON.stringify(cfg.message ?? {})),
    metadata: (cfg.metadata ?? []).map(m => ({ ...m, key: r(m.key), value: r(m.value) })),
    tls: cfg.tls ? {
      ...cfg.tls,
      servername: cfg.tls.servername ? r(cfg.tls.servername) : cfg.tls.servername,
      caCert: cfg.tls.caCert ? r(cfg.tls.caCert) : cfg.tls.caCert,
      clientCert: cfg.tls.clientCert ? r(cfg.tls.clientCert) : cfg.tls.clientCert,
      clientKey: cfg.tls.clientKey ? r(cfg.tls.clientKey) : cfg.tls.clientKey,
      passphrase: cfg.tls.passphrase ? r(cfg.tls.passphrase) : cfg.tls.passphrase,
    } : cfg.tls,
    timeoutMs: cfg.timeoutMs === undefined ? undefined : r(String(cfg.timeoutMs)),
  };
}
