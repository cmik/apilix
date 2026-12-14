import { entryToCollectionItem, withoutBrowserHeaders } from './captureConvert';
import { applyVariables, type Candidate } from './captureVariables';
import { schemaGroups, withCapturedAssertions } from './captureEnrich';
import { uniqueSchemaName, withSchemaLinks } from './responseSchemas';
import type { CaptureEntry, CollectionItem, ResponseSchema } from '../types';

export interface ImportOptions {
  candidates: Candidate[];
  /** Remove the headers a browser adds on its own (User-Agent, Accept-*, Sec-*, Referer, Origin…). */
  dropBrowserHeaders?: boolean;
  /** Add declarative assertions built from each captured response. */
  assertions: boolean;
  /** Add (and link) a response schema inferred from the captured responses. */
  schemas: boolean;
  /** Infer a JSON Schema from sample bodies (the server does this). */
  infer: (bodies: string[]) => Promise<Record<string, unknown>>;
  newId: () => string;
  /** Schemas that already exist, to keep new names unique. */
  existingSchemas: ResponseSchema[];
}

export interface ImportResult {
  items: CollectionItem[];
  envValues: Array<{ key: string; value: string; secret: boolean }>;
  captured: string[];
  newSchemas: ResponseSchema[];
  assertionCount: number;
  warnings: string[];
}

/** Convert the selected entries into requests, with the chosen variables, assertions and schemas. */
export async function buildImport(entries: CaptureEntry[], opts: ImportOptions): Promise<ImportResult> {
  const converted = entries.map(e => {
    const item = entryToCollectionItem(e, opts.newId());
    return opts.dropBrowserHeaders ? withoutBrowserHeaders(item) : item;
  });
  const applied = applyVariables(entries, converted, opts.candidates);
  let items = applied.items;
  const warnings: string[] = [];
  let assertionCount = 0;

  if (opts.assertions) {
    items = items.map((item, i) => {
      const next = withCapturedAssertions(item, entries[i]);
      assertionCount += next.apilix?.assertions?.length ?? 0;
      return next;
    });
  }

  const newSchemas: ResponseSchema[] = [];
  if (opts.schemas) {
    const position = new Map(entries.map((e, i) => [e.id, i]));
    for (const group of schemaGroups(entries)) {
      let schema: Record<string, unknown>;
      try { schema = await opts.infer(group.bodies); } catch (e) {
        warnings.push(`No schema for ${group.name}: ${(e as Error).message}`);
        continue;
      }
      const name = uniqueSchemaName([...opts.existingSchemas, ...newSchemas], group.name);
      const created: ResponseSchema = { id: opts.newId(), name, description: `Inferred from ${group.bodies.length} captured response${group.bodies.length === 1 ? '' : 's'}`, schema, version: 1, source: 'inferred' };
      newSchemas.push(created);
      for (const id of group.entryIds) {
        const i = position.get(id);
        if (i !== undefined) items[i] = withSchemaLinks(items[i], [{ schemaId: created.id, match: String(group.status) }]);
      }
    }
  }
  return { items, envValues: applied.envValues, captured: applied.captured, newSchemas, assertionCount, warnings };
}
