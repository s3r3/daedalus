import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ProviderConfig, ProviderConfigPublic } from '../contracts.ts';
import { normalizeModelTiers } from '../providers/llm/model-pool.ts';
import { normalizeModelPrices } from '../providers/llm/cost.ts';
import { normalizeToolProtocol } from '../providers/llm/text-protocol.ts';
import { normalizePromptFamilySetting } from '../agent/prompt-dialects.ts';
import { normalizeEditFormat, type Settings } from '../settings.ts';
import {
  KEYCHAIN_SERVICE,
  defaultSecretStore,
  isKeychainRef,
  keychainDisabledByEnv,
  keychainRef,
  parseKeychainRef,
  type SecretStore,
} from '../secret-store.ts';
import { registerSecret } from '../secrets.ts';

export type ProviderPreset = { id: string; name: string; baseUrl: string; defaultModel?: string; supportsVision?: boolean };

export const PROVIDER_PRESETS: ProviderPreset[] = [
  { id: 'nine-router', name: '9Router (Farid)', baseUrl: 'https://llm.ayid.cc.cd/v1', supportsVision: true },
  { id: 'nine-router-local', name: '9Router (lokal)', baseUrl: 'http://localhost:20128/v1', supportsVision: true },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', supportsVision: true },
  { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', supportsVision: true },
  { id: 'groq', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1' },
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' },
  { id: 'custom', name: 'Custom OpenAI-compatible', baseUrl: '' },
];

export function maskApiKey(apiKey: string | undefined): string {
  if (!apiKey) return '';
  // Hanya tampilkan 4 karakter terakhir untuk identifikasi, sembunyikan sisanya.
  // Jangan tampilkan karakter awal (BUG-10: ekspos 8 karakter tidak perlu).
  if (apiKey.length <= 4) return '••••';
  return `••••${apiKey.slice(-4)}`;
}

export function toPublicProvider(provider: ProviderConfig, keyStorage?: 'keychain' | 'file' | 'none'): ProviderConfigPublic {
  const { apiKey: _apiKey, ...rest } = provider;
  return {
    ...rest,
    apiKeyMasked: maskApiKey(provider.apiKey),
    hasApiKey: Boolean(provider.apiKey),
    keyStorage: keyStorage ?? (provider.apiKey ? 'file' : 'none'),
  };
}

export function sanitizeProviderInput(input: Partial<ProviderConfig> & { id?: string }): ProviderConfig {
  const id = (input.id ?? '').trim() || `provider-${Date.now().toString(36)}`;
  const name = (input.name ?? '').trim() || id;
  const baseUrl = (input.baseUrl ?? '').trim().replace(/\/$/, '');
  if (name.length === 0) throw new Error('provider name is required');
  if (baseUrl && !/^https?:\/\//.test(baseUrl)) throw new Error('provider baseUrl must start with http:// or https://');
  return {
    id,
    name,
    baseUrl,
    apiKey: input.apiKey,
    models: [...new Set((input.models ?? []).map((m) => m.trim()).filter(Boolean))],
    defaultModel: input.defaultModel?.trim() || undefined,
    enabled: input.enabled !== false,
    supportsVision: input.supportsVision,
    visionModels: input.visionModels,
    toolProtocol: normalizeToolProtocol(input.toolProtocol),
    modelTiers: normalizeModelTiers(input.modelTiers),
    promptFamily: normalizePromptFamilySetting(input.promptFamily),
    editFormat: normalizeEditFormat(input.editFormat),
    contextWindows: normalizeContextWindows(input.contextWindows),
    modelPrices: normalizeModelPrices(input.modelPrices),
  };
}

/** Per-model context windows: positive-int tokens keyed by model id; garbage entries dropped. */
function normalizeContextWindows(value: unknown): Record<string, number> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, number> = {};
  for (const [model, tokens] of Object.entries(value as Record<string, unknown>)) {
    const key = model.trim();
    const n = typeof tokens === 'number' ? tokens : Number(tokens);
    if (key && Number.isInteger(n) && n > 0) out[key] = n;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function seedProviderFromSettings(settings: Settings): ProviderConfig {
  return sanitizeProviderInput({
    id: 'nine-router',
    name: '9Router (Farid)',
    baseUrl: settings.llm.baseUrl,
    apiKey: settings.llm.apiKey || undefined,
    models: settings.llm.models.length > 0 ? settings.llm.models : settings.llm.model ? [settings.llm.model] : [],
    defaultModel: settings.llm.model || settings.llm.models[0] || undefined,
    enabled: true,
    supportsVision: true,
  });
}

export class ProviderRegistry {
  #providers = new Map<string, ProviderConfig>();
  #keyStorage = new Map<string, 'keychain' | 'file' | 'none'>();
  #fetch: typeof fetch;

  constructor(fetchImpl: typeof fetch = fetch) {
    this.#fetch = fetchImpl;
  }

  setKeyStorage(id: string, storage: 'keychain' | 'file' | 'none'): void {
    this.#keyStorage.set(id, storage);
  }

  keyStorage(id: string): 'keychain' | 'file' | 'none' | undefined {
    return this.#keyStorage.get(id);
  }

  list(): ProviderConfigPublic[] {
    return [...this.#providers.values()].map((p) => toPublicProvider(p, this.#keyStorage.get(p.id)));
  }

  listInternal(): ProviderConfig[] {
    return [...this.#providers.values()].map((p) => ({ ...p, models: [...p.models], visionModels: p.visionModels ? [...p.visionModels] : undefined }));
  }

  get(id: string): ProviderConfig | undefined {
    const provider = this.#providers.get(id);
    return provider ? { ...provider, models: [...provider.models], visionModels: provider.visionModels ? [...provider.visionModels] : undefined } : undefined;
  }

  getPublic(id: string): ProviderConfigPublic | undefined {
    const provider = this.get(id);
    return provider ? toPublicProvider(provider, this.#keyStorage.get(id)) : undefined;
  }

  upsert(input: Partial<ProviderConfig> & { id?: string }): ProviderConfigPublic {
    const provider = sanitizeProviderInput(input);
    const existing = this.#providers.get(provider.id);
    const merged: ProviderConfig = {
      ...provider,
      apiKey: provider.apiKey ?? existing?.apiKey,
      apiKeyMasked: undefined,
    };
    this.#providers.set(provider.id, merged);
    if (!merged.apiKey) this.#keyStorage.set(provider.id, 'none');
    return toPublicProvider(merged, this.#keyStorage.get(provider.id));
  }

  remove(id: string): boolean {
    this.#keyStorage.delete(id);
    return this.#providers.delete(id);
  }

  setEnabled(id: string, enabled: boolean): ProviderConfigPublic | undefined {
    const provider = this.#providers.get(id);
    if (!provider) return undefined;
    provider.enabled = enabled;
    return toPublicProvider(provider, this.#keyStorage.get(id));
  }

  async listModels(id?: string): Promise<Array<{ providerId: string; model: string; supportsVision: boolean }>> {
    const providers = id ? [this.#providers.get(id)].filter((p): p is ProviderConfig => Boolean(p)) : [...this.#providers.values()].filter((p) => p.enabled);
    const results: Array<{ providerId: string; model: string; supportsVision: boolean }> = [];
    for (const provider of providers) {
      const discovered = await this.#discoverModels(provider).catch(() => [] as string[]);
      const models = [...new Set([...(provider.models ?? []), ...discovered])];
      for (const model of models) results.push({ providerId: provider.id, model, supportsVision: this.modelSupportsVision(provider, model) });
    }
    return results;
  }

  async testConnection(id: string): Promise<{ ok: boolean; providerId: string; models: string[]; message: string }> {
    const provider = this.#providers.get(id);
    if (!provider) return { ok: false, providerId: id, models: [], message: `provider not found: ${id}` };
    if (!provider.baseUrl) return { ok: false, providerId: id, models: [], message: 'provider baseUrl is empty' };
    try {
      const models = await this.#discoverModels(provider);
      // Jangan mutasi provider.models di sini (BUG-11): testConnection harus read-only.
      // Caller yang memutuskan apakah akan menyimpan models yang ditemukan.
      return { ok: true, providerId: id, models, message: `Connection OK (${models.length} models)` };
    } catch (error) {
      return { ok: false, providerId: id, models: [], message: error instanceof Error ? error.message : String(error) };
    }
  }

  modelSupportsVision(_provider: ProviderConfig, _model: string): boolean {
    // Vision is assumed for every model (Farid's decision): all models are
    // treated as vision-capable, matching Claude Code/Codex behavior. The
    // `supportsVision` / `visionModels` config fields are still accepted for
    // back-compat but no longer gate anything.
    return true;
  }

  async #discoverModels(provider: ProviderConfig): Promise<string[]> {
    const response = await this.#fetch(`${provider.baseUrl.replace(/\/$/, '')}/models`, {
      method: 'GET',
      headers: provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {},
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`provider returned HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
    }
    const json = (await response.json().catch(() => ({}))) as { data?: Array<{ id?: string }>; models?: Array<{ id?: string }> };
    const entries = json.data ?? json.models ?? [];
    return entries.map((entry) => entry.id).filter((id): id is string => typeof id === 'string' && id.length > 0);
  }
}

type PersistedProviders = { version: 1; providers: ProviderConfig[] };

export type KeyMigrationResult = {
  providerId: string;
  status: 'migrated' | 'already-keychain' | 'no-key' | 'failed';
  detail?: string;
};

/**
 * Persists providers.json. API keys are stored in the OS keychain when
 * available; the file then holds only a `keychain://daedalus/<id>` reference.
 * In memory the registry always holds the resolved plaintext key so runtime
 * code is unchanged, and resolved keys are registered for Fase 1.2 redaction.
 * Keychain unavailable (or DAEDALUS_KEYCHAIN=off) → plaintext in the 0600
 * file plus `keyStorageWarning`, never silent. Env LLM_API_KEY is a
 * settings-level override: it is never written to keychain or file here.
 */
export class ProviderRegistryStore {
  readonly registry = new ProviderRegistry();
  readonly #filePath: string;
  readonly #secrets: SecretStore;
  /** Refs that could not be resolved at load; re-persisted verbatim so a
   *  temporarily unavailable keychain can never wipe the stored reference. */
  #unresolvedRefs = new Map<string, string>();
  #warning: string | null = null;

  constructor(home: string, secrets: SecretStore = defaultSecretStore()) {
    this.#filePath = join(home, 'providers.json');
    this.#secrets = secrets;
  }

  get filePath(): string {
    return this.#filePath;
  }

  get secretStoreName(): string {
    return this.#secrets.name;
  }

  /** Non-null when keys are (or would be) stored in plaintext file fallback. */
  get keyStorageWarning(): string | null {
    return this.#warning;
  }

  async #keychainStatus(): Promise<{ available: boolean; reason?: string }> {
    if (keychainDisabledByEnv()) return { available: false, reason: 'DAEDALUS_KEYCHAIN=off' };
    return this.#secrets.available();
  }

  async load(seed?: ProviderConfig): Promise<void> {
    let loaded = false;
    let plaintextInFile = false;
    try {
      const raw = await readFile(this.#filePath, 'utf8');
      const parsed = JSON.parse(raw) as PersistedProviders;
      for (const provider of parsed.providers ?? []) {
        if (isKeychainRef(provider.apiKey)) {
          const ref = parseKeychainRef(provider.apiKey as string);
          let resolved: string | null = null;
          let reason = 'malformed keychain reference';
          if (ref) {
            try {
              resolved = await this.#secrets.get(ref.service, ref.account);
              if (!resolved) reason = 'key not found in OS keychain';
            } catch (error) {
              reason = error instanceof Error ? error.message : String(error);
            }
          }
          this.registry.upsert({ ...provider, apiKey: resolved ?? undefined });
          this.registry.setKeyStorage(provider.id, 'keychain');
          if (resolved) {
            registerSecret(resolved);
            this.#unresolvedRefs.delete(provider.id);
          } else {
            this.#unresolvedRefs.set(provider.id, provider.apiKey as string);
            this.#warning = `API key for provider "${provider.id}" is in the OS keychain but could not be read (${reason}). Re-enter the key or fix the keychain; the stored reference is preserved.`;
          }
        } else {
          this.registry.upsert(provider);
          this.registry.setKeyStorage(provider.id, provider.apiKey ? 'file' : 'none');
          if (provider.apiKey) {
            plaintextInFile = true;
            registerSecret(provider.apiKey);
          }
        }
      }
      loaded = true;
    } catch {
      // Missing/corrupt file: fall through to seed.
    }
    if (!loaded && seed) {
      this.registry.upsert(seed);
      this.registry.setKeyStorage(seed.id, seed.apiKey ? 'file' : 'none');
    }
    // Status surfaces (keys status, /providers) read keyStorageWarning after
    // load() without saving, so plaintext fallback must warn here too — not
    // only at save time.
    if (plaintextInFile && !this.#warning) {
      const status = await this.#keychainStatus();
      this.#warning = status.available
        ? 'API keys are stored in plaintext in providers.json (0600). Run "daedalus keys migrate" to move them into the OS keychain.'
        : `OS keychain unavailable (${status.reason ?? 'unknown reason'}); API keys are stored in providers.json with 0600 permissions. Install/enable a keychain (macOS Keychain, Windows Credential Manager, Linux Secret Service) and run "daedalus keys migrate".`;
    }
  }

  async save(): Promise<void> {
    const status = await this.#keychainStatus();
    const persisted: ProviderConfig[] = [];
    let fileFallback = false;
    for (const provider of this.registry.listInternal()) {
      const unresolved = this.#unresolvedRefs.get(provider.id);
      if (!provider.apiKey && unresolved) {
        persisted.push({ ...provider, apiKey: unresolved });
        continue;
      }
      if (!provider.apiKey) {
        persisted.push(provider);
        this.registry.setKeyStorage(provider.id, 'none');
        continue;
      }
      if (status.available) {
        try {
          await this.#secrets.set(KEYCHAIN_SERVICE, provider.id, provider.apiKey);
          const readBack = await this.#secrets.get(KEYCHAIN_SERVICE, provider.id);
          if (readBack !== provider.apiKey) throw new Error('keychain read-back mismatch');
          registerSecret(provider.apiKey);
          this.#unresolvedRefs.delete(provider.id);
          this.registry.setKeyStorage(provider.id, 'keychain');
          persisted.push({ ...provider, apiKey: keychainRef(provider.id) });
          continue;
        } catch (error) {
          this.#warning = `OS keychain write failed for provider "${provider.id}" (${error instanceof Error ? error.message : String(error)}); key stored in providers.json (0600) instead.`;
        }
      }
      fileFallback = true;
      this.registry.setKeyStorage(provider.id, 'file');
      persisted.push(provider);
    }
    if (fileFallback && !status.available) {
      this.#warning = `OS keychain unavailable (${status.reason ?? 'unknown reason'}); API keys are stored in providers.json with 0600 permissions. Install/enable a keychain (macOS Keychain, Windows Credential Manager, Linux Secret Service) and run "daedalus keys migrate".`;
    } else if (!fileFallback && !this.#unresolvedRefs.size) {
      this.#warning = null;
    }
    await mkdir(dirname(this.#filePath), { recursive: true });
    const payload: PersistedProviders = { version: 1, providers: persisted };
    const tmp = `${this.#filePath}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, this.#filePath);
    await chmod(this.#filePath, 0o600).catch(() => undefined);
  }

  /** Remove a provider and its keychain entry (best effort, reported). */
  async removeProvider(id: string): Promise<{ removed: boolean; keychainDeleted: boolean; detail?: string }> {
    const removed = this.registry.remove(id);
    this.#unresolvedRefs.delete(id);
    let keychainDeleted = false;
    let detail: string | undefined;
    try {
      keychainDeleted = await this.#secrets.delete(KEYCHAIN_SERVICE, id);
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
    }
    await this.save();
    return { removed, keychainDeleted, detail };
  }

  /**
   * Migrate plaintext keys in providers.json to the OS keychain. Each key is
   * written and read back before the file is rewritten with only a reference;
   * idempotent (already-migrated providers report already-keychain).
   */
  async migrateKeysToKeychain(): Promise<KeyMigrationResult[]> {
    const status = await this.#keychainStatus();
    const results: KeyMigrationResult[] = [];
    for (const provider of this.registry.listInternal()) {
      if (!provider.apiKey) {
        results.push(
          this.#unresolvedRefs.has(provider.id)
            ? { providerId: provider.id, status: 'already-keychain', detail: 'reference preserved; key unreadable right now' }
            : { providerId: provider.id, status: 'no-key' },
        );
        continue;
      }
      if (this.registry.keyStorage(provider.id) === 'keychain') {
        results.push({ providerId: provider.id, status: 'already-keychain' });
        continue;
      }
      if (!status.available) {
        results.push({ providerId: provider.id, status: 'failed', detail: `OS keychain unavailable: ${status.reason ?? 'unknown reason'}` });
        continue;
      }
      try {
        await this.#secrets.set(KEYCHAIN_SERVICE, provider.id, provider.apiKey);
        const readBack = await this.#secrets.get(KEYCHAIN_SERVICE, provider.id);
        if (readBack !== provider.apiKey) throw new Error('keychain read-back mismatch');
        results.push({ providerId: provider.id, status: 'migrated' });
      } catch (error) {
        results.push({ providerId: provider.id, status: 'failed', detail: error instanceof Error ? error.message : String(error) });
      }
    }
    // save() re-verifies each key and only then replaces plaintext with a ref.
    await this.save();
    return results;
  }
}
