export function hostOf(url: string): { host: string; port: string; effectivePort: string } | null;
export function normalizePattern(input: string): string | null;
export function isDomainAllowed(url: string, patterns: readonly string[]): boolean;
export function checkDomain(url: string, allowedDomains: readonly string[] | null | undefined, sink?: Set<string>): void;
export class DomainBlockedError extends Error { blockedHost: string }
