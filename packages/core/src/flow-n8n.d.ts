import type { FlowPackage } from './flow-package';

/** `todo`: not converted, or to fill in; `check`: does not work quite the same way. `block` is empty for the whole workflow. */
export interface N8nNote { block: string; text: string; kind: 'todo' | 'check' }

/** @throws {Error} with a message for the user */
export function flowToN8n(file: Pick<FlowPackage, 'flow' | 'flows' | 'collections'>, options?: { otherVariables?: Iterable<string>; settings?: { timeout?: number; followRedirects?: boolean; sslVerification?: boolean; leftOut?: string[]; checkDomains?: boolean } }): { workflow: Record<string, unknown>; notes: N8nNote[] };
