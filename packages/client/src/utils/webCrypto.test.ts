// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { SECURE_CONTEXT_MESSAGE, requireSubtle, sha256, sha256Sync } from './webCrypto';
import { generatePKCEChallenge } from './oauth';
import { revisionOf } from './mcpBridge';
import { deriveKey, encryptWorkspaceData, verifyIntegrityHash } from './syncExportUtils';

afterEach(() => vi.unstubAllGlobals());
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
// Plain http from another device: getRandomValues exists, subtle does not.
const noSubtle = () => vi.stubGlobal('crypto', { getRandomValues: (a: Uint8Array) => a });

describe('sha256Sync', () => {
  it('matches the standard test vectors', () => {
    expect(hex(sha256Sync(new Uint8Array()))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(hex(sha256Sync(new TextEncoder().encode('abc')))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(hex(sha256Sync(new TextEncoder().encode('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')))).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
  });

  it('matches node for every length around the block boundaries and for random data', () => {
    for (const n of [0, 1, 54, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 100000]) {
      const data = new Uint8Array(randomBytes(n));
      expect(hex(sha256Sync(data))).toBe(createHash('sha256').update(data).digest('hex'));
    }
  });

  it('sha256 uses the plain implementation when there is no crypto.subtle', async () => {
    noSubtle();
    expect(hex(await sha256(new TextEncoder().encode('abc')))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('PKCE on a page without crypto.subtle', () => {
  it('gives the RFC 7636 example challenge', async () => {
    noSubtle();
    expect(await generatePKCEChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });
});

describe('encrypted sync without crypto.subtle', () => {
  it('says what to do instead of a TypeError (or a false "wrong passphrase")', async () => {
    noSubtle();
    expect(() => requireSubtle()).toThrow(SECURE_CONTEXT_MESSAGE);
    await expect(deriveKey('pw', new Uint8Array(16))).rejects.toThrow(SECURE_CONTEXT_MESSAGE);
    await expect(encryptWorkspaceData({} as never, 'pw')).rejects.toThrow(SECURE_CONTEXT_MESSAGE);
    await expect(verifyIntegrityHash('full' as never, 'ws', 'pw', 'AAAA', 'AAAA')).rejects.toThrow(SECURE_CONTEXT_MESSAGE);
  });
});

describe('agent revision on a page without crypto.subtle', () => {
  it('is the same fingerprint as with Web Crypto', async () => {
    const ws = { collections: [{ name: 'a' }] } as never;
    const expected = createHash('sha256').update(JSON.stringify(ws)).digest('hex').slice(0, 16);
    noSubtle();
    expect(await revisionOf(ws)).toBe(expected);
  });
});
