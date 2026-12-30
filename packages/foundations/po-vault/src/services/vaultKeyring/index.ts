import { VAULT_KEYRING_SERVICE } from '../../constants/vault';
import type { VaultKeyring } from '../vault/type';

/**
 * The OS keyring through `@napi-rs/keyring`, loaded on first use, or `null` when this platform
 * has no build of the module.
 */
export async function loadKeyring(): Promise<VaultKeyring | null> {
  try {
    const { AsyncEntry } = await import('@napi-rs/keyring');
    return {
      getPassword: (account) => new AsyncEntry(VAULT_KEYRING_SERVICE, account).getPassword(),
      setPassword: (account, password) => new AsyncEntry(VAULT_KEYRING_SERVICE, account).setPassword(password),
    };
  } catch {
    return null;
  }
}
