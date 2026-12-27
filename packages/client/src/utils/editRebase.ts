/**
 * An editor with unsaved edits whose request changed underneath (a sync): each field the user did not touch takes the
 * new value, the edited ones stay. Without this, saving would write the old untouched fields back over the change.
 */
export function rebaseEdit<T extends object>(edit: T, before: T, after: T): T {
  const next = { ...edit };
  for (const key of Object.keys(after) as Array<keyof T>) {
    if (JSON.stringify(edit[key]) === JSON.stringify(before[key])) next[key] = after[key];
  }
  return next;
}
