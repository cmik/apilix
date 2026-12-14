export function xmlToObject(text: string): { ok: true; data: unknown } | { ok: false; error: string };
export function looksLikeXml(text: unknown): boolean;
export const MAX_CHARS: number;
export function widenInferredSchema(schema: unknown): unknown;
