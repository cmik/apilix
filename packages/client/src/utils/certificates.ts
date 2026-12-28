/** Certificate checks as the app settings say. The engine enforces them (core/tls-trust); here they are read and changed. */
import { isDomainAllowed, normalizePattern } from '@apilix/core/domain-allowlist';
import type { AppSettings } from '../types';

type TlsSettings = Pick<AppSettings, 'sslVerification' | 'tlsExceptions'>;

/** Is the certificate of this address accepted without being checked, because the user chose this server? */
export function isTlsException(url: string, settings: TlsSettings | undefined): boolean {
  return isDomainAllowed(url, settings?.tlsExceptions ?? []);
}

export function verifiesCertificate(url: string, settings: TlsSettings | undefined): boolean {
  return settings?.sslVerification !== false && !isTlsException(url, settings);
}

/** Servers separated by lines, spaces or commas; what is not one is left out. */
export function parseServerList(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).map(normalizePattern).filter((p): p is string => !!p))];
}

/**
 * Up to 1.0.0-beta.40 certificates were not checked by default, and that default was saved like a choice: a saved
 * `false` says nothing about what the user wants. The check is turned on once; what is chosen afterwards is kept.
 */
export function withTlsDefault(settings: AppSettings): AppSettings {
  return settings.tlsChoiceKnown ? settings : { ...settings, sslVerification: true, tlsChoiceKnown: true };
}
