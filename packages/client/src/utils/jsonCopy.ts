export type JsonPath = (string | number)[];

/**
 * Text copied for "Copy value": strings are copied as-is (without quotes),
 * everything else as JSON (objects and arrays pretty-printed).
 */
export function formatValueForCopy(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  return JSON.stringify(value, null, 2) ?? String(value);
}

/** The object key a value belongs to, or null for the root and for array items. */
export function getFieldName(path: JsonPath): string | null {
  const last = path[path.length - 1];
  return typeof last === 'string' ? last : null;
}

/** Text copied for "Copy field and value": `"key": value` (value as JSON), or null when there is no field name. */
export function formatFieldForCopy(path: JsonPath, value: unknown): string | null {
  const name = getFieldName(path);
  if (name === null) return null;
  const json = value === undefined ? 'null' : (JSON.stringify(value, null, 2) ?? 'null');
  return `${JSON.stringify(name)}: ${json}`;
}
