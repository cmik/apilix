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
export function buildMockRoutes(spec: unknown, opts?: { includeErrors?: boolean; useServerPath?: boolean; maxRoutes?: number }): { routes: MockRouteDraft[]; warnings: string[]; truncated: boolean };
export function toMockPath(path: string): string;
export const MAX_ROUTES: number;
