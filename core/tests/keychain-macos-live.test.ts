import { afterEach, describe, expect, test } from 'vitest';
import { KEYCHAIN_SERVICE, KeyringSecretStore } from '../src/index.ts';

/**
 * Live macOS Keychain round-trip tests (Fase 1.6).
 *
 * The OS-keychain backend in core/src/secret-store.ts (@napi-rs/keyring)
 * was previously only proven live on Linux/gnome-keyring; the macOS
 * Keychain path was BELUM DIUJI (no Mac in the dev environment). This
 * suite runs the real KeyringSecretStore against the real macOS
 * Keychain in CI on macos-latest (see the `keychain-macos` job in
 * .github/workflows/ci.yml) and is skipped everywhere else.
 *
 * It uses the production service name (KEYCHAIN_SERVICE) with a unique
 * throwaway account and a DUMMY value — never a real provider key —
 * and always deletes the entry again, even on assertion failure.
 */

const isDarwin = process.platform === 'darwin';

const store = new KeyringSecretStore();
const account = `__daedalus_ci_roundtrip__${process.pid}`;
const DUMMY_SECRET = 'dummy-ci-roundtrip-value-not-a-real-key';

afterEach(async () => {
  if (!isDarwin) return;
  // Best-effort cleanup so a failed assertion never leaves the dummy
  // entry behind in the runner's keychain.
  await store.delete(KEYCHAIN_SERVICE, account).catch(() => false);
});

// Skipped with a clear reason on non-macOS: this suite exists to prove
// the macOS Keychain path specifically; the Linux Secret Service path
// is covered by the live gnome-keyring check, and the store logic
// itself by secret-store.test.ts (MemorySecretStore).
describe.skipIf(!isDarwin)(
  `keychain live on macOS (@napi-rs/keyring, Fase 1.6)${isDarwin ? '' : ` — SKIPPED: requires macOS (darwin) Keychain, this host is ${process.platform}`}`,
  () => {
    test('keychain backend reports available', async () => {
      const status = await store.available();
      if (!status.available) throw new Error(`Keychain backend unavailable on this Mac: ${status.reason}`);
      expect(status.available).toBe(true);
    });

    test('set -> get -> delete round-trip with a dummy value', async () => {
      // Absent before set.
      expect(await store.get(KEYCHAIN_SERVICE, account)).toBeNull();

      await store.set(KEYCHAIN_SERVICE, account, DUMMY_SECRET);
      expect(await store.get(KEYCHAIN_SERVICE, account)).toBe(DUMMY_SECRET);

      // Delete reports the entry existed, and it is gone afterwards.
      expect(await store.delete(KEYCHAIN_SERVICE, account)).toBe(true);
      expect(await store.get(KEYCHAIN_SERVICE, account)).toBeNull();
    });
  },
);
