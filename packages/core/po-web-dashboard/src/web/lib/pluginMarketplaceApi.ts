import type { PluginMarketplaceCatalog } from '@agimon-ai/po-core/apiContracts';
import { pluginApiBase, pluginApiUrl } from '@agimon-ai/po-core/web';
import { browserTransport, fetchWithStepUp } from '@agimon-ai/po-web-security/browser';

import type {
  AgentPluginPin,
  ExternalPluginsView,
  InstallOperation,
  McpAuthorizationWire,
  McpCatalogWire,
  McpPluginOwner,
} from '../../types/plugins';
import type { PresetLayerRequest } from '../../types/settings';

/*
 * The Plugins page's reads and writes. The marketplace routes are the host's own (po-core
 * `pluginMarketplace` contracts); the Codex and Claude Code list is po-domain's `plugin-settings`
 * view, read as Settings > Codex and Claude plugins reads it; a plugin's MCP servers are po-mcp's
 * workspace catalog, read as the workspace MCP panel reads it. Neither package is a dependency, so a
 * host 404 can mean it is not installed.
 */

const UNREACHABLE = 'Po could not reach this computer.';

export type Result<T> = { ok: true; value: T } | { ok: false; error: string; ownerChanged?: boolean };

/** A catalog pointer is not approval. Only an authenticated fresh review admits an install. */
export type ReviewedRuntimePointer = {
  release: string;
  /** Admitted organization ID, not its display label. */ organization: string;
};
export type ReviewedRuntimeReview = ReviewedRuntimePointer & {
  name: string;
  version: string;
  publisher: string;
  description: string;
  organizationName?: string;
  capabilities: ['feedback.request'];
  browser: { sha256: string };
  grant: string;
};
export type ReviewedCatalog = Omit<PluginMarketplaceCatalog, 'layers'> & {
  sandboxPresetInstall?: boolean;
  layers: (PluginMarketplaceCatalog['layers'][number] & { reviewedRuntime?: unknown })[];
};

const RELEASE_DIGEST = /^[a-f0-9]{64}$/;
const REVIEWED_RUNTIME_ROUTE = '/api/settings/reviewed-runtime-plugins';
const nonempty = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= 2048;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function reviewedRuntimePointer(value: unknown): ReviewedRuntimePointer | undefined {
  return object(value) &&
    typeof value.release === 'string' &&
    RELEASE_DIGEST.test(value.release) &&
    nonempty(value.organization)
    ? { release: value.release, organization: value.organization }
    : undefined;
}

/** Deliberately supports only the capability with an implemented and reviewed cloud bridge. */
function reviewedRuntimeReview(value: Record<string, unknown>, release: string): ReviewedRuntimeReview | undefined {
  if (
    value.release !== release ||
    !nonempty(value.name) ||
    !nonempty(value.version) ||
    !nonempty(value.publisher) ||
    !nonempty(value.organization) ||
    !nonempty(value.description) ||
    (value.organizationName !== undefined && !nonempty(value.organizationName)) ||
    !Array.isArray(value.capabilities) ||
    value.capabilities.length !== 1 ||
    value.capabilities[0] !== 'feedback.request' ||
    !object(value.browser) ||
    typeof value.browser.sha256 !== 'string' ||
    !RELEASE_DIGEST.test(value.browser.sha256) ||
    typeof value.grant !== 'string' ||
    !RELEASE_DIGEST.test(value.grant)
  )
    return undefined;
  return value as unknown as ReviewedRuntimeReview;
}

export async function readReviewedRuntime(release: string): Promise<Result<ReviewedRuntimeReview>> {
  if (!RELEASE_DIGEST.test(release))
    return { ok: false, error: 'Invalid cloud release. Reload Plugins to review it again.' };
  try {
    const response = await fetchWithStepUp(REVIEWED_RUNTIME_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'review-release', release }),
    });
    const result = await bodyOf(response, (body) => reviewedRuntimeReview(body, release));
    return !result.ok && response.ok
      ? {
          ok: false,
          error: 'This cloud release has unsupported permissions or an invalid review. It cannot be installed.',
        }
      : result;
  } catch {
    return { ok: false, error: UNREACHABLE };
  }
}

export async function installReviewedRuntime(
  review: ReviewedRuntimeReview,
): Promise<Result<{ release: string; grant: string }>> {
  if (!reviewedRuntimeReview(review, review.release))
    return { ok: false, error: 'Review this cloud release again before installing.' };
  try {
    const response = await fetchWithStepUp(REVIEWED_RUNTIME_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'install-release',
        release: review.release,
        grant: review.grant,
        acceptedCapabilities: [...review.capabilities],
      }),
    });
    return await bodyOf(response, (body) =>
      body.release === review.release && body.grant === review.grant
        ? { release: review.release, grant: review.grant }
        : undefined,
    );
  } catch {
    return { ok: false, error: UNREACHABLE };
  }
}

async function bodyOf<T>(
  response: Response,
  pick: (body: Record<string, unknown>) => T | undefined,
): Promise<Result<T>> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : undefined;
  if (response.ok && record !== undefined) {
    const value = pick(record);
    if (value !== undefined) return { ok: true, value };
  }
  return {
    ok: false,
    ...(response.status === 409 && record?.code === 'MCP_PLUGIN_OWNER_CHANGED' ? { ownerChanged: true } : {}),
    error:
      typeof record?.error === 'string' && record.error !== ''
        ? record.error
        : `Po answered ${String(response.status)}.`,
  };
}

const isOperation = (body: Record<string, unknown>): InstallOperation | undefined =>
  typeof body.id === 'string' && typeof body.state === 'string' ? (body as unknown as InstallOperation) : undefined;

export async function readCatalog(): Promise<Result<ReviewedCatalog>> {
  try {
    const response = await browserTransport.fetch(pluginApiUrl({ scope: 'host' }, 'marketplace', '/catalog'));
    return await bodyOf(response, (body) =>
      Array.isArray(body.layers) &&
      (body.supportedScopes === undefined ||
        (Array.isArray(body.supportedScopes) &&
          body.supportedScopes.every((scope) => scope === 'host' || scope === 'workspace')))
        ? (body as unknown as ReviewedCatalog)
        : undefined,
    );
  } catch {
    return { ok: false, error: UNREACHABLE };
  }
}

/** Installs a curated layer by id only, then joins the preset `name` ('' is the scope's default). */
export async function startInstall(request: Omit<PresetLayerRequest, 'definition'>): Promise<Result<InstallOperation>> {
  try {
    const response = await fetchWithStepUp(pluginApiUrl({ scope: 'host' }, 'marketplace', '/installs'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    });
    return await bodyOf(response, isOperation);
  } catch {
    return { ok: false, error: UNREACHABLE };
  }
}

export async function readInstall(id: string): Promise<Result<InstallOperation>> {
  try {
    const response = await browserTransport.fetch(
      pluginApiUrl({ scope: 'host' }, 'marketplace', `/installs/${encodeURIComponent(id)}`),
    );
    return await bodyOf(response, isOperation);
  } catch {
    return { ok: false, error: UNREACHABLE };
  }
}

/** The computer's mount, or one workspace's. */
const scopeOf = (workspaceId: string | undefined) =>
  workspaceId === undefined ? ({ scope: 'host' } as const) : ({ scope: 'workspace', workspaceId } as const);

const isExternalView = (body: Record<string, unknown>): ExternalPluginsView | undefined =>
  Array.isArray(body.plugins) && Array.isArray(body.domains) ? (body as unknown as ExternalPluginsView) : undefined;

/** Codex and Claude Code plugins and their domains; only a missing optional host mount means an empty view. */
export async function readExternalPlugins(workspaceId?: string): Promise<Result<ExternalPluginsView>> {
  try {
    const response = await browserTransport.fetch(pluginApiUrl(scopeOf(workspaceId), 'plugin-settings', '/view'));
    if (workspaceId === undefined && response.status === 404) return { ok: true, value: { domains: [], plugins: [] } };
    return await bodyOf(response, isExternalView);
  } catch {
    return { ok: false, error: UNREACHABLE };
  }
}

export function agentPluginPin(value: unknown): AgentPluginPin | undefined {
  if (
    !object(value) ||
    !nonempty(value.origin) ||
    !nonempty(value.package) ||
    !nonempty(value.version) ||
    typeof value.integrity !== 'string' ||
    !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(value.integrity) ||
    !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(value.package) ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(value.version)
  )
    return undefined;
  try {
    const origin = new URL(value.origin);
    if (origin.protocol !== 'https:' || origin.username || origin.password || origin.origin !== value.origin)
      return undefined;
    return { origin: value.origin, package: value.package, version: value.version, integrity: value.integrity };
  } catch {
    return undefined;
  }
}

const EXTERNAL_CHANGES = {
  toggle: { method: 'POST', path: '/toggle' },
  update: { method: 'POST', path: '/update' },
  addToDomain: { method: 'POST', path: '/domain-plugins' },
  removeFromDomain: { method: 'DELETE', path: '/domain-plugins' },
  deletePlugin: { method: 'DELETE', path: '/plugins' },
} as const;

/** One po-domain write, step-up gated there; it answers with the whole view again. */
export async function changeExternalPlugin(
  change: keyof typeof EXTERNAL_CHANGES,
  body: Record<string, unknown>,
  workspaceId?: string,
): Promise<Result<ExternalPluginsView>> {
  const route = EXTERNAL_CHANGES[change];
  try {
    const response = await fetchWithStepUp(pluginApiUrl(scopeOf(workspaceId), 'plugin-settings', route.path), {
      method: route.method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return await bodyOf(response, isExternalView);
  } catch {
    return { ok: false, error: UNREACHABLE };
  }
}

const mcpUrl = (workspaceId: string, path: string, withQuery = false, environmentId?: string) =>
  pluginApiUrl(
    { scope: 'workspace', workspaceId },
    'mcp',
    path,
    withQuery ? { repositoryId: workspaceId, environmentId } : undefined,
  );

const isCatalog = (body: Record<string, unknown>): McpCatalogWire | undefined =>
  Array.isArray(body.servers) ? (body as unknown as McpCatalogWire) : undefined;
const isFlow = (body: Record<string, unknown>): McpAuthorizationWire | undefined =>
  typeof body.id === 'string' &&
  /^[a-f0-9-]{36}$/u.test(body.id) &&
  typeof body.status === 'string' &&
  ['starting', 'waiting', 'completed', 'cancelled', 'failed', 'expired'].includes(body.status) &&
  (body.authorizationUrl === undefined ||
    (typeof body.authorizationUrl === 'string' && /^https?:\/\//iu.test(body.authorizationUrl)))
    ? (body as unknown as McpAuthorizationWire)
    : undefined;

async function mcpPost<T>(
  workspaceId: string,
  path: string,
  body: Record<string, unknown>,
  pick: (body: Record<string, unknown>) => T | undefined,
): Promise<Result<T>> {
  try {
    const response = await fetchWithStepUp(mcpUrl(workspaceId, path), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repositoryId: workspaceId, ...body }),
    });
    return await bodyOf(response, pick);
  } catch {
    return { ok: false, error: UNREACHABLE };
  }
}

/** What the workspace last saw of each server; `undefined` when po-mcp is not installed. */
export async function readMcpCatalog(
  workspaceId: string,
  environmentId?: string,
): Promise<Result<McpCatalogWire | undefined>> {
  try {
    const response = await browserTransport.fetch(mcpUrl(workspaceId, '/repository', true, environmentId));
    if (response.status === 404) return { ok: true, value: undefined };
    return await bodyOf(response, isCatalog);
  } catch {
    return { ok: false, error: UNREACHABLE };
  }
}

export async function readSignInProfiles(): Promise<{ id: string; label: string }[] | undefined> {
  try {
    const response = await browserTransport.fetch(pluginApiBase({ scope: 'host' }, 'environment'));
    if (!response.ok) return undefined;
    const { profiles } = await response.json();
    if (
      !Array.isArray(profiles) ||
      !profiles.every(
        (p) =>
          typeof p?.id === 'string' &&
          p.id.trim() &&
          p.id.trim() === p.id &&
          typeof p.label === 'string' &&
          p.label.trim(),
      ) ||
      new Set(profiles.map((p) => p.id)).size !== profiles.length
    )
      return undefined;
    return profiles.filter((p) => p.id !== 'default').map(({ id, label }) => ({ id, label }));
  } catch {
    return undefined;
  }
}

/** Connects every server the workspace loads, so the states are current. Kept until approved visual migration completes. */
export const discoverMcp = (workspaceId: string) => mcpPost(workspaceId, '/repository/discover', {}, isCatalog);

const isTrimmedNonEmpty = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.trim() === value;

/** Checks one plugin-owned MCP server in one environment. Refuses incomplete input instead of running a workspace-wide check. */
export async function discoverMcpServer(
  workspaceId: string,
  environmentId: string,
  serverName: string,
  expectedPluginOwner: McpPluginOwner,
): Promise<Result<McpCatalogWire>> {
  if (!isTrimmedNonEmpty(workspaceId)) return { ok: false, error: 'A valid repositoryId is required.' };
  if (!isTrimmedNonEmpty(environmentId)) return { ok: false, error: 'A valid environmentId is required.' };
  if (!isTrimmedNonEmpty(serverName) || serverName.length > 160)
    return { ok: false, error: 'A valid serverName is required.' };
  if (
    !expectedPluginOwner ||
    !isTrimmedNonEmpty(expectedPluginOwner.pluginName) ||
    typeof expectedPluginOwner.pluginId !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(expectedPluginOwner.pluginId)
  )
    return { ok: false, error: 'A valid expected plugin owner is required.' };
  return mcpPost(
    workspaceId,
    '/repository/discover',
    {
      environmentId,
      serverName,
      expectedPluginOwner: {
        pluginName: expectedPluginOwner.pluginName,
        pluginId: expectedPluginOwner.pluginId,
      },
    },
    isCatalog,
  );
}

export const startMcpSignIn = (
  workspaceId: string,
  serverName: string,
  expectedPluginOwner: McpPluginOwner,
  environmentId: string,
) => mcpPost(workspaceId, '/repository/authorize', { serverName, expectedPluginOwner, environmentId }, isFlow);

export async function readMcpSignIn(
  workspaceId: string,
  flowId: string,
  cancel = false,
): Promise<Result<McpAuthorizationWire> & { missing?: boolean }> {
  try {
    const url = mcpUrl(workspaceId, '/repository/authorize/' + encodeURIComponent(flowId), true);
    const response = cancel ? await fetchWithStepUp(url, { method: 'DELETE' }) : await browserTransport.fetch(url);
    const result = await bodyOf(response, isFlow);
    return response.status === 404 ? { ...result, missing: true } : result;
  } catch {
    return { ok: false, error: UNREACHABLE };
  }
}

/** Stores one key in the Vault for the plugin's server. The value goes once and is never sent back. */
export const saveMcpKey = (
  workspaceId: string,
  serverName: string,
  name: string,
  value: string,
  expectedPluginOwner: McpPluginOwner,
  environmentId: string,
) =>
  mcpPost(workspaceId, '/repository/secrets', { serverName, name, value, expectedPluginOwner, environmentId }, (body) =>
    typeof body.name === 'string' ? body.name : undefined,
  );

/*
 * Which packages belong to a curated layer, so Settings can leave those pages to the plugin's own
 * page. Read once per page load from the host's catalog; until it answers (or if it never does),
 * nothing moves, so no page is ever unreachable.
 */
let curatedLayers: ReadonlyMap<string, ReviewedCatalog['layers'][number]> | undefined;
let packageTiers: ReadonlyMap<string, PluginMarketplaceCatalog['layers'][number]['tier']> | undefined;
let curatedLoad: Promise<void> | undefined;
let curatedRevision = 0;
const curatedListeners = new Set<() => void>();

export function subscribeCuratedLayers(listener: () => void): () => void {
  curatedListeners.add(listener);
  return () => curatedListeners.delete(listener);
}

export function curatedLayersRevision(): number {
  return curatedRevision;
}

function loadCuratedCatalog(): void {
  curatedLoad ??= readCatalog().then((read) => {
    if (!read.ok) return;
    curatedLayers = new Map(read.value.layers.flatMap((layer) => layer.packages.map((name) => [name, layer] as const)));
    const tiers = read.value.packageTiers;
    if (object(tiers) && !Array.isArray(tiers)) {
      const entries = Object.entries(tiers);
      if (entries.every(([, tier]) => ['core', 'foundation', 'default', 'mode', 'plugin'].includes(tier))) {
        packageTiers = new Map(entries);
      }
    }
    curatedRevision += 1;
    for (const listener of curatedListeners) listener();
  });
}

/** Undefined for older hosts and when the host has not provided valid classification data. */
export function packageTierOf(
  packageName: string | undefined,
): PluginMarketplaceCatalog['layers'][number]['tier'] | undefined {
  loadCuratedCatalog();
  if (packageName === undefined || packageTiers === undefined) return undefined;
  return packageTiers.get(packageName) ?? curatedLayers?.get(packageName)?.tier ?? 'plugin';
}

/** The curated layer a package belongs to; starts the one catalog read on first use. */
export function curatedLayerOf(packageName: string | undefined, installedOnly = false): string | undefined {
  loadCuratedCatalog();
  const layer = packageName === undefined ? undefined : curatedLayers?.get(packageName);
  return installedOnly && !layer?.installed ? undefined : layer?.id;
}

export async function installSandboxPreset(
  preset: string,
  expectedHash: string,
  plugin: string,
  version: string,
): Promise<Result<string>> {
  try {
    const response = await fetchWithStepUp('/api/settings/runtime-plugins', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'install-preset', preset, expectedHash, plugin, version }),
    });
    return await bodyOf(response, (body) =>
      body.preset === preset &&
      nonempty(body.hash) &&
      object(body.installed) &&
      body.installed.name === plugin &&
      body.installed.version === version &&
      body.installed.scope === 'registry' &&
      nonempty(body.installed.installGen) &&
      body.layer === 'sandbox-' + plugin + '-' + body.installed.installGen
        ? body.layer
        : undefined,
    );
  } catch {
    return { ok: false, error: UNREACHABLE };
  }
}
