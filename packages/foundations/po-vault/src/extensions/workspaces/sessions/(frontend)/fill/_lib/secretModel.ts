import { VAULT_SECRETS_NAMESPACE } from '../../../../../../constants/vault';
import type { SavedSecret, SecretDraft } from '../../../../../../types/vaultSecrets';
import type { VaultSettingsSnapshot } from '../../../../../../types/vaultSettings';

/**
 * The composer's secrets, in plain functions both the web dialog and the phone's Insert page share.
 *
 * DESIGN PATTERNS:
 * - A saved secret is an ordinary vault entry, `secrets/<NAME>`, whose value carries where it may be
 *   typed. po-profile reads that allowlist when a tool resolves `{{ secrets.NAME }}`, so it is the
 *   real boundary; checking here only keeps the person from saving a secret that can never be used.
 *
 * AVOID:
 * - Returning or logging a value. The picker lists names only.
 */

export const EMPTY_SECRET_DRAFT: SecretDraft = { name: '', value: '', sites: '', iosApps: '', macApps: '' };

export { secretPutRequest } from '../../../../../../types/secretPutRequest';

/** What the composer gets: the agent passes this on to a tool and never sees the value. */
export function secretReference(name: string): string {
  return `{{ secrets.${name} }}`;
}

/** Typing `github login` gives `GITHUB_LOGIN`, the only shape a secret name takes. */
export function secretNameOf(text: string): string {
  return text.toUpperCase().replace(/[^A-Z0-9_]+/gu, '_');
}

export function savedSecretsOf(snapshot: VaultSettingsSnapshot): SavedSecret[] {
  return snapshot.entries
    .filter((entry) => entry.namespace === VAULT_SECRETS_NAMESPACE)
    .map((entry) => ({ name: entry.key, shared: entry.shared }));
}
