import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { WorkspaceData } from '../types';

// storageDriver accesses `window.electronAPI` at call time (not at import time),
// so we can stub `window` before invoking functions.  The functions under test
// (`encryptWorkspaceSecrets`, `decryptWorkspaceSecrets`, `encryptValue`,
// `decryptValue`) do NOT touch localStorage, so no localStorage stub is needed.

// Provide a minimal `window` global so that `eAPI()` doesn't throw a
// ReferenceError when running under the Vitest node environment.
vi.stubGlobal('window', { electronAPI: undefined });

import {
  encryptWorkspaceSecrets,
  decryptWorkspaceSecrets,
  encryptValue,
  decryptValue,
  countUndecryptableSecrets,
  deleteSnapshot,
  listSnapshotIds,
  readTabSession,
  writeTabSession,
  deleteTabSession,
} from './storageDriver';

// ─── Factories ────────────────────────────────────────────────────────────────

function makeData(overrides: Partial<WorkspaceData> = {}): WorkspaceData {
  return {
    collections: [],
    environments: [],
    activeEnvironmentId: null,
    collectionVariables: {},
    globalVariables: {},
    cookieJar: {},
    mockCollections: [],
    mockRoutes: [],
    mockPort: 3002,
    ...overrides,
  };
}

// ─── encryptValue / decryptValue — browser mode (no electronAPI) ─────────────

describe('encryptValue — browser mode', () => {
  beforeEach(() => {
    // Ensure no electronAPI is present
    (window as unknown as Record<string, unknown>).electronAPI = undefined;
  });

  it('returns the value unchanged when electronAPI is absent', async () => {
    const result = await encryptValue('my-secret');
    expect(result).toBe('my-secret');
  });

  it('returns an empty string unchanged', async () => {
    expect(await encryptValue('')).toBe('');
  });
});

describe('decryptValue — browser mode', () => {
  beforeEach(() => {
    (window as unknown as Record<string, unknown>).electronAPI = undefined;
  });

  it('returns the value unchanged when electronAPI is absent', async () => {
    const result = await decryptValue('some-blob');
    expect(result).toBe('some-blob');
  });
});

// ─── encryptValue / decryptValue — Electron mode ─────────────────────────────

describe('encryptValue — Electron mode', () => {
  afterEach(() => {
    (window as unknown as Record<string, unknown>).electronAPI = undefined;
  });

  it('returns the encrypted string from encryptString', async () => {
    const mockEncrypt = vi.fn().mockResolvedValue('ENC:abc123');
    (window as unknown as Record<string, unknown>).electronAPI = { encryptString: mockEncrypt };

    const result = await encryptValue('plaintext');
    expect(result).toBe('ENC:abc123');
    expect(mockEncrypt).toHaveBeenCalledWith('plaintext');
  });

  it('falls back to plaintext when encryptString returns null', async () => {
    (window as unknown as Record<string, unknown>).electronAPI = {
      encryptString: vi.fn().mockResolvedValue(null),
    };
    const result = await encryptValue('fallback');
    expect(result).toBe('fallback');
  });
});

describe('decryptValue — Electron mode', () => {
  afterEach(() => {
    (window as unknown as Record<string, unknown>).electronAPI = undefined;
  });

  it('returns the decrypted string from decryptString', async () => {
    const mockDecrypt = vi.fn().mockResolvedValue('plaintext');
    (window as unknown as Record<string, unknown>).electronAPI = { decryptString: mockDecrypt };

    const result = await decryptValue('ENC:abc123');
    expect(result).toBe('plaintext');
    expect(mockDecrypt).toHaveBeenCalledWith('ENC:abc123');
  });

  it('emits a console.warn and returns the raw blob when decryptString returns null', async () => {
    (window as unknown as Record<string, unknown>).electronAPI = {
      decryptString: vi.fn().mockResolvedValue(null),
    };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await decryptValue('ENC:corrupted');
    expect(result).toBe('ENC:corrupted');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('decryptValue'),
    );
    warnSpy.mockRestore();
  });
});

// ─── encryptWorkspaceSecrets — browser mode (no-op) ──────────────────────────

describe('encryptWorkspaceSecrets — browser mode', () => {
  beforeEach(() => {
    (window as unknown as Record<string, unknown>).electronAPI = undefined;
  });

  it('returns a new object (not the same reference as the input)', async () => {
    const data = makeData();
    const result = await encryptWorkspaceSecrets(data);
    expect(result).not.toBe(data);
  });

  it('does not mutate the input object', async () => {
    const env = { _id: 'e1', name: 'Prod', values: [{ key: 'TOKEN', value: 'secret', enabled: true, secret: true }] };
    const data = makeData({ environments: [env] });
    const inputValueRef = data.environments[0].values[0];
    await encryptWorkspaceSecrets(data);
    // The original input row must not have changed
    expect(data.environments[0].values[0]).toBe(inputValueRef);
    expect(data.environments[0].values[0].value).toBe('secret');
  });

  it('passes secret values through unchanged in browser mode', async () => {
    const data = makeData({
      environments: [
        { _id: 'e1', name: 'Prod', values: [{ key: 'TOKEN', value: 'abc', enabled: true, secret: true }] },
      ],
    });
    const result = await encryptWorkspaceSecrets(data);
    expect(result.environments[0].values[0].value).toBe('abc');
  });

  it('passes non-secret values through unchanged', async () => {
    const data = makeData({
      environments: [
        { _id: 'e1', name: 'Prod', values: [{ key: 'HOST', value: 'https://api.example.com', enabled: true, secret: false }] },
      ],
    });
    const result = await encryptWorkspaceSecrets(data);
    expect(result.environments[0].values[0].value).toBe('https://api.example.com');
  });

  it('passes global values through unchanged in browser mode', async () => {
    const data = makeData({
      globalVariables: { API_KEY: 'secret-value' },
      globalVariableMeta: { API_KEY: { secret: true } },
    });
    const result = await encryptWorkspaceSecrets(data);
    expect(result.globalVariables.API_KEY).toBe('secret-value');
  });

  it('handles multiple environments correctly', async () => {
    const data = makeData({
      environments: [
        { _id: 'e1', name: 'Staging', values: [{ key: 'A', value: 'a', enabled: true, secret: true }] },
        { _id: 'e2', name: 'Prod', values: [{ key: 'B', value: 'b', enabled: true, secret: false }] },
      ],
    });
    const result = await encryptWorkspaceSecrets(data);
    expect(result.environments).toHaveLength(2);
    expect(result.environments[0].values[0].value).toBe('a');
    expect(result.environments[1].values[0].value).toBe('b');
  });

  it('handles an environment with no values', async () => {
    const data = makeData({ environments: [{ _id: 'e1', name: 'Empty', values: [] }] });
    const result = await encryptWorkspaceSecrets(data);
    expect(result.environments[0].values).toHaveLength(0);
  });

  it('handles a workspace with no environments', async () => {
    const data = makeData({ environments: [] });
    const result = await encryptWorkspaceSecrets(data);
    expect(result.environments).toHaveLength(0);
  });
});

// ─── decryptWorkspaceSecrets — browser mode (no-op) ──────────────────────────

describe('decryptWorkspaceSecrets — browser mode', () => {
  beforeEach(() => {
    (window as unknown as Record<string, unknown>).electronAPI = undefined;
  });

  it('returns a new object (not the same reference as the input)', async () => {
    const data = makeData();
    const result = await decryptWorkspaceSecrets(data);
    expect(result).not.toBe(data);
  });

  it('does not mutate the input object', async () => {
    const env = { _id: 'e1', name: 'Prod', values: [{ key: 'TOKEN', value: 'ENC:abc', enabled: true, secret: true }] };
    const data = makeData({ environments: [env] });
    const inputValueRef = data.environments[0].values[0];
    await decryptWorkspaceSecrets(data);
    expect(data.environments[0].values[0]).toBe(inputValueRef);
  });

  it('passes secret values through unchanged in browser mode', async () => {
    const data = makeData({
      environments: [
        { _id: 'e1', name: 'Prod', values: [{ key: 'TOKEN', value: 'ENC:xyz', enabled: true, secret: true }] },
      ],
    });
    const result = await decryptWorkspaceSecrets(data);
    expect(result.environments[0].values[0].value).toBe('ENC:xyz');
  });

  it('does not touch non-secret values', async () => {
    const data = makeData({
      environments: [
        { _id: 'e1', name: 'Prod', values: [{ key: 'HOST', value: 'https://api.example.com', enabled: true }] },
      ],
    });
    const result = await decryptWorkspaceSecrets(data);
    expect(result.environments[0].values[0].value).toBe('https://api.example.com');
  });

  it('passes global values through unchanged in browser mode', async () => {
    const data = makeData({
      globalVariables: { API_KEY: 'ENC:xyz' },
      globalVariableMeta: { API_KEY: { secret: true } },
    });
    const result = await decryptWorkspaceSecrets(data);
    expect(result.globalVariables.API_KEY).toBe('ENC:xyz');
  });
});

// ─── encryptWorkspaceSecrets / decryptWorkspaceSecrets — Electron mode ────────

describe('encryptWorkspaceSecrets — Electron mode', () => {
  afterEach(() => {
    (window as unknown as Record<string, unknown>).electronAPI = undefined;
  });

  it('encrypts only secret:true values using encryptString', async () => {
    const mockEncrypt = vi.fn().mockImplementation((v: string) => Promise.resolve(`ENC(${v})`));
    (window as unknown as Record<string, unknown>).electronAPI = { encryptString: mockEncrypt };

    const data = makeData({
      environments: [
        {
          _id: 'e1', name: 'Prod',
          values: [
            { key: 'SECRET_KEY', value: 'my-secret', enabled: true, secret: true },
            { key: 'PUBLIC_KEY', value: 'public-value', enabled: true, secret: false },
          ],
        },
      ],
    });

    const result = await encryptWorkspaceSecrets(data);
    expect(result.environments[0].values[0].value).toBe('ENC(my-secret)');
    expect(result.environments[0].values[1].value).toBe('public-value');
    expect(mockEncrypt).toHaveBeenCalledTimes(1);
    expect(mockEncrypt).toHaveBeenCalledWith('my-secret');
  });

  it('preserves the secret flag and other metadata on encrypted rows', async () => {
    (window as unknown as Record<string, unknown>).electronAPI = {
      encryptString: vi.fn().mockResolvedValue('ENC:result'),
    };

    const data = makeData({
      environments: [
        {
          _id: 'e1', name: 'Prod',
          values: [{ key: 'TOKEN', value: 'plaintext', enabled: false, secret: true }],
        },
      ],
    });

    const result = await encryptWorkspaceSecrets(data);
    const row = result.environments[0].values[0];
    expect(row.secret).toBe(true);
    expect(row.enabled).toBe(false);
    expect(row.key).toBe('TOKEN');
    expect(row.value).toBe('ENC:result');
  });

  it('encrypts secret global values and leaves non-secret globals unchanged', async () => {
    const mockEncrypt = vi.fn().mockImplementation((v: string) => Promise.resolve(`ENC(${v})`));
    (window as unknown as Record<string, unknown>).electronAPI = { encryptString: mockEncrypt };

    const data = makeData({
      globalVariables: {
        SECRET_GLOBAL: 'token-123',
        PUBLIC_GLOBAL: 'https://api.example.com',
      },
      globalVariableMeta: {
        SECRET_GLOBAL: { secret: true },
      },
    });

    const result = await encryptWorkspaceSecrets(data);
    expect(result.globalVariables.SECRET_GLOBAL).toBe('ENC(token-123)');
    expect(result.globalVariables.PUBLIC_GLOBAL).toBe('https://api.example.com');
    expect(mockEncrypt).toHaveBeenCalledWith('token-123');
  });
});

describe('decryptWorkspaceSecrets — Electron mode', () => {
  afterEach(() => {
    (window as unknown as Record<string, unknown>).electronAPI = undefined;
  });

  it('decrypts only secret:true values using decryptString', async () => {
    const mockDecrypt = vi.fn().mockImplementation((v: string) =>
      Promise.resolve(v.replace('ENC:', 'PLAIN:')),
    );
    (window as unknown as Record<string, unknown>).electronAPI = { decryptString: mockDecrypt };

    const data = makeData({
      environments: [
        {
          _id: 'e1', name: 'Prod',
          values: [
            { key: 'SECRET_KEY', value: 'ENC:abc', enabled: true, secret: true },
            { key: 'PUBLIC_KEY', value: 'public-value', enabled: true, secret: false },
          ],
        },
      ],
    });

    const result = await decryptWorkspaceSecrets(data);
    expect(result.environments[0].values[0].value).toBe('PLAIN:abc');
    expect(result.environments[0].values[1].value).toBe('public-value');
    expect(mockDecrypt).toHaveBeenCalledTimes(1);
    expect(mockDecrypt).toHaveBeenCalledWith('ENC:abc');
  });

  it('handles multiple environments each with a mix of secret and non-secret values', async () => {
    (window as unknown as Record<string, unknown>).electronAPI = {
      decryptString: vi.fn().mockImplementation((v: string) => Promise.resolve(`DEC(${v})`)),
    };

    const data = makeData({
      environments: [
        { _id: 'e1', name: 'S', values: [{ key: 'A', value: 'enc-a', enabled: true, secret: true }] },
        { _id: 'e2', name: 'P', values: [{ key: 'B', value: 'plain-b', enabled: true, secret: false }] },
      ],
    });

    const result = await decryptWorkspaceSecrets(data);
    expect(result.environments[0].values[0].value).toBe('DEC(enc-a)');
    expect(result.environments[1].values[0].value).toBe('plain-b');
  });

  it('is the inverse of encryptWorkspaceSecrets in Electron mode', async () => {
    const store: Record<string, string> = {};
    let counter = 0;
    (window as unknown as Record<string, unknown>).electronAPI = {
      encryptString: vi.fn().mockImplementation((v: string) => {
        const key = `ENC${counter++}`;
        store[key] = v;
        return Promise.resolve(key);
      }),
      decryptString: vi.fn().mockImplementation((v: string) => Promise.resolve(store[v] ?? null)),
    };

    const original = makeData({
      environments: [
        {
          _id: 'e1', name: 'Prod',
          values: [
            { key: 'API_KEY', value: 'super-secret', enabled: true, secret: true },
            { key: 'BASE_URL', value: 'https://api.example.com', enabled: true, secret: false },
          ],
        },
      ],
    });

    const encrypted = await encryptWorkspaceSecrets(original);
    const decrypted = await decryptWorkspaceSecrets(encrypted);

    expect(decrypted.environments[0].values[0].value).toBe('super-secret');
    expect(decrypted.environments[0].values[1].value).toBe('https://api.example.com');
  });

  it('decrypts secret global values and preserves non-secret globals', async () => {
    const mockDecrypt = vi.fn().mockImplementation((v: string) => Promise.resolve(`DEC(${v})`));
    (window as unknown as Record<string, unknown>).electronAPI = { decryptString: mockDecrypt };

    const data = makeData({
      globalVariables: {
        SECRET_GLOBAL: 'ENC:token-abc',
        PUBLIC_GLOBAL: 'https://api.example.com',
      },
      globalVariableMeta: {
        SECRET_GLOBAL: { secret: true },
      },
    });

    const result = await decryptWorkspaceSecrets(data);
    expect(result.globalVariables.SECRET_GLOBAL).toBe('DEC(ENC:token-abc)');
    expect(result.globalVariables.PUBLIC_GLOBAL).toBe('https://api.example.com');
    expect(mockDecrypt).toHaveBeenCalledWith('ENC:token-abc');
  });
});

// ─── Tab session helpers ──────────────────────────────────────────────────────
// lsRead / lsWrite / lsDelete access the bare `localStorage` global.
// In the Vitest node environment that global does not exist, so each describe
// block below stubs it (and restores it afterwards).

function makeFakeLocalStorage(): Storage & { _store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    _store: store,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() { return store.size; },
  } as Storage & { _store: Map<string, string> };
}

// ─── Tab session — browser mode (no electronAPI) ──────────────────────────────

describe('readTabSession / writeTabSession / deleteTabSession — browser mode', () => {
  beforeEach(() => {
    (window as unknown as Record<string, unknown>).electronAPI = undefined;
    // Provide a fresh in-memory localStorage for every test (not available in node env)
    vi.stubGlobal('localStorage', makeFakeLocalStorage());
  });

  it('readTabSession returns null when no session has been stored', async () => {
    const result = await readTabSession('ws1');
    expect(result).toBeNull();
  });

  it('writeTabSession + readTabSession round-trips the session object', async () => {
    const session = { tabs: [{ id: 't1', collectionId: 'c1', itemId: 'i1' }], activeTabId: 't1' };
    await writeTabSession('ws1', session);
    const result = await readTabSession('ws1');
    expect(result).toEqual(session);
  });

  it('sessions are scoped per workspaceId (different ids are isolated)', async () => {
    const session = { tabs: [{ id: 't1', collectionId: 'c1', itemId: 'i1' }], activeTabId: 't1' };
    await writeTabSession('ws1', session);
    const other = await readTabSession('ws2');
    expect(other).toBeNull();
  });

  it('deleteTabSession removes a previously written session', async () => {
    const session = { tabs: [{ id: 't1', collectionId: 'c1', itemId: 'i1' }], activeTabId: 't1' };
    await writeTabSession('ws1', session);
    await deleteTabSession('ws1');
    const result = await readTabSession('ws1');
    expect(result).toBeNull();
  });

  it('deleteTabSession on a non-existent key does not throw', async () => {
    await expect(deleteTabSession('ws-missing')).resolves.toBeUndefined();
  });
});

// ─── Tab session — Electron mode ─────────────────────────────────────────────

describe('readTabSession — Electron mode', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', makeFakeLocalStorage());
  });

  afterEach(() => {
    (window as unknown as Record<string, unknown>).electronAPI = undefined;
  });

  it('returns data from the disk file when electronAPI succeeds', async () => {
    const session = { tabs: [{ id: 't1', collectionId: 'c1', itemId: 'i1' }], activeTabId: 't1' };
    (window as unknown as Record<string, unknown>).electronAPI = {
      getDataDir: vi.fn().mockResolvedValue('/data'),
      readJsonFile: vi.fn().mockResolvedValue(session),
    };
    const result = await readTabSession('ws1');
    expect(result).toEqual(session);
  });

  it('falls back to localStorage when readJsonFile throws', async () => {
    const session = { tabs: [{ id: 't2', collectionId: 'c2', itemId: 'i2' }], activeTabId: 't2' };
    // Pre-populate localStorage fallback
    localStorage.setItem('apilix_tab_session_ws1', JSON.stringify(session));
    (window as unknown as Record<string, unknown>).electronAPI = {
      getDataDir: vi.fn().mockResolvedValue('/data'),
      readJsonFile: vi.fn().mockRejectedValue(new Error('ENOENT')),
    };
    const result = await readTabSession('ws1');
    expect(result).toEqual(session);
  });
});

describe('writeTabSession — Electron mode', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', makeFakeLocalStorage());
  });

  afterEach(() => {
    (window as unknown as Record<string, unknown>).electronAPI = undefined;
  });

  it('calls writeJsonFile with the correct workspace path', async () => {
    const mockWrite = vi.fn().mockResolvedValue(undefined);
    (window as unknown as Record<string, unknown>).electronAPI = {
      getDataDir: vi.fn().mockResolvedValue('/data'),
      writeJsonFile: mockWrite,
    };
    const session = { tabs: [{ id: 't1', collectionId: 'c1', itemId: 'i1' }], activeTabId: 't1' };
    await writeTabSession('ws1', session);
    expect(mockWrite).toHaveBeenCalledWith('/data/workspaces/ws1/tab-session.json', session);
  });

  it('also mirrors the session to localStorage in Electron mode', async () => {
    (window as unknown as Record<string, unknown>).electronAPI = {
      getDataDir: vi.fn().mockResolvedValue('/data'),
      writeJsonFile: vi.fn().mockResolvedValue(undefined),
    };
    const session = { tabs: [{ id: 't1', collectionId: 'c1', itemId: 'i1' }], activeTabId: 't1' };
    await writeTabSession('ws1', session);
    const stored = localStorage.getItem('apilix_tab_session_ws1');
    expect(stored).not.toBeNull();
    expect(JSON.parse(stored!)).toEqual(session);
  });
});

describe('deleteTabSession — Electron mode', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', makeFakeLocalStorage());
  });

  afterEach(() => {
    (window as unknown as Record<string, unknown>).electronAPI = undefined;
  });

  it('calls deleteFile with the correct workspace path', async () => {
    const mockDelete = vi.fn().mockResolvedValue(undefined);
    (window as unknown as Record<string, unknown>).electronAPI = {
      getDataDir: vi.fn().mockResolvedValue('/data'),
      deleteFile: mockDelete,
    };
    await deleteTabSession('ws1');
    expect(mockDelete).toHaveBeenCalledWith('/data/workspaces/ws1/tab-session.json');
  });

  it('does not throw when deleteFile rejects (graceful no-op)', async () => {
    (window as unknown as Record<string, unknown>).electronAPI = {
      getDataDir: vi.fn().mockResolvedValue('/data'),
      deleteFile: vi.fn().mockRejectedValue(new Error('Permission denied')),
    };
    await expect(deleteTabSession('ws1')).resolves.toBeUndefined();
  });

  it('also removes the localStorage mirror when in Electron mode', async () => {
    localStorage.setItem('apilix_tab_session_ws1', '{"tabs":[],"activeTabId":null}');
    (window as unknown as Record<string, unknown>).electronAPI = {
      getDataDir: vi.fn().mockResolvedValue('/data'),
      deleteFile: vi.fn().mockResolvedValue(undefined),
    };
    await deleteTabSession('ws1');
    expect(localStorage.getItem('apilix_tab_session_ws1')).toBeNull();
  });
});

// ─── Secrets encrypted on another computer ───────────────────────────────────

// Shape of a safeStorage blob: base64 of "v10" + ciphertext.
const FOREIGN_BLOB = 'djEw' + 'A'.repeat(40);

describe('encryptValue — secrets this computer cannot decrypt', () => {
  afterEach(() => {
    (window as unknown as Record<string, unknown>).electronAPI = undefined;
  });

  it('keeps an undecryptable blob as-is instead of encrypting it a second time', async () => {
    const encryptString = vi.fn().mockResolvedValue('NEW-CIPHERTEXT');
    (window as unknown as Record<string, unknown>).electronAPI = {
      encryptString,
      decryptString: vi.fn().mockResolvedValue(null),
    };
    await expect(encryptValue(FOREIGN_BLOB)).resolves.toBe(FOREIGN_BLOB);
    expect(encryptString).not.toHaveBeenCalled();
  });

  it('never encrypts an encrypted value again, even once the keychain can read it', async () => {
    (window as unknown as Record<string, unknown>).electronAPI = {
      encryptString: vi.fn().mockResolvedValue('NEW-CIPHERTEXT'),
      decryptString: vi.fn().mockResolvedValue('something'),
    };
    await expect(encryptValue(FOREIGN_BLOB)).resolves.toBe(FOREIGN_BLOB);
  });

  it('encrypts ordinary values without probing decryption', async () => {
    const decryptString = vi.fn().mockResolvedValue(null);
    (window as unknown as Record<string, unknown>).electronAPI = {
      encryptString: vi.fn().mockResolvedValue('NEW-CIPHERTEXT'),
      decryptString,
    };
    await expect(encryptValue('hunter2')).resolves.toBe('NEW-CIPHERTEXT');
    expect(decryptString).not.toHaveBeenCalled();
  });

  it('round-trips a workspace without altering an undecryptable secret', async () => {
    (window as unknown as Record<string, unknown>).electronAPI = {
      encryptString: vi.fn().mockImplementation(async (v: string) => `ENC(${v})`),
      decryptString: vi.fn().mockResolvedValue(null),
    };
    const data = makeData({
      environments: [{ _id: 'e', name: 'E', values: [{ key: 'token', value: FOREIGN_BLOB, enabled: true, secret: true }] }],
    });
    const stored = await encryptWorkspaceSecrets(data);
    expect(stored.environments[0].values[0].value).toBe(FOREIGN_BLOB);
  });
});

describe('countUndecryptableSecrets', () => {
  it('counts secret environment values and secret globals that are still encrypted blobs', () => {
    const data = makeData({
      environments: [{
        _id: 'e', name: 'E', values: [
          { key: 'a', value: FOREIGN_BLOB, enabled: true, secret: true },
          { key: 'b', value: 'plain', enabled: true, secret: true },
          { key: 'c', value: FOREIGN_BLOB, enabled: true, secret: false },
        ],
      }],
      globalVariables: { G1: FOREIGN_BLOB, G2: FOREIGN_BLOB },
      globalVariableMeta: { G1: { secret: true } },
    });
    expect(countUndecryptableSecrets(data)).toBe(2);
  });

  it('is zero for a healthy workspace', () => {
    expect(countUndecryptableSecrets(makeData())).toBe(0);
  });
});

describe('deleteSnapshot', () => {
  afterEach(() => {
    (window as unknown as Record<string, unknown>).electronAPI = undefined;
  });

  function useApi() {
    const deleteFile = vi.fn().mockResolvedValue(undefined);
    (window as unknown as Record<string, unknown>).electronAPI = {
      getDataDir: vi.fn().mockResolvedValue('/data'),
      deleteFile,
    };
    return deleteFile;
  }

  it('deletes the snapshot file of the workspace', async () => {
    const deleteFile = useApi();
    await expect(deleteSnapshot('ws1', 'snap1')).resolves.toBe(true);
    expect(deleteFile).toHaveBeenCalledWith('/data/workspaces/ws1/snapshots/snap1.json');
  });

  it.each([['../settings'], ['a/b'], ['a\\b'], [''], ['x.json']])('refuses the snapshot id %j without touching the disk', async id => {
    const deleteFile = useApi();
    await expect(deleteSnapshot('ws1', id)).resolves.toBe(false);
    expect(deleteFile).not.toHaveBeenCalled();
  });

  it('refuses an unsafe workspace id', async () => {
    const deleteFile = useApi();
    await expect(deleteSnapshot('../..', 'snap1')).resolves.toBe(false);
    expect(deleteFile).not.toHaveBeenCalled();
  });

  it('does nothing outside Electron', async () => {
    await expect(deleteSnapshot('ws1', 'snap1')).resolves.toBe(false);
  });
});

describe('listSnapshotIds', () => {
  afterEach(() => {
    (window as unknown as Record<string, unknown>).electronAPI = undefined;
  });

  it('returns the snapshot file names without their extension', async () => {
    const listDir = vi.fn().mockResolvedValue(['a1.json', 'b2.json', 'notes.txt', '.DS_Store']);
    (window as unknown as Record<string, unknown>).electronAPI = { getDataDir: vi.fn().mockResolvedValue('/data'), listDir };
    await expect(listSnapshotIds('ws1')).resolves.toEqual(['a1', 'b2']);
    expect(listDir).toHaveBeenCalledWith('/data/workspaces/ws1/snapshots');
  });

  it('returns nothing for an unsafe workspace id or outside Electron', async () => {
    await expect(listSnapshotIds('ws1')).resolves.toEqual([]);
    const listDir = vi.fn();
    (window as unknown as Record<string, unknown>).electronAPI = { getDataDir: vi.fn().mockResolvedValue('/data'), listDir };
    await expect(listSnapshotIds('../x')).resolves.toEqual([]);
    expect(listDir).not.toHaveBeenCalled();
  });
});
