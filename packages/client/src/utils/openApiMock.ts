import { load as yamlLoad } from 'js-yaml';
import { buildMockRoutes } from '@apilix/core/openapi-mock';

export interface MockRouteDraft {
  enabled: boolean;
  method: string;
  path: string;
  statusCode: number;
  responseHeaders: Array<{ key: string; value: string }>;
  responseBody: string;
  delay: number;
  description: string;
}

export const MAX_OPENAPI_FILE_BYTES = 5 * 1024 * 1024;
const MAX_SPEC_CHARS = MAX_OPENAPI_FILE_BYTES;

export interface MockFromOpenApi {
  drafts: MockRouteDraft[];
  warnings: string[];
}

/**
 * Parse an OpenAPI / Swagger file (JSON or YAML) and build mock route drafts from it.
 * Throws an Error with a message fit for the user.
 */
export function mockRoutesFromSpecText(text: string, opts: { includeErrors: boolean }): MockFromOpenApi {
  if (text.length > MAX_SPEC_CHARS) throw new Error('This file is too large (5 MB at most).');
  let spec: unknown;
  try {
    spec = yamlLoad(text); // JSON is YAML
  } catch {
    throw new Error('The file is neither valid JSON nor valid YAML.');
  }
  const out = buildMockRoutes(spec, { includeErrors: opts.includeErrors });
  if (out.routes.length === 0) throw new Error(out.warnings[0] ?? 'No operation found in this specification.');
  return { drafts: out.routes, warnings: out.warnings };
}
