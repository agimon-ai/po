import { t } from '@agimon-ai/po-core/native';
import { REMOTE_API_ROUTE, TRUSTED_DEVICES_ROUTE } from '@agimon-ai/po-remote/remoteContract';
import { type RemoteAccessStateView } from '@agimon-ai/po-remote/remoteContract';
import {
  repositorySettingsViewFromWire,
  settingsConfigViewFromWire,
  settingsWriteToWire,
  validProviderFeatures,
} from '@agimon-ai/po-web-dashboard/core';
import {
  AUTH_LOGINS_API_ROUTE,
  AUTH_PROVIDERS_API_ROUTE,
  type AuthMethodType,
  type CatalogLayer,
  type ExternalPluginsView,
  type InstallOperation,
  type LoginFlowSnapshot,
  type ProviderAuthSummary,
  type PresetCreateRequest,
  type PresetLayerRequest,
  type PresetScope,
  type PresetWriteRequest,
  SETTINGS_PRESETS_API_ROUTE,
  type SettingsPresetsView,
  type RepositorySelectionWriteRequest,
  type RepositorySettingsView,
  SETTINGS_CONFIG_API_ROUTE,
  SETTINGS_IMAGES_API_ROUTE,
  SETTINGS_MODELS_API_ROUTE,
  SETTINGS_MODEL_TIERS_API_ROUTE,
  MODEL_TIER_NAMES,
  type ModelTiersView,
  SETTINGS_REPOSITORIES_API_ROUTE,
  SETTINGS_REPOSITORY_API_ROUTE,
  SETTINGS_REPOSITORY_SELECTION_API_ROUTE,
  SETTINGS_VALUE_API_ROUTE,
  type SettingsBatchWriteRequest,
  type SettingsConfigView,
  type SettingsImagesView,
  type SettingsImagesWriteRequest,
  type SettingsModel,
  type SettingsRepository,
} from '@agimon-ai/po-web-dashboard/types';
import { Record as EffectRecord, Result, Schema } from 'effect';

// The shell's own transport: Settings reaches `/api/remote`, which compositions may not.
import { hostApiTransport, settingsTransportForHost } from '../apiTransport';

const encodeJson = Schema.encodeResult(Schema.fromJsonString(Schema.Unknown));
const encodeBody = (value: unknown): string => Result.getOrThrow(encodeJson(value));

/**
 * The Settings tab's requests over the phone's sealed channel: the same routes and replies the web
 * settings pages use. Gated writes (provider sign-in and out, revokes) prompt Face ID through the
 * transport when the host asks for it. A `hostId` sends the call to that computer only; with several
 * paired, Settings always names one, so a call never lands on whichever computer connected last.
 */

export type Result<T> = T | { error: string; status?: number };

const unanswered = () => t('native.settingsApi.unanswered', 'The request did not reach Po on your computer.');
const JSON_HEADERS = { 'content-type': 'application/json' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A plugin route that answers 404, or with the SPA shell, belongs to a package this host does not run. */
export const NOT_INSTALLED = 'not-installed';

/**
 * One shape for every call: a failed send, a non-2xx answer, and a 2xx body without the field all become `{ error }`.
 * `missing` names the error a plugin route gives when its package is not installed.
 */
async function request<T>(
  input: string,
  init: RequestInit | undefined,
  pick: (body: Record<string, unknown>) => T | undefined,
  hostId?: string,
  missing?: string,
): Promise<Result<T>> {
  let response: Response;
  try {
    response = await (hostId === undefined ? hostApiTransport : settingsTransportForHost(hostId))(input, init);
  } catch (error) {
    return { error: error instanceof Error ? error.message : unanswered() };
  }
  const body: unknown = await response.json().catch(() => undefined);
  if (response.ok && isRecord(body)) {
    const picked = pick(body);
    if (picked !== undefined) return picked;
  }
  if (missing !== undefined && (response.status === 404 || (response.ok && !isRecord(body))))
    return { error: missing, status: response.status };
  // A computer reached through Po Cloud keeps its remote access to itself: the same quiet answer, not a failure.
  if (missing === NO_REMOTE_ACCESS && response.status === 403) return { error: missing, status: response.status };
  if (response.status === 0) return { error: unanswered(), status: response.status };
  return {
    status: response.status,
    error:
      isRecord(body) && typeof body.error === 'string' && !(response.ok && body.error === missing)
        ? body.error
        : t('native.settingsApi.status', 'Po answered {status}.', { status: String(response.status) }),
  };
}

const ok = () => ({ ok: true as const });
const pickFlow = (body: Record<string, unknown>) =>
  isRecord(body.flow) ? { flow: body.flow as unknown as LoginFlowSnapshot } : undefined;

function isAuthMethodType(value: unknown): value is AuthMethodType {
  return value === 'api_key' || value === 'oauth';
}

function isProvider(value: unknown): value is ProviderAuthSummary {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    Array.isArray(value.methods) &&
    value.methods.every(
      (method: unknown) => isRecord(method) && isAuthMethodType(method.type) && typeof method.label === 'string',
    ) &&
    (value.authenticated === undefined ||
      (isRecord(value.authenticated) &&
        isAuthMethodType(value.authenticated.type) &&
        (value.authenticated.source === undefined || typeof value.authenticated.source === 'string'))) &&
    validProviderFeatures(value.poFeatures) &&
    (value.kind === undefined || value.kind === 'po-feature')
  );
}

export function listProviders(hostId?: string): Promise<Result<{ providers: ProviderAuthSummary[] }>> {
  return request(
    AUTH_PROVIDERS_API_ROUTE,
    undefined,
    (body) =>
      Array.isArray(body.providers) && body.providers.every(isProvider) ? { providers: body.providers } : undefined,
    hostId,
  );
}

export interface ProviderSharingSettings {
  providers: { id: string; shared: boolean }[];
  peers: { hostId: string; machineName?: string; status: 'ok' | 'unreachable' | 'no-https' }[];
}

/** Sharing is deliberately read-only on the phone, even for locally paired hosts. */
export function readProviderSharing(hostId?: string): Promise<Result<{ settings: ProviderSharingSettings }>> {
  return request(
    '/api/plugins/gateway/settings',
    undefined,
    (body) =>
      Array.isArray(body.providers) &&
      body.providers.every(
        (provider: unknown): provider is ProviderSharingSettings['providers'][number] =>
          isRecord(provider) && typeof provider.id === 'string' && typeof provider.shared === 'boolean',
      ) &&
      Array.isArray(body.peers) &&
      body.peers.every(
        (peer: unknown): peer is ProviderSharingSettings['peers'][number] =>
          isRecord(peer) &&
          typeof peer.hostId === 'string' &&
          (peer.machineName === undefined || typeof peer.machineName === 'string') &&
          (peer.status === 'ok' || peer.status === 'unreachable' || peer.status === 'no-https'),
      )
        ? { settings: { providers: body.providers, peers: body.peers } }
        : undefined,
    hostId,
    NOT_INSTALLED,
  );
}

export function startLogin(
  providerId: string,
  type: AuthMethodType,
  hostId?: string,
): Promise<Result<{ flow: LoginFlowSnapshot }>> {
  return request(
    AUTH_LOGINS_API_ROUTE,
    { method: 'POST', headers: JSON_HEADERS, body: encodeBody({ providerId, type }) },
    pickFlow,
    hostId,
  );
}

export function readLogin(flowId: string, hostId?: string): Promise<Result<{ flow: LoginFlowSnapshot }>> {
  return request(`${AUTH_LOGINS_API_ROUTE}/${encodeURIComponent(flowId)}`, undefined, pickFlow, hostId);
}

export function answerLogin(
  flowId: string,
  promptId: string,
  value: string,
  hostId?: string,
): Promise<Result<{ flow: LoginFlowSnapshot }>> {
  return request(
    `${AUTH_LOGINS_API_ROUTE}/${encodeURIComponent(flowId)}/answer`,
    { method: 'POST', headers: JSON_HEADERS, body: encodeBody({ promptId, value }) },
    pickFlow,
    hostId,
  );
}

export function cancelLogin(flowId: string, hostId?: string): Promise<Result<{ flow: LoginFlowSnapshot }>> {
  return request(`${AUTH_LOGINS_API_ROUTE}/${encodeURIComponent(flowId)}`, { method: 'DELETE' }, pickFlow, hostId);
}

export function logoutProvider(providerId: string, hostId?: string): Promise<Result<{ ok: true }>> {
  return request(`${AUTH_PROVIDERS_API_ROUTE}/${encodeURIComponent(providerId)}`, { method: 'DELETE' }, ok, hostId);
}

/** What `readRemote` answers for a host with no remote access this phone may read, such as Po Cloud or a computer reached through it. Not a failure. */
export const NO_REMOTE_ACCESS = 'This host has no remote access settings.';

export function readRemote(hostId?: string): Promise<Result<{ state: RemoteAccessStateView }>> {
  return request(
    REMOTE_API_ROUTE,
    undefined,
    (body) => (isRecord(body.state) ? { state: body.state as unknown as RemoteAccessStateView } : undefined),
    hostId,
    NO_REMOTE_ACCESS,
  );
}

/** The host answers before it closes the tunnel carrying this phone, so success means "closing". */
export function disableRemote(hostId?: string): Promise<Result<{ ok: true }>> {
  return request(`${REMOTE_API_ROUTE}/disable`, { method: 'POST' }, ok, hostId);
}

export function endRemoteSession(id: string, hostId?: string): Promise<Result<{ ok: true }>> {
  return request(
    `${REMOTE_API_ROUTE}/devices/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
    (body) => (isRecord(body.state) ? ok() : undefined),
    hostId,
  );
}

export function revokeTrustedDevice(deviceId: string, hostId?: string): Promise<Result<{ ok: true }>> {
  return request(`${TRUSTED_DEVICES_ROUTE}/${encodeURIComponent(deviceId)}`, { method: 'DELETE' }, ok, hostId);
}

/** A host settings route scoped to one workspace, as the web settings pages address it. */
function workspaceRoute(route: string, workspaceId: string): string {
  return route.replace('/api/', `/api/workspaces/${encodeURIComponent(workspaceId)}/`);
}

const pickConfig = (body: Record<string, unknown>) =>
  isRecord(body.hashes) && isRecord(body.values) ? { config: settingsConfigViewFromWire(body) } : undefined;

/** The values of `keys` at global scope, or as one workspace's repository reads them. */
export function readSettingsConfig(
  keys: readonly string[],
  workspace?: { workspaceId: string; repoRoot: string },
  hostId?: string,
): Promise<Result<{ config: SettingsConfigView }>> {
  const query = [
    `repoRoot=${encodeURIComponent(workspace?.repoRoot ?? '')}`,
    ...keys.map((key) => `key=${encodeURIComponent(key)}`),
  ];
  const route = workspace
    ? workspaceRoute(SETTINGS_CONFIG_API_ROUTE, workspace.workspaceId)
    : SETTINGS_CONFIG_API_ROUTE;
  return request(`${route}?${query.join('&')}`, undefined, pickConfig, hostId);
}

/** One atomic write of every edit; a stale `expectedHash` is refused and the caller reads again. */
export function writeSettingsValues(
  write: SettingsBatchWriteRequest,
  workspaceId?: string,
  hostId?: string,
): Promise<Result<{ config: SettingsConfigView }>> {
  if (write.scope === 'repository' && workspaceId === undefined)
    return Promise.resolve({ error: t('native.settingsApi.chooseWorkspace', 'Choose an admitted workspace.') });
  return request(
    write.scope === 'repository' && workspaceId !== undefined
      ? workspaceRoute(SETTINGS_VALUE_API_ROUTE, workspaceId)
      : SETTINGS_VALUE_API_ROUTE,
    { method: 'PUT', headers: JSON_HEADERS, body: encodeBody(settingsWriteToWire(write)) },
    pickConfig,
    hostId,
  );
}

/** The models a picker offers. None is not an error: those fields fall back to free text. */
export async function listSettingsModels(hostId?: string): Promise<readonly SettingsModel[]> {
  const listed = await request(
    SETTINGS_MODELS_API_ROUTE,
    undefined,
    (body) => (Array.isArray(body.models) ? { models: body.models as SettingsModel[] } : undefined),
    hostId,
  );
  return 'models' in listed ? listed.models : [];
}

/** One tier entry from the wire, or undefined when it is not the shape the route answers. */
function modelTierFrom(value: unknown): ModelTiersView[keyof ModelTiersView] | undefined {
  if (value === undefined) return { models: [] };
  if (!isRecord(value) || !Array.isArray(value.models) || !value.models.every((model) => typeof model === 'string'))
    return undefined;
  return {
    models: value.models as string[],
    ...(typeof value.thinking === 'string' ? { thinking: value.thinking } : {}),
  } as ModelTiersView[keyof ModelTiersView];
}

const pickModelTiers = (body: Record<string, unknown>): { tiers: ModelTiersView } | undefined => {
  if (!isRecord(body.tiers)) return undefined;
  const source = body.tiers;
  const tiers = {} as ModelTiersView;
  for (const tier of MODEL_TIER_NAMES) {
    const entry = modelTierFrom(source[tier]);
    if (entry === undefined) return undefined;
    tiers[tier] = entry;
  }
  return { tiers };
};

/** The host's background model tiers, every tier present, from the same route the web Model tiers page reads. */
export function readModelTiers(hostId?: string): Promise<Result<{ tiers: ModelTiersView }>> {
  return request(SETTINGS_MODEL_TIERS_API_ROUTE, undefined, pickModelTiers, hostId);
}

const pickImages = (body: Record<string, unknown>) =>
  typeof body.autoResize === 'boolean' ? { images: body as unknown as SettingsImagesView } : undefined;

export function readImageSettings(hostId?: string): Promise<Result<{ images: SettingsImagesView }>> {
  return request(SETTINGS_IMAGES_API_ROUTE, undefined, pickImages, hostId);
}

export function writeImageSettings(
  write: SettingsImagesWriteRequest,
  hostId?: string,
): Promise<Result<{ images: SettingsImagesView }>> {
  return request(
    SETTINGS_IMAGES_API_ROUTE,
    { method: 'PUT', headers: JSON_HEADERS, body: encodeBody(write) },
    pickImages,
    hostId,
  );
}

export function listRepositories(hostId?: string): Promise<Result<{ repositories: SettingsRepository[] }>> {
  return request(
    SETTINGS_REPOSITORIES_API_ROUTE,
    undefined,
    (body) =>
      Array.isArray(body.repositories) ? { repositories: body.repositories as SettingsRepository[] } : undefined,
    hostId,
  );
}

const pickRepository = (body: Record<string, unknown>) =>
  typeof body.hash === 'string' && isRecord(body.selection)
    ? { settings: repositorySettingsViewFromWire(body) }
    : undefined;

export function readRepositorySettings(
  repositoryId: string,
  hostId?: string,
): Promise<Result<{ settings: RepositorySettingsView }>> {
  return request(workspaceRoute(SETTINGS_REPOSITORY_API_ROUTE, repositoryId), undefined, pickRepository, hostId);
}

/** An optimistic write: a stale `expectedHash` is refused, and the caller reads again. */
export function writeRepositorySelection(
  write: RepositorySelectionWriteRequest,
  hostId?: string,
): Promise<Result<{ settings: RepositorySettingsView }>> {
  return request(
    workspaceRoute(SETTINGS_REPOSITORY_SELECTION_API_ROUTE, write.repositoryId),
    { method: 'PUT', headers: JSON_HEADERS, body: encodeBody(write) },
    pickRepository,
    hostId,
  );
}

/*
 * The Plugins screens: the host's curated catalog, installs and preset membership, as the web Plugins
 * page reads and writes them. An install always runs on the computer; the phone sends only a curated
 * layer id, and the write is step-up gated at the hub, so Face ID may sit inside the call.
 */
export type NativeCatalog = {
  layers: CatalogLayer[];
  packageTiers?: Readonly<Record<string, CatalogLayer['tier']>>;
};

const MARKETPLACE_ROUTE = '/api/plugins/marketplace';

export function readCatalog(hostId?: string): Promise<Result<NativeCatalog>> {
  return request(
    `${MARKETPLACE_ROUTE}/catalog`,
    undefined,
    (body) => {
      if (!Array.isArray(body.layers)) return undefined;
      const tiers = body.packageTiers;
      const result: NativeCatalog = { layers: body.layers as CatalogLayer[] };
      if (
        tiers &&
        typeof tiers === 'object' &&
        !Array.isArray(tiers) &&
        EffectRecord.values(tiers).every((tier) => ['core', 'foundation', 'default', 'mode', 'plugin'].includes(tier))
      ) {
        result.packageTiers = tiers as NativeCatalog['packageTiers'];
      }
      return result;
    },
    hostId,
  );
}

const pickOperation = (body: Record<string, unknown>) =>
  typeof body.id === 'string' && typeof body.state === 'string'
    ? { operation: body as unknown as InstallOperation }
    : undefined;

/** Installs when needed and joins `name` ('' is the scope's default preset). */
export function startInstall(
  install: { layer: string; scope: PresetScope; name: string; expectedHash: string },
  hostId?: string,
): Promise<Result<{ operation: InstallOperation }>> {
  return request(
    `${MARKETPLACE_ROUTE}/installs`,
    { method: 'POST', headers: JSON_HEADERS, body: encodeBody(install) },
    pickOperation,
    hostId,
  );
}

export function readInstall(id: string, hostId?: string): Promise<Result<{ operation: InstallOperation }>> {
  return request(`${MARKETPLACE_ROUTE}/installs/${encodeURIComponent(id)}`, undefined, pickOperation, hostId);
}

function presetRoute(operation: string, scope: PresetScope): string {
  const route = `${SETTINGS_PRESETS_API_ROUTE}${operation ? `/${operation}` : ''}`;
  return scope === 'host' ? route : workspaceRoute(route, scope.slice('workspace:'.length));
}

const pickPresets = (body: Record<string, unknown>) =>
  Array.isArray(body.presets) ? { presets: body as unknown as SettingsPresetsView } : undefined;

export function readPresets(scope: PresetScope, hostId?: string): Promise<Result<{ presets: SettingsPresetsView }>> {
  return request(presetRoute('', scope), undefined, pickPresets, hostId);
}

/** Codex and Claude Code plugins and their domains; none when po-domain is not installed. */
export async function readExternalPlugins(hostId?: string): Promise<Result<{ external: ExternalPluginsView }>> {
  const read = await request(
    '/api/plugins/plugin-settings/view',
    undefined,
    (body) =>
      Array.isArray(body.plugins) && Array.isArray(body.domains)
        ? { external: body as unknown as ExternalPluginsView }
        : undefined,
    hostId,
    NOT_INSTALLED,
  );
  return 'error' in read && read.error === NOT_INSTALLED ? { external: { domains: [], plugins: [] } } : read;
}

/** One preset edit; a stale `expectedHash` is refused with the presets as they are now. */
export function editPreset(
  operation: 'create' | 'remove-layer' | 'delete' | 'default',
  edit: PresetWriteRequest | PresetLayerRequest | PresetCreateRequest,
  hostId?: string,
): Promise<Result<{ presets: SettingsPresetsView }>> {
  return request(
    presetRoute(operation === 'default' ? '' : operation, edit.scope),
    {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: encodeBody(operation === 'default' ? { ...edit, defaultPreset: edit.name } : edit),
    },
    pickPresets,
    hostId,
  );
}

/*
 * The person's own MCP servers, as the web's Settings, MCP servers page reads and writes them. Global
 * scope: the phone has no repository settings, so a server added here is available in every repository.
 * These shapes mirror po-mcp's wire types; the hub validates every field again.
 */
const MCP_SERVERS_ROUTE = '/api/plugins/mcp/servers';

export interface McpConfiguredServer {
  name: string;
  kind: 'remote' | 'local';
  /** The URL, or the command without its arguments. */
  target: string;
}

export type McpServerEntry = { type: 'http'; url: string } | { command: string; args: string[] };

export function listMcpServers(hostId?: string): Promise<Result<{ servers: McpConfiguredServer[] }>> {
  return request(
    `${MCP_SERVERS_ROUTE}/host`,
    undefined,
    (body) => (Array.isArray(body.servers) ? { servers: body.servers as McpConfiguredServer[] } : undefined),
    hostId,
  );
}

/** Step-up gated at the hub, so Face ID may sit inside this call. `trusted` is the confirmation a local command needs. */
export function addMcpServer(
  name: string,
  entry: McpServerEntry,
  trusted: boolean,
  hostId?: string,
): Promise<Result<{ ok: true }>> {
  return request(
    MCP_SERVERS_ROUTE,
    { method: 'POST', headers: JSON_HEADERS, body: encodeBody({ scope: 'host', name, entry, trusted }) },
    ok,
    hostId,
  );
}

/** The layout choice the host resolved for this phone, re-read after Appearance saves `native.template`. */
export function readNativeTemplateChoice(hostId?: string): Promise<Result<{ nativeTemplate: unknown }>> {
  return request(
    '/api/compositions?client=native',
    undefined,
    (body) => ({ nativeTemplate: body.nativeTemplate }),
    hostId,
  );
}

/*
 * One workspace's synced MCP catalog, as po-mcp's repository panel reads it. These shapes mirror
 * po-mcp's wire types; discovery contacts every configured server, so it is step-up gated.
 */
export interface McpCatalogServer {
  name: string;
  state: 'not-connected' | 'connecting' | 'connected' | 'degraded' | 'needs-auth' | 'failed' | 'closed';
  tools: readonly { name: string }[];
  error?: string;
}

export interface McpCatalog {
  repositoryId: string;
  sync: { fresh: boolean; reasons: readonly string[] };
  servers: readonly McpCatalogServer[];
  droppedServers: readonly string[];
  diagnostics: readonly string[];
}

function mcpRepositoryRoute(workspaceId: string, path = ''): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/plugins/mcp/repository${path}`;
}

const pickCatalog = (body: Record<string, unknown>) =>
  Array.isArray(body.servers) && isRecord(body.sync) ? { catalog: body as unknown as McpCatalog } : undefined;

export function readMcpCatalog(workspaceId: string, hostId?: string): Promise<Result<{ catalog: McpCatalog }>> {
  return request(
    `${mcpRepositoryRoute(workspaceId)}?repositoryId=${encodeURIComponent(workspaceId)}`,
    undefined,
    pickCatalog,
    hostId,
    NOT_INSTALLED,
  );
}

export function discoverMcpCatalog(workspaceId: string, hostId?: string): Promise<Result<{ catalog: McpCatalog }>> {
  return request(
    mcpRepositoryRoute(workspaceId, '/discover'),
    { method: 'POST', headers: JSON_HEADERS, body: encodeBody({ repositoryId: workspaceId }) },
    pickCatalog,
    hostId,
  );
}

/*
 * po-git's remote auth for one workspace. These shapes mirror po-git's wire types: the token is
 * write-only, so a view says whether one is saved and never what it is.
 */
export interface GitAuthView {
  method: 'none' | 'ssh' | 'https';
  ssh?: { keyPath?: string };
  https?: { host: string; username: string; hasToken: boolean };
}

export type GitAuthSaveRequest =
  | { method: 'none' }
  | { method: 'ssh'; keyPath?: string }
  | { method: 'https'; host: string; username: string; token?: string };

function gitAuthRoute(workspaceId: string): string {
  const id = encodeURIComponent(workspaceId);
  return `/api/workspaces/${id}/plugins/git/auth?repositoryId=${id}`;
}

const pickAuth = (body: Record<string, unknown>) =>
  typeof body.method === 'string' ? { auth: body as unknown as GitAuthView } : undefined;

export function readGitAuth(workspaceId: string, hostId?: string): Promise<Result<{ auth: GitAuthView }>> {
  return request(gitAuthRoute(workspaceId), undefined, pickAuth, hostId, NOT_INSTALLED);
}

/** Step-up gated at the hub, so Face ID may sit inside this call. */
export function saveGitAuth(
  workspaceId: string,
  save: GitAuthSaveRequest,
  hostId?: string,
): Promise<Result<{ auth: GitAuthView }>> {
  return request(
    gitAuthRoute(workspaceId),
    { method: 'PUT', headers: JSON_HEADERS, body: encodeBody(save) },
    pickAuth,
    hostId,
  );
}

/*
 * po-log's machine-wide metrics, as its web Metrics page reads them. These shapes mirror po-log's
 * wire types; a field an older hub leaves out stays undefined rather than reading as zero.
 */
export type MetricsDimension = 'session' | 'agent' | 'model' | 'provider';
export type MetricsPeriod = 'day' | 'week' | 'month' | 'all';

export interface MetricsBucket {
  label: string;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
}

export interface MetricsReport {
  startTime?: string;
  endTime?: string;
  dimension: MetricsDimension;
  period: MetricsPeriod;
  /** The dimension value the sink applied, echoed back; absent means unfiltered. */
  focus?: string;
  transport?: 'http' | 'worker';
  source?: 'log-sink' | 'host-store';
  dimensions?: readonly MetricsDimension[];
  issuesAvailable?: boolean;
  pagination?: {
    groupsHasMore?: boolean;
    toolsHasMore?: boolean;
    timelineHasMore?: boolean;
  };
  totals: {
    usageEventCount?: number;
    totalRecords?: number;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    reasoningTokens: number;
    issueCount: number;
  };
  timeline: MetricsBucket[];
  groups: { key: string; totalTokens: number; issueCount: number }[];
  tools: { name: string; calls: number; p90TotalTokens: number }[];
}

/** Nothing to draw, which is not an error: the sink is missing or has no history yet. */
export interface MetricsUnavailable {
  unavailable: string;
  detail: string;
}

export interface IssueSample {
  fingerprint: string;
  occurrenceCount: number;
  category: string;
  message: string;
  detail: string;
  tool: string | null;
  model: string | null;
}

const LOG_ROUTE = '/api/plugins/log';

function queryOf(entries: Record<string, string | undefined>): string {
  const pairs = EffectRecord.toEntries(entries).flatMap(([key, value]) =>
    value === undefined || value === '' ? [] : [`${key}=${encodeURIComponent(value)}`],
  );
  return pairs.length === 0 ? '' : `?${pairs.join('&')}`;
}

export function readMetrics(
  dimension: MetricsDimension,
  period: MetricsPeriod,
  focus?: string,
  hostId?: string,
): Promise<Result<{ report: MetricsReport | MetricsUnavailable }>> {
  return request(
    `${LOG_ROUTE}/metrics${queryOf({ dimension, period, focus })}`,
    undefined,
    (body) =>
      Array.isArray(body.timeline) || typeof body.unavailable === 'string'
        ? { report: body as unknown as MetricsReport | MetricsUnavailable }
        : undefined,
    hostId,
    NOT_INSTALLED,
  );
}

/** One session's recurring failures when `focus` names it, else every session's, in the report's window. */
export function readIssues(
  focus: string | undefined,
  window: { startTime?: string; endTime?: string },
  hostId?: string,
): Promise<Result<{ samples: IssueSample[] }>> {
  return request(
    `${LOG_ROUTE}/issues${queryOf({ focus, ...window })}`,
    undefined,
    (body) =>
      Array.isArray(body.samples)
        ? { samples: body.samples as IssueSample[] }
        : typeof body.detail === 'string'
          ? { error: body.detail }
          : undefined,
    hostId,
    NOT_INSTALLED,
  );
}
