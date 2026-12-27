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

function rebaseFields(edit: Fields, before: Fields, after: Fields, group: (key: string) => string, touched: (key: string) => boolean): Fields {
  const next = { ...edit };
  const keys = Object.keys({ ...before, ...after });
  const edited = new Set(keys.filter(touched).map(group));
  for (const key of keys) {
    if (edited.has(group(key))) continue;
    if (key in after) next[key] = after[key];
    else delete next[key];
  }
  return next;
}

type Edit = { method: string; bodyRaw: string; bodyFile?: unknown };

interface Options<T> {
  /** The state as a save would give it back: the editor keeps leftovers (the raw body after a switch to a form...). */
  saved?: (edit: T) => T;
  /** 'http', or the type whose whole configuration sits in `bodyRaw`. */
  kindOf?: (method: string) => string;
}

export function rebaseEdit<T extends Edit>(edit: T, before: T, after: T, { saved = (e) => e, kindOf = () => 'http' }: Options<T> = {}): T {
  const [mine, was] = [saved(edit) as Fields, saved(before) as Fields];
  // a request that became another type is taken whole: its old body means nothing there
  const converted = kindOf(before.method) !== kindOf(after.method);
  const touched = (key: string) => (converted && (key === 'method' || ['body', 'url'].includes(groupOf(key))) ? false
    : key === 'bodyFile' ? edit.bodyFile !== before.bodyFile
    : key === 'bodyRaw' && kindOf(edit.method) !== 'http' ? edit.bodyRaw !== before.bodyRaw // maybe half typed, which a save would replace
    : !same(mine[key], was[key]));
  const next = rebaseFields(edit as Fields, before as Fields, after as Fields, groupOf, touched) as T;
  // the MongoDB editor holds its whole configuration, script included, as one text
  if ([edit, before, after].every((e) => e.method === 'MONGO') && !same(edit.bodyRaw, before.bodyRaw)) {
    const [a, b, c] = [edit, before, after].map((e) => parsed(e.bodyRaw));
    // the scripts waiting for a review are never edited here: always the ones the sync left
    if (a && b && c) next.bodyRaw = JSON.stringify(rebaseFields(a, b, c, (k) => k, (k) => !k.startsWith('apilixPending') && !same(a[k], b[k])), null, 2);
  }
  return next;
}
