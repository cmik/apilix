import type { CaptureRule } from '../types';

const MAX_RULES = 100;
const MAX_KEY = 80;
const VAR_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** The one rule for a variable name, shared by the review window and the saved rules. */
export function isValidVariableName(name: string): boolean {
  return VAR_RE.test(name);
}
const WHERES = new Set(['any', 'header', 'query', 'body', 'path']);

/** Case-insensitive match with `*` as a wildcard. Iterative, linear in practice, no regular expression. */
export function globMatch(pattern: string, text: string): boolean {
  const p = pattern.toLowerCase().slice(0, MAX_KEY);
  const t = text.toLowerCase().slice(0, 200);
  let pi = 0, ti = 0, star = -1, mark = 0;
  while (ti < t.length) {
    if (pi < p.length && p[pi] === '*') { star = pi++; mark = ti; }
    else if (pi < p.length && p[pi] === t[ti]) { pi++; ti++; }
    else if (star >= 0) { pi = star + 1; ti = ++mark; }
    else return false;
  }
  while (pi < p.length && p[pi] === '*') pi++;
  return pi === p.length;
}

/** Rules read from settings: anything malformed is dropped. */
export function sanitizeRules(raw: unknown): CaptureRule[] {
  if (!Array.isArray(raw)) return [];
  const out: CaptureRule[] = [];
  for (const r of raw.slice(0, MAX_RULES)) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const key = typeof o.key === 'string' ? o.key.trim().slice(0, MAX_KEY) : '';
    if (!key || key.replace(/\*/g, '') === '') continue;
    if (typeof o.variable !== 'string' || !VAR_RE.test(o.variable)) continue;
    out.push({
      id: typeof o.id === 'string' && o.id ? o.id.slice(0, 40) : `r${out.length}`,
      where: typeof o.where === 'string' && WHERES.has(o.where) ? (o.where as CaptureRule['where']) : 'any',
      key, variable: o.variable, secret: o.secret === true, enabled: o.enabled !== false,
    });
  }
  return out;
}

export function describeRule(r: CaptureRule): string {
  const where = r.where === 'any' ? 'any field' : r.where === 'query' ? 'query parameter' : r.where === 'path' ? 'path segment after' : r.where;
  return `${where} “${r.key}” → {{${r.variable}}}${r.secret ? ' (secret)' : ''}`;
}

export function sameRule(a: Pick<CaptureRule, 'where' | 'key'>, b: Pick<CaptureRule, 'where' | 'key'>): boolean {
  return a.where === b.where && a.key.toLowerCase() === b.key.toLowerCase();
}
