/**
 * The allow list of domains of each collection. It lives in the app settings (never in the collection, so an imported
 * file cannot fill its own list). The engine enforces it; here it is read, filled and seeded.
 */
import { hostOf, normalizePattern } from '@apilix/core/domain-allowlist';
import { resolveVariables } from '@apilix/core/variable-resolver';
import type { AppCollection, AppEnvironment, AppSettings, CollectionItem } from '../types';

type DomainSettings = Pick<AppSettings, 'checkDomains' | 'allowedDomains'>;

/** What a run of this collection sends to the engine: undefined means no check. */
export function allowedDomainsFor(settings: DomainSettings | undefined, collectionId: string | undefined): string[] | undefined {
  if (!settings || settings.checkDomains === false || !collectionId) return undefined;
  return settings.allowedDomains?.[collectionId] ?? [];
}

/** `current` plus the valid entries of `added`, without repeats. */
export function mergeDomains(current: readonly string[], added: readonly string[]): string[] {
  const out = new Set(current);
  for (const entry of added) {
    const pattern = normalizePattern(entry);
    if (pattern) out.add(pattern);
  }
  return [...out];
}

/**
 * The domains written in a collection: its request and token URLs, resolved with each set of variables, and the
 * variables of the collection that are URLs. Used once, for the collections that were there before the check.
 */
export function collectionDomains(collection: AppCollection, environments: AppEnvironment[], globals: Record<string, string>,
  collectionVariables: Record<string, string> = {}): string[] {
  const own = Object.fromEntries((collection.variable ?? []).filter(v => !v.disabled && v.key).map(v => [v.key, v.value]));
  const scopes = [undefined, ...environments].map(env => ({
    // the engine's order: the environment wins over the collection's values, which win over the globals
    ...own, ...globals, ...collectionVariables,
    ...Object.fromEntries((env?.values ?? []).filter(v => v.enabled !== false).map(v => [v.key, v.value])),
  }));
  const urls = new Set<string>();
  const addAuth = (auth: unknown) => {
    const tokenUrl = (auth as { oauth2?: { tokenUrl?: string } } | undefined)?.oauth2?.tokenUrl;
    if (tokenUrl) urls.add(tokenUrl);
  };
  const walk = (items: CollectionItem[]) => {
    for (const item of items) {
      if (item.item) walk(item.item);
      const url = item.request?.url;
      const parts = url as unknown as { protocol?: string; host?: string | string[] } | undefined;
      const raw = typeof url === 'string' ? url : url?.raw
        || (parts?.host ? `${(parts.protocol || 'https').replace('://', '')}://${Array.isArray(parts.host) ? parts.host.join('.') : parts.host}` : undefined);
      if (raw) urls.add(raw);
      addAuth(item.request?.auth);
      addAuth((item as { auth?: unknown }).auth);
    }
  };
  addAuth(collection.auth);
  walk(collection.item);
  for (const value of Object.values({ ...own, ...collectionVariables })) if (/^https?:\/\//i.test(String(value))) urls.add(String(value));

  const found: string[] = [];
  for (const url of urls) {
    for (const scope of scopes) {
      const resolved = String(resolveVariables(url, scope));
      const target = hostOf(resolved); // null when a variable is left in the host
      if (target) found.push(target.port ? `${target.host}:${target.port}` : target.host);
    }
  }
  return mergeDomains([], found);
}
