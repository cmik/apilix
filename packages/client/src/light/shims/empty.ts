// `node:worker_threads` (schema-guard falls back to checking in process) and `node:path` (only used by the thread path).
export const join = (...parts: string[]) => parts.join('/');
export default { join };
