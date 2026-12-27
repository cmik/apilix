import type { AppState, DatabaseConnection } from '../types';

/** Engines the agent may query: the ones where read-only can be asked of the database itself. */
export const AGENT_QUERY_ENGINES = ['postgres', 'mysql', 'sqlite'];

/** Everything that decides where a query goes and as whom. Kept in memory only, never sent anywhere. */
export function connectionFingerprint(c: DatabaseConnection): string {
  const r = c as unknown as Record<string, unknown>;
  return JSON.stringify(['type', 'host', 'port', 'database', 'username', 'password', 'connectionUri', 'filePath', 'ssl', 'sslMode', 'sslRejectUnauthorized', 'sslCAPath', 'sslCert', 'allowPublicKeyRetrieval'].map((k) => r[k] ?? null));
}

/** One line for the approval window: where the connection points, never a credential. */
export function describeConnection(c: DatabaseConnection): string {
  const r = c as unknown as Record<string, unknown>;
  const where = c.type === 'sqlite' ? String(r.filePath ?? '') : `${String(r.host ?? '')}${r.port ? `:${String(r.port)}` : ''}${r.database ? `/${String(r.database)}` : ''}`;
  const who = c.type === 'sqlite' || !r.username ? '' : ` as ${String(r.username)}`;
  return `"${c.name}" (${c.type}) ${where}${who}`;
}

/** Variables a connection template can use, as the Databases panel builds them: globals, then the active environment. */
export function databaseVariables(s: Pick<AppState, 'globalVariables' | 'environments' | 'activeEnvironmentId'>): Record<string, string> {
  const vars: Record<string, string> = { ...s.globalVariables };
  const env = s.environments.find((e) => (e._id ?? e.id) === s.activeEnvironmentId);
  for (const v of env?.values ?? []) if (v.enabled) vars[v.key] = v.value;
  return vars;
}
