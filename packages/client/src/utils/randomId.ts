/**
 * RFC 4122 version 4 UUID that also works on a page served over plain http from another device (a phone opening the
 * dev server by its LAN address): there `crypto.randomUUID` does not exist (secure contexts only), while
 * `crypto.getRandomValues` does.
 * With no crypto at all (very old runtimes) the bytes come from Math.random: fine for local ids, not for secrets.
 * Do not call `crypto.randomUUID()` directly in the client: `randomId.noDirectCall.test.ts` fails if someone does.
 */
export function randomUUID(): string {
  const c = (typeof globalThis !== 'undefined' ? globalThis.crypto : undefined) as Crypto | undefined;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256); // very old runtimes: unique enough for local ids
  b[6] = (b[6] & 0x0f) | 0x40; // version 4
  b[8] = (b[8] & 0x3f) | 0x80; // variant 10xx
  const h = Array.from(b, x => x.toString(16).padStart(2, '0'));
  return `${h.slice(0, 4).join('')}-${h.slice(4, 6).join('')}-${h.slice(6, 8).join('')}-${h.slice(8, 10).join('')}-${h.slice(10).join('')}`;
}
