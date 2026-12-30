import { t } from '@agimon-ai/po-core/web';

import type { ExternalServerStatus, McpCatalogWire, McpPluginOwner } from '../../types/plugins';
import { externalServerRows } from './catalogEntries';
import { discoverMcpServer, readMcpCatalog, readSignInProfiles, type Result } from './pluginMarketplaceApi';

export const DEFAULT_ENVIRONMENT_ID = 'default';

const PLUGIN_ID_PATTERN = /^[a-f0-9]{64}$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export interface EnvironmentProfile {
  id: string;
  label: string;
}

export type SavedAuthState = 'saved-direct' | 'saved-inherited' | 'none' | 'unavailable';

export interface SavedAuthStatus {
  state: SavedAuthState;
  label: string;
  inheritedFrom?: 'default';
}

export interface ConnectionStatus {
  state: ExternalServerStatus;
  missingKeys: readonly string[];
  error?: string;
}

export type AccountIdentity =
  | { kind: 'verified'; subject: string; issuer: string; label: string }
  | { kind: 'unverified'; label: string }
  | { kind: 'none' };

/**
 * Per-environment view for one plugin-owned MCP server.
 * Saved authentication, connection status, and account identity are kept strictly separate.
 */
export interface ServerEnvironmentAuth {
  serverName: string;
  environment: {
    id: string;
    label: string;
    isDefault: boolean;
  };
  savedAuth: SavedAuthStatus;
  connection: ConnectionStatus;
  account: AccountIdentity;
  oauthEligible: boolean;
  ownerVerified: boolean;
  pluginOwner?: McpPluginOwner;
  canCheck: boolean;
}

export interface PluginEnvironmentAuthSnapshot {
  repositoryId: string;
  pluginName: string;
  serverName: string;
  environments: ServerEnvironmentAuth[];
  profilesUnavailable?: boolean;
}

export function isValidPluginOwner(owner: McpPluginOwner | undefined): owner is McpPluginOwner {
  return (
    owner !== undefined &&
    typeof owner.pluginName === 'string' &&
    owner.pluginName.trim().length > 0 &&
    owner.pluginName.trim() === owner.pluginName &&
    typeof owner.pluginId === 'string' &&
    PLUGIN_ID_PATTERN.test(owner.pluginId)
  );
}

/** Never leak raw UUIDs into user-facing environment names. */
export function environmentDisplayLabel(profile: EnvironmentProfile): string {
  if (profile.id === DEFAULT_ENVIRONMENT_ID) {
    return t('webDashboard.plugins.signIn.all', 'All environments (Default)');
  }
  const trimmed = profile.label.trim();
  if (trimmed === '' || UUID_PATTERN.test(trimmed)) {
    return t('webDashboard.plugins.signIn.unnamedEnvironment', 'Unnamed environment');
  }
  return trimmed;
}

export function accountIdentityOf(
  verifiedIdentity: { subject?: unknown; issuer?: unknown } | undefined,
): AccountIdentity {
  if (
    verifiedIdentity &&
    typeof verifiedIdentity.subject === 'string' &&
    verifiedIdentity.subject.trim() !== '' &&
    typeof verifiedIdentity.issuer === 'string' &&
    verifiedIdentity.issuer.trim() !== ''
  ) {
    const subject = verifiedIdentity.subject.trim();
    const issuer = verifiedIdentity.issuer.trim();
    return {
      kind: 'verified',
      subject,
      issuer,
      label: t('webDashboard.plugins.signIn.account', '{subject} at {issuer}', { subject, issuer }),
    };
  }
  return {
    kind: 'unverified',
    label: t('webDashboard.plugins.signIn.unverified', 'Account not verified'),
  };
}

function unavailableEntry(serverName: string, environment: EnvironmentProfile): ServerEnvironmentAuth {
  const isDefault = environment.id === DEFAULT_ENVIRONMENT_ID;
  return {
    serverName,
    environment: {
      id: environment.id,
      label: environmentDisplayLabel(environment),
      isDefault,
    },
    savedAuth: {
      state: 'unavailable',
      label: t('webDashboard.plugins.signIn.unavailable', 'Unavailable'),
    },
    connection: {
      state: 'not-checked',
      missingKeys: [],
    },
    account: { kind: 'none' },
    oauthEligible: false,
    ownerVerified: false,
    canCheck: false,
  };
}

/**
 * Evaluates saved authentication, connection status, and account identity for one server in one
 * environment while preserving repository, plugin owner, ambiguity, and grant environment guards.
 */
export function evaluateServerEnvironmentAuth({
  repositoryId,
  pluginName,
  serverName,
  expectedOwner,
  environment,
  catalog,
}: {
  repositoryId: string;
  pluginName: string;
  serverName: string;
  expectedOwner?: McpPluginOwner;
  environment: EnvironmentProfile;
  catalog: McpCatalogWire | undefined;
}): ServerEnvironmentAuth {
  if (!catalog || catalog.repositoryId !== repositoryId) {
    return unavailableEntry(serverName, environment);
  }
  const row = externalServerRows([serverName], catalog, pluginName)[0];
  const matches = catalog.servers.filter((candidate) => candidate.name === serverName);
  const rawServer = matches.length === 1 ? matches[0] : undefined;
  const owner = row?.pluginOwner;
  if (
    !row ||
    !rawServer ||
    !isValidPluginOwner(owner) ||
    owner.pluginName !== pluginName ||
    (expectedOwner !== undefined &&
      (!isValidPluginOwner(expectedOwner) ||
        owner.pluginName !== expectedOwner.pluginName ||
        owner.pluginId !== expectedOwner.pluginId))
  ) {
    return unavailableEntry(serverName, environment);
  }

  const signIn = rawServer.signIn;
  if (
    signIn !== undefined &&
    (signIn.environmentId !== environment.id ||
      (signIn.grant?.environmentId !== environment.id && signIn.grant?.environmentId !== DEFAULT_ENVIRONMENT_ID))
  ) {
    return unavailableEntry(serverName, environment);
  }

  const isDefault = environment.id === DEFAULT_ENVIRONMENT_ID;
  const label = environmentDisplayLabel(environment);

  let savedAuth: SavedAuthStatus;
  let account: AccountIdentity;
  if (!signIn) {
    savedAuth = {
      state: 'none',
      label: t('webDashboard.plugins.envAuth.noSavedSignIn', 'No saved sign-in'),
    };
    account = { kind: 'none' };
  } else if (signIn.grant.environmentId === environment.id) {
    savedAuth = {
      state: 'saved-direct',
      label: t('webDashboard.plugins.envAuth.savedFor', 'Saved for {environment}', { environment: label }),
    };
    account = accountIdentityOf(signIn.grant.verifiedIdentity);
  } else {
    savedAuth = {
      state: 'saved-inherited',
      inheritedFrom: DEFAULT_ENVIRONMENT_ID,
      label: t('webDashboard.plugins.envAuth.inheritedFromDefault', 'Inherited from Default'),
    };
    account = accountIdentityOf(signIn.grant.verifiedIdentity);
  }

  return {
    serverName,
    environment: { id: environment.id, label, isDefault },
    savedAuth,
    connection: {
      state: row.status,
      missingKeys: row.missingKeys,
      ...(row.error === undefined ? {} : { error: row.error }),
    },
    account,
    oauthEligible: row.oauthEligible === true,
    ownerVerified: true,
    pluginOwner: owner,
    canCheck: true,
  };
}

/**
 * Automatic read-only refresh of one server's saved authentication, connection status, and account
 * identity across every environment profile plus Default. Never calls POST discover.
 */
export async function readPluginEnvironmentAuthSnapshot({
  repositoryId,
  pluginName,
  serverName,
  expectedOwner,
  readProfiles = readSignInProfiles,
  readCatalog = readMcpCatalog,
}: {
  repositoryId: string;
  pluginName: string;
  serverName: string;
  expectedOwner?: McpPluginOwner;
  readProfiles?: () => Promise<EnvironmentProfile[] | undefined>;
  readCatalog?: (workspaceId: string, environmentId?: string) => Promise<Result<McpCatalogWire | undefined>>;
}): Promise<PluginEnvironmentAuthSnapshot> {
  const profiles = await readProfiles();
  if (!profiles) {
    return {
      repositoryId,
      pluginName,
      serverName,
      environments: [],
      profilesUnavailable: true,
    };
  }
  const allProfiles: EnvironmentProfile[] = [
    ...profiles.filter((profile) => profile.id !== DEFAULT_ENVIRONMENT_ID),
    {
      id: DEFAULT_ENVIRONMENT_ID,
      label: t('webDashboard.plugins.signIn.all', 'All environments (Default)'),
    },
  ];
  const environments = await Promise.all(
    allProfiles.map(async (environment) => {
      const result = await readCatalog(repositoryId, environment.id);
      return evaluateServerEnvironmentAuth({
        repositoryId,
        pluginName,
        serverName,
        environment,
        catalog: result.ok ? result.value : undefined,
        ...(expectedOwner === undefined ? {} : { expectedOwner }),
      });
    }),
  );
  return {
    repositoryId,
    pluginName,
    serverName,
    environments,
  };
}

/**
 * Runs a single per-server, per-environment check via POST /repository/discover with body
 * { repositoryId, environmentId, serverName, expectedPluginOwner }. Never triggers workspace-wide checks.
 */
export async function checkPluginServerEnvironment({
  repositoryId,
  environment,
  serverName,
  expectedPluginOwner,
  discoverServer = discoverMcpServer,
}: {
  repositoryId: string;
  environment: EnvironmentProfile;
  serverName: string;
  expectedPluginOwner: McpPluginOwner;
  discoverServer?: typeof discoverMcpServer;
}): Promise<Result<ServerEnvironmentAuth>> {
  if (!repositoryId.trim() || repositoryId.trim() !== repositoryId) {
    return { ok: false, error: 'A valid repositoryId is required.' };
  }
  if (!environment.id.trim() || environment.id.trim() !== environment.id) {
    return { ok: false, error: 'A valid environmentId is required.' };
  }
  if (!serverName.trim() || serverName.trim() !== serverName || serverName.length > 160) {
    return { ok: false, error: 'A valid serverName is required.' };
  }
  if (!isValidPluginOwner(expectedPluginOwner)) {
    return { ok: false, error: 'A valid expected plugin owner is required.' };
  }
  const response = await discoverServer(repositoryId, environment.id, serverName, expectedPluginOwner);
  if (!response.ok) return response;

  const evaluated = evaluateServerEnvironmentAuth({
    repositoryId,
    pluginName: expectedPluginOwner.pluginName,
    serverName,
    expectedOwner: expectedPluginOwner,
    environment,
    catalog: response.value,
  });
  if (!evaluated.ownerVerified) {
    return {
      ok: false,
      ownerChanged: true,
      error: t(
        'webDashboard.plugins.envAuth.ownerChanged',
        'This server changed. Refresh and check this server again before continuing.',
      ),
    };
  }
  return { ok: true, value: evaluated };
}
