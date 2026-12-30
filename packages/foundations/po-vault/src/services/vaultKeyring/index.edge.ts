import type { VaultKeyring } from '../vault/type';

/** Edge runtimes have no OS keyring. */
export async function loadKeyring(): Promise<VaultKeyring | null> {
  return null;
}
