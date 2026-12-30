import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { VaultMemberTransport } from '../services/userVault/type';
import type { Vault } from '../services/vault/type';
import type {
  McpVault,
  VaultBroker,
  VaultEnvironments,
  PluginStorage,
  PluginEnvironmentVault,
  VaultSessionProfile,
  PluginVault,
} from '../services/vaultBroker/type';

/** Bound once at the host level; every workspace and session resolves the same vault. */
export const PO_VAULT_CONTRACT = defineServiceContract<Vault>()('po/vault', {
  scope: 'host',
  description: "This device's encrypted secret vault, layered over the signed-in account's shared entries.",
});

/**
 * The signed-in account's shared entries, bound by the host while it can reach the account. A host
 * that is not signed in binds nothing. Reads that cannot reach the account answer as if the entry is missing.
 */
export const PO_VAULT_ACCOUNT_CONTRACT = defineServiceContract<Vault>()('po/vault-account', {
  scope: 'host',
  description: "The signed-in account's shared vault entries; unbound while the host is signed out.",
});

/**
 * Reaches the cloud per-person vault partitions, bound by a host that is signed in. The signed-in person's
 * own partition needs no grant; anyone else's needs their live `po/grant/v1` grant and fails closed without one.
 */
export const PO_VAULT_MEMBER_CONTRACT = defineServiceContract<VaultMemberTransport>()('po/vault-member', {
  scope: 'host',
  description: 'Per-person cloud vault transport for user vault layers; unbound while the host is signed out.',
});

export const PO_VAULT_BROKER_CONTRACT = defineServiceContract<VaultBroker>()('po/vault-broker', {
  scope: 'host',
  description: 'Creates session-bound credential capabilities.',
});
export const PO_ENVIRONMENT_MCP_CONTRACT = defineServiceContract<McpVault>()('po/environment-mcp', {
  scope: 'session',
  description: 'MCP credentials for the current session.',
});
export const PO_ENVIRONMENT_MCP_ADMIN_CONTRACT = defineServiceContract<
  McpVault & {
    forTarget(id: string): Promise<McpVault>;
  }
>()('po/environment-mcp-admin', {
  scope: 'host',
  description: 'Default and action-scoped MCP credentials for workspace settings.',
});
export const PO_ENVIRONMENT_PROFILE_CONTRACT = defineServiceContract<Pick<Vault, 'get'>>()('po/environment-profile', {
  scope: 'session',
  description: 'Read-only profile secrets for the current session.',
});

export const PO_VAULT_ENVIRONMENTS_CONTRACT = defineServiceContract<VaultEnvironments>()('po/vault-environments', {
  scope: 'host',
  description: 'Validate and follow vault targets in the host environment catalog.',
});

export const PO_PLUGIN_VAULT_CONTRACT = defineServiceContract<PluginStorage>()('po/plugin-vault', {
  scope: 'host',
  description: 'Private storage for the verified plugin, shared across environments.',
});
export const PO_PLUGIN_ENVIRONMENT_VAULT_CONTRACT = defineServiceContract<PluginEnvironmentVault>()(
  'po/plugin-environment-vault',
  { scope: 'host', description: 'Private storage for the verified plugin in the host or session environment.' },
);

/**
 * The verified plugin's own namespace across every layer a session reaches: profile, user, workspace and host,
 * each with current environment over Default. Bound by the host; projected per session caller. No prompts.
 */
export const PO_SESSION_PLUGIN_VAULT_CONTRACT = defineServiceContract<PluginVault>()('po/session-plugin-vault', {
  scope: 'host',
  description: "The verified plugin's private namespace across profile, user, workspace and host vault layers.",
});
/** The verified plugin's own namespace in the workspace and host layers, for workspace and session code. */
export const PO_WORKSPACE_PLUGIN_VAULT_CONTRACT = defineServiceContract<PluginVault>()('po/workspace-plugin-vault', {
  scope: 'host',
  description: "The verified plugin's private namespace across workspace and host vault layers.",
});

/**
 * The applied agent profile, published by po-profile.
 * selected profile is not yet verified those layers fail closed instead of being skipped.
 */
export const PO_VAULT_SESSION_PROFILE_CONTRACT = defineServiceContract<VaultSessionProfile>()(
  'po/vault-session-profile',
  {
    scope: 'session',
    description: 'The applied agent profile that selects the profile vault layers (owned by po-profile).',
  },
);
