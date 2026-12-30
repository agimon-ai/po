export const PO_VAULT_SERVICE = 'po/vault';
/** The signed-in account's shared vault, bound by a host that can reach it; absent otherwise. */
export const PO_VAULT_ACCOUNT_SERVICE = 'po/vault-account';
/** The OS keyring service the data-encryption key is stored under, one account per vault id. */
export const VAULT_KEYRING_SERVICE = 'ai.agimon.po-vault';
/** The keyring account prefix; the account is `dek:<vault id in hex>`. */
export const VAULT_KEYRING_ACCOUNT_PREFIX = 'dek:';
/** The folder under the Po home that holds `key.bin` on hosts with no keyring. */
export const VAULT_DIRECTORY = 'vault';
export const VAULT_KEY_FILE = 'key.bin';
export const VAULT_DIRECTORY_MODE = 0o700;
export const VAULT_KEY_FILE_MODE = 0o600;

export const VAULT_KEY_BYTES = 32;
export const VAULT_IV_BYTES = 12;
export const VAULT_TAG_BYTES = 16;
export const VAULT_ID_BYTES = 16;
export const VAULT_CHECK_PLAINTEXT = 'po-vault-v1';
export const VAULT_CHECK_AAD = 'po-vault:check';
export const VAULT_META_ID = 'vault_id';
export const VAULT_META_CHECK = 'dek_check';
/** The lease that serializes first-time key creation across processes. */
export const VAULT_INIT_LEASE = 'vault:init';

export const VAULT_NAMESPACE_PATTERN = /^[a-z][a-z0-9.-]{0,63}$/u;
export const VAULT_KEY_MAX_LENGTH = 512;
/** The serialized value, in UTF-8 bytes. */
export const VAULT_VALUE_MAX_BYTES = 64 * 1024;

export const VAULT_LEASE_TTL_MS = 30_000;
export const VAULT_LEASE_RENEW_MS = 10_000;
export const VAULT_LEASE_WAIT_MS = 35_000;
export const VAULT_LEASE_POLL_MS = 50;
export const VAULT_LEASE_JITTER_MS = 50;

export const VAULT_KEY_LOST_NOTICE =
  'The vault key is unavailable. Saved sign-ins were preserved. Restore the original key to unlock them.';

/** The Vault settings page's route, relative to the host `vault` mount. */
export const VAULT_SETTINGS_PATH = '/entries';
/** The same route as the cockpit requests it. */
export const VAULT_SETTINGS_ROUTE = `/api/plugins/vault${VAULT_SETTINGS_PATH}`;

/** The account vault's network operations, sent to the account's cloud host. */
export const VAULT_ACCOUNT_OPERATIONS = [
  'vault.list',
  'vault.get',
  'vault.put',
  'vault.delete',
  'vault.lease',
] as const;

/** The member's private vault network operations, sent to the account's cloud host. */
export const VAULT_MEMBER_OPERATIONS = [
  'vault.member.list',
  'vault.member.get',
  'vault.member.put',
  'vault.member.delete',
  'vault.member.lease',
] as const;

/**
 * Secrets the person saves from the composer: `secrets/<ALIAS>` holds `{value, purposes, allowedOrigins?,
 * allowedTargets?}`. po-profile resolves `{{ secrets.ALIAS }}` from it; keep the two names in step.
 */
export const VAULT_SECRETS_NAMESPACE = 'secrets';
/** A profile alias name, as `{{ secrets.NAME }}` accepts it. */
export const VAULT_SECRET_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/u;

/** The reserved value a mask stores. It hides a key from every lower layer; only `mask()` may write it. */
export const VAULT_MASK_FIELD = '$poVaultMask';
/** Layer prefixes in physical namespaces: `@<kind>-<digest>[_<env>]:<namespace>`. */
export const VAULT_LAYER_KINDS = { profile: 'p', user: 'u', workspace: 'w' } as const;
/** Hex characters of the owner digest kept in a layer prefix. */
export const VAULT_LAYER_DIGEST_LENGTH = 32;
