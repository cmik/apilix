/**
 * An editor with unsaved edits whose request changed underneath (a sync): what the user did not touch takes the new
 * value, what they edited stays. Without this, saving would write the old untouched fields back over the change.
 */
type Fields = Record<string, unknown>;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Fields that only make sense together: editing one keeps all of them. */
const groupOf = (key: string): string => {
  if (key === 'url' || key === 'queryParams' || key === 'pathParams') return 'url';
  if (key.startsWith('auth')) return 'auth';
  if (key.startsWith('body')) return 'body';
  return key;
};

const parsed = (text: unknown): Fields | null => {
  try {
    const value = JSON.parse(String(text));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null; // being typed: not valid JSON yet
  }
};

function rebaseFields(edit: Fields, before: Fields, after: Fields, group: (key: string) => string): Fields {
  const next = { ...edit };
  const keys = Object.keys({ ...before, ...after });
  const edited = new Set(keys.filter((k) => !same(edit[k], before[k])).map(group));
  for (const key of keys) {
    if (edited.has(group(key))) continue;
    if (key in after) next[key] = after[key];
    else delete next[key];
  }
  return next;
}

export function rebaseEdit<T extends { method: string; bodyRaw: string }>(edit: T, before: T, after: T): T {
  const next = rebaseFields(edit as Fields, before as Fields, after as Fields, groupOf) as T;
  // the MongoDB editor holds its whole configuration, script included, as one text
  if ([edit, before, after].every((e) => e.method === 'MONGO') && !same(edit.bodyRaw, before.bodyRaw)) {
    const [mine, was, now] = [edit, before, after].map((e) => parsed(e.bodyRaw));
    if (mine && was && now) next.bodyRaw = JSON.stringify(rebaseFields(mine, was, now, (k) => (/script$|^apilixPending/i.test(k) ? 'script' : k)), null, 2);
  }
  return next;
}
