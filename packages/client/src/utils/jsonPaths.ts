const MAX_PATHS = 100;
const MAX_DEPTH = 6;
const MAX_BODY = 2_000_000;

/** The fields of a JSON body as paths ("data.items[0].id"), nearest the root first; only the lists when `listsOnly`. */
export function jsonPaths(body: string | undefined, listsOnly = false): string[] {
  if (!body || body.length > MAX_BODY) return [];
  let root: unknown;
  try { root = JSON.parse(body); } catch { return []; }
  const out: string[] = [];
  let level: Array<{ value: unknown; path: string }> = [{ value: root, path: '' }];
  for (let depth = 0; depth <= MAX_DEPTH && level.length > 0 && out.length < MAX_PATHS; depth++) {
    const next: typeof level = [];
    for (const { value, path } of level) {
      if (out.length >= MAX_PATHS) break;
      if (listsOnly ? Array.isArray(value) : path !== '') out.push(path || '$');
      if (Array.isArray(value)) { if (value.length > 0) next.push({ value: value[0], path: `${path || '$'}[0]` }); } else if (value && typeof value === 'object') {
        // names with a dot, a space or a quote would need another way to write the path
        for (const key of Object.keys(value).slice(0, MAX_PATHS)) if (/^[A-Za-z_][\w-]*$/.test(key)) next.push({ value: (value as Record<string, unknown>)[key], path: path ? `${path}.${key}` : key });
      }
    }
    level = next.slice(0, 1000);
  }
  return out;
}
