/**
 * OS keychain secret storage (Fase 1.6).
 *
 * Provider API keys belong in the OS credential store (macOS Keychain,
 * Windows Credential Manager, Linux Secret Service), not in plaintext
 * providers.json. Backend: `@napi-rs/keyring` (maintained successor of the
 * archived keytar; prebuilt N-API binaries, zero runtime deps), declared as
 * an OPTIONAL dependency and lazy-loaded so a missing/broken native module
 * degrades to the documented fallback instead of crashing the daemon.
 *
 * Fallback contract: when the keychain is unavailable, keys stay in
 * providers.json with 0600 perms and the caller MUST surface a warning
 * (ProviderRegistryStore.keyStorageWarning) — never silent.
 */

export interface SecretStore {
  readonly name: string;
  available(): Promise<{ available: boolean; reason?: string }>;
  get(service: string, account: string): Promise<string | null>;
  set(service: string, account: string, secret: string): Promise<void>;
  delete(service: string, account: string): Promise<boolean>;
}

export const KEYCHAIN_SERVICE = 'daedalus';
export const KEYCHAIN_REF_PREFIX = 'keychain://';

export function keychainRef(providerId: string): string {
  return `${KEYCHAIN_REF_PREFIX}${KEYCHAIN_SERVICE}/${providerId}`;
}

export function isKeychainRef(value: string | undefined): boolean {
  return typeof value === 'string' && value.startsWith(KEYCHAIN_REF_PREFIX);
}

export function parseKeychainRef(value: string): { service: string; account: string } | null {
  if (!isKeychainRef(value)) return null;
  const rest = value.slice(KEYCHAIN_REF_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1) return null;
  return { service: rest.slice(0, slash), account: rest.slice(slash + 1) };
}

type KeyringEntry = {
  getPassword(): string | null;
  setPassword(password: string): void;
  deletePassword(): boolean;
};
type KeyringModule = { Entry: new (service: string, account: string) => KeyringEntry };

/** Lazy-loaded @napi-rs/keyring backend. All native errors become thrown Errors with the OS reason. */
export class KeyringSecretStore implements SecretStore {
  readonly name = 'os-keychain (@napi-rs/keyring)';
  #module: KeyringModule | null = null;
  #loadError: string | null = null;

  async #load(): Promise<KeyringModule> {
    if (this.#module) return this.#module;
    if (this.#loadError) throw new Error(this.#loadError);
    try {
      // Optional dependency: absence is a supported state (fallback), not a
      // crash. Variable specifier keeps tsc green where the optional native
      // module is not installed (its types ship with the package).
      const specifier: string = '@napi-rs/keyring';
      const mod = (await import(specifier)) as KeyringModule;
      if (typeof mod.Entry !== 'function') throw new Error('@napi-rs/keyring loaded without Entry export');
      this.#module = mod;
      return mod;
    } catch (error) {
      this.#loadError = `@napi-rs/keyring unavailable: ${error instanceof Error ? error.message : String(error)}`;
      throw new Error(this.#loadError);
    }
  }

  async available(): Promise<{ available: boolean; reason?: string }> {
    try {
      const mod = await this.#load();
      // Probe the platform store: reading a probe account returns null when
      // the store works, and throws when e.g. no Secret Service is running.
      new mod.Entry(KEYCHAIN_SERVICE, '__daedalus_probe__').getPassword();
      return { available: true };
    } catch (error) {
      return { available: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  async get(service: string, account: string): Promise<string | null> {
    const mod = await this.#load();
    return new mod.Entry(service, account).getPassword();
  }

  async set(service: string, account: string, secret: string): Promise<void> {
    const mod = await this.#load();
    new mod.Entry(service, account).setPassword(secret);
  }

  async delete(service: string, account: string): Promise<boolean> {
    const mod = await this.#load();
    return new mod.Entry(service, account).deletePassword();
  }
}

/** In-memory store for tests. */
export class MemorySecretStore implements SecretStore {
  readonly name = 'memory (test)';
  readonly #map = new Map<string, string>();
  #available = true;
  #reason = 'forced unavailable (test)';

  setAvailable(available: boolean, reason?: string): void {
    this.#available = available;
    if (reason) this.#reason = reason;
  }

  async available(): Promise<{ available: boolean; reason?: string }> {
    return this.#available ? { available: true } : { available: false, reason: this.#reason };
  }

  async get(service: string, account: string): Promise<string | null> {
    if (!this.#available) throw new Error(this.#reason);
    return this.#map.get(`${service}/${account}`) ?? null;
  }

  async set(service: string, account: string, secret: string): Promise<void> {
    if (!this.#available) throw new Error(this.#reason);
    this.#map.set(`${service}/${account}`, secret);
  }

  async delete(service: string, account: string): Promise<boolean> {
    if (!this.#available) throw new Error(this.#reason);
    return this.#map.delete(`${service}/${account}`);
  }
}

let defaultStore: SecretStore | null = null;

/** Process-wide default store. DAEDALUS_KEYCHAIN=off forces the file fallback (loudly). */
export function defaultSecretStore(): SecretStore {
  if (!defaultStore) defaultStore = new KeyringSecretStore();
  return defaultStore;
}

export function keychainDisabledByEnv(source: NodeJS.ProcessEnv = process.env): boolean {
  return source.DAEDALUS_KEYCHAIN === 'off';
}
