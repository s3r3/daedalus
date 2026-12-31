import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  MemorySecretStore,
  ProviderRegistryStore,
  clearRegisteredSecrets,
  isKeychainRef,
  keychainRef,
  parseKeychainRef,
  redactText,
} from '../src/index.ts';

const DUMMY_KEY = 'sk-dummy-keychain-test-0123456789abcdef';
const dirs: string[] = [];

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'daedalus-keychain-'));
  dirs.push(dir);
  return dir;
}

function seedPlaintext(home: string): void {
  writeFileSync(
    join(home, 'providers.json'),
    JSON.stringify(
      {
        version: 1,
        providers: [
          { id: 'dummy', name: 'Dummy', baseUrl: 'https://example.invalid/v1', apiKey: DUMMY_KEY, models: ['m1'], enabled: true },
          { id: 'nokey', name: 'NoKey', baseUrl: 'https://example.invalid/v1', models: [], enabled: true },
        ],
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
}

afterEach(() => {
  clearRegisteredSecrets();
  delete process.env.DAEDALUS_KEYCHAIN;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('keychain references (Fase 1.6)', () => {
  test('ref format round-trips and rejects malformed refs', () => {
    expect(keychainRef('dummy')).toBe('keychain://daedalus/dummy');
    expect(isKeychainRef('keychain://daedalus/dummy')).toBe(true);
    expect(isKeychainRef(DUMMY_KEY)).toBe(false);
    expect(parseKeychainRef('keychain://daedalus/dummy')).toEqual({ service: 'daedalus', account: 'dummy' });
    expect(parseKeychainRef('keychain://daedalus')).toBeNull();
    expect(parseKeychainRef(DUMMY_KEY)).toBeNull();
  });
});

describe('ProviderRegistryStore keychain storage (Fase 1.6)', () => {
  test('migration moves plaintext to keychain; file holds only a reference; resolution still works', async () => {
    const home = tempHome();
    seedPlaintext(home);
    const secrets = new MemorySecretStore();
    const store = new ProviderRegistryStore(home, secrets);
    await store.load();
    expect(store.registry.get('dummy')?.apiKey).toBe(DUMMY_KEY);
    expect(store.registry.getPublic('dummy')?.keyStorage).toBe('file');
    // Plaintext in file warns at load (keys status), before any save/migrate.
    expect(store.keyStorageWarning).toContain('plaintext');
    expect(store.keyStorageWarning).toContain('daedalus keys migrate');

    const results = await store.migrateKeysToKeychain();
    expect(results).toEqual([
      { providerId: 'dummy', status: 'migrated' },
      { providerId: 'nokey', status: 'no-key' },
    ]);

    const raw = readFileSync(join(home, 'providers.json'), 'utf8');
    expect(raw).not.toContain(DUMMY_KEY);
    expect(raw).toContain('keychain://daedalus/dummy');
    expect(statSync(join(home, 'providers.json')).mode & 0o777).toBe(0o600);
    expect(await secrets.get('daedalus', 'dummy')).toBe(DUMMY_KEY);
    expect(store.registry.getPublic('dummy')?.keyStorage).toBe('keychain');
    expect(store.keyStorageWarning).toBeNull();

    // Fresh load resolves the key from the keychain; redaction registry fed.
    const reloaded = new ProviderRegistryStore(home, secrets);
    await reloaded.load();
    expect(reloaded.registry.get('dummy')?.apiKey).toBe(DUMMY_KEY);
    expect(redactText(`leak ${DUMMY_KEY} leak`)).not.toContain(DUMMY_KEY);

    // Idempotent.
    const again = await reloaded.migrateKeysToKeychain();
    expect(again[0]).toEqual({ providerId: 'dummy', status: 'already-keychain' });
    expect(readFileSync(join(home, 'providers.json'), 'utf8')).not.toContain(DUMMY_KEY);
  });

  test('save() with keychain available never persists plaintext', async () => {
    const home = tempHome();
    const secrets = new MemorySecretStore();
    const store = new ProviderRegistryStore(home, secrets);
    await store.load();
    store.registry.upsert({ id: 'p1', name: 'P1', baseUrl: 'https://example.invalid/v1', apiKey: DUMMY_KEY, models: [] });
    await store.save();
    const raw = readFileSync(join(home, 'providers.json'), 'utf8');
    expect(raw).not.toContain(DUMMY_KEY);
    expect(raw).toContain('keychain://daedalus/p1');
  });

  test('fallback: keychain unavailable → 0600 plaintext + loud warning, migration reports failed', async () => {
    const home = tempHome();
    seedPlaintext(home);
    const secrets = new MemorySecretStore();
    secrets.setAvailable(false, 'no secret service (test)');
    const store = new ProviderRegistryStore(home, secrets);
    await store.load();
    // Warning repeats on load/status, not only at save time.
    expect(store.keyStorageWarning).toContain('OS keychain unavailable');
    const results = await store.migrateKeysToKeychain();
    expect(results[0]?.status).toBe('failed');
    expect(results[0]?.detail).toContain('no secret service');
    expect(store.keyStorageWarning).toContain('OS keychain unavailable');
    expect(statSync(join(home, 'providers.json')).mode & 0o777).toBe(0o600);
    // Key still resolvable from file fallback.
    const reloaded = new ProviderRegistryStore(home, secrets);
    await reloaded.load();
    expect(reloaded.registry.get('dummy')?.apiKey).toBe(DUMMY_KEY);
    expect(reloaded.registry.getPublic('dummy')?.keyStorage).toBe('file');
    expect(reloaded.keyStorageWarning).toContain('OS keychain unavailable');
  });

  test('DAEDALUS_KEYCHAIN=off forces fallback with warning', async () => {
    process.env.DAEDALUS_KEYCHAIN = 'off';
    const home = tempHome();
    seedPlaintext(home);
    const store = new ProviderRegistryStore(home, new MemorySecretStore());
    await store.load();
    // keys status path: load alone must already warn with DAEDALUS_KEYCHAIN=off.
    expect(store.keyStorageWarning).toContain('DAEDALUS_KEYCHAIN=off');
    await store.save();
    expect(store.keyStorageWarning).toContain('DAEDALUS_KEYCHAIN=off');
    expect(readFileSync(join(home, 'providers.json'), 'utf8')).toContain(DUMMY_KEY);
  });

  test('unreadable keychain ref is preserved across save, never wiped', async () => {
    const home = tempHome();
    const secrets = new MemorySecretStore();
    const store = new ProviderRegistryStore(home, secrets);
    await store.load();
    store.registry.upsert({ id: 'p1', name: 'P1', baseUrl: 'https://example.invalid/v1', apiKey: DUMMY_KEY, models: [] });
    await store.save();

    // Keychain loses the entry / becomes unavailable.
    secrets.setAvailable(false, 'secret service down (test)');
    const reloaded = new ProviderRegistryStore(home, secrets);
    await reloaded.load();
    expect(reloaded.registry.get('p1')?.apiKey).toBeUndefined();
    expect(reloaded.keyStorageWarning).toContain('could not be read');
    await reloaded.save();
    const raw = readFileSync(join(home, 'providers.json'), 'utf8');
    expect(raw).toContain('keychain://daedalus/p1');
  });

  test('removeProvider deletes the keychain entry', async () => {
    const home = tempHome();
    const secrets = new MemorySecretStore();
    const store = new ProviderRegistryStore(home, secrets);
    await store.load();
    store.registry.upsert({ id: 'p1', name: 'P1', baseUrl: 'https://example.invalid/v1', apiKey: DUMMY_KEY, models: [] });
    await store.save();
    expect(await secrets.get('daedalus', 'p1')).toBe(DUMMY_KEY);
    const result = await store.removeProvider('p1');
    expect(result).toEqual({ removed: true, keychainDeleted: true, detail: undefined });
    expect(await secrets.get('daedalus', 'p1')).toBeNull();
    expect(readFileSync(join(home, 'providers.json'), 'utf8')).not.toContain('p1');
  });
});
