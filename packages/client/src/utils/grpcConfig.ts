import type { GrpcRequestConfig } from '../types';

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
