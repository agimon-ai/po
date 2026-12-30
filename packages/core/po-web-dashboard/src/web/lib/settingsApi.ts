import { t } from '@agimon-ai/po-core/web';
import {
  browserTransport,
  browserTransportForHost,
  fetchWithStepUp,
  fetchWithStepUpForHost,
} from '@agimon-ai/po-web-security/browser';

import {
  SETTINGS_CONFIG_API_ROUTE,
  SETTINGS_IMAGES_API_ROUTE,
  SETTINGS_PRESETS_API_ROUTE,
  SETTINGS_MODELS_API_ROUTE,
  SETTINGS_DEFAULT_MODEL_API_ROUTE,
  SETTINGS_DEFAULT_TIER_API_ROUTE,
  SETTINGS_PINNED_MODELS_API_ROUTE,
  SETTINGS_DEFAULT_THINKING_API_ROUTE,
  SETTINGS_MODEL_HEALTH_API_ROUTE,
  SETTINGS_MODEL_TIERS_API_ROUTE,
  SETTINGS_MODEL_OVERRIDES_API_ROUTE,
  MODEL_TIER_NAMES,
  type ModelTierName,
  type ModelHealthEntryView,
  type ModelTiersView,
  SETTINGS_REPOSITORIES_API_ROUTE,
  SETTINGS_REPOSITORY_API_ROUTE,
  SETTINGS_REPOSITORY_SELECTION_API_ROUTE,
  SETTINGS_VALUE_API_ROUTE,
  type RepositorySelectionWriteRequest,
  type RepositorySettingsView,
  type SettingsConfigView,
  type SettingsImagesView,
  type SettingsImagesWriteRequest,
  type SettingsPresetsView,
  type SettingsPresetsWriteRequest,
  type PresetScope,
  type PresetWriteRequest,
  type PresetCreateRequest,
  type PresetRenameRequest,
  type PresetLayerRequest,
  type PresetReference,
  type SettingsModel,
  type SettingsRepository,
  type SettingsWriteRequest,
  type SettingsBatchWriteRequest,
} from '../../types/settings';
import { repositorySettingsViewFromWire, settingsConfigViewFromWire, settingsWriteToWire } from './settingsWire';

/**
 * The page's half of the settings routes. The only place the cockpit talks
 * HTTP for configuration, so if the transport changes, it changes here alone.
 *
 * Writes go through the step-up gate for the same reason a provider credential
 * does: changing a planning model redirects where this machine's model traffic
 * goes, and a remote caller should prove itself first.
 */

const unreachable = (): string => t('webDashboard.settings.api.unreachable', 'The hub is unreachable.');
const answered = (status: number): string =>
  t('webDashboard.settings.api.answered', 'The hub answered {status}.', { status });
const chooseWorkspace = (): string => t('webDashboard.settings.api.chooseWorkspace', 'Choose an admitted workspace.');
const noConfiguration = (): string =>
  t('webDashboard.settings.api.noConfiguration', 'The hub answered with no configuration.');
const noRepositorySettings = (): string =>
  t('webDashboard.settings.api.noRepositorySettings', 'The hub answered with no repository settings.');
const JSON_HEADERS = { 'content-type': 'application/json' };

/** A paired computer's settings are read and written on that computer, never on this shell's host. */
const readFrom = (hostId: string | undefined) =>
  (hostId === undefined ? browserTransport : browserTransportForHost(hostId)).fetch;
const writeTo = (hostId: string | undefined) =>
  hostId === undefined ? fetchWithStepUp : fetchWithStepUpForHost(hostId);

function workspaceRoute(route: string, workspaceId: string | undefined): string {
  return workspaceId === undefined
    ? route
    : route.replace('/api/', `/api/workspaces/${encodeURIComponent(workspaceId)}/`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorOf(body: unknown, fallback: string): string {
  return isRecord(body) && typeof body.error === 'string' && body.error !== '' ? body.error : fallback;
}

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export type ReadConfigResult = { ok: true; config: SettingsConfigView } | { ok: false; error: string };

export async function readSettingsConfig(
  repoRoot: string,
  keys: readonly string[],
  workspaceId?: string,
  hostId?: string,
): Promise<ReadConfigResult> {
  if (repoRoot !== '' && !workspaceId) return { ok: false, error: chooseWorkspace() };
  const search = new URLSearchParams({ repoRoot });
  for (const key of keys) search.append('key', key);
  let response: Response;
  try {
    response = await readFrom(hostId)(`${workspaceRoute(SETTINGS_CONFIG_API_ROUTE, workspaceId)}?${search.toString()}`);
  } catch {
    return { ok: false, error: unreachable() };
  }
  const body = await readBody(response);
  if (!response.ok) return { ok: false, error: errorOf(body, answered(response.status)) };
  if (!isRecord(body)) return { ok: false, error: noConfiguration() };
  return { ok: true, config: settingsConfigViewFromWire(body) };
}

export type WriteConfigResult =
  | { ok: true; config: SettingsConfigView }
  /** The file moved under the page; `hash` is what it holds now. */
  | { ok: false; stale: true; error: string; hash?: string }
  | { ok: false; stale: false; error: string };

export async function writeSettingsValue(
  request: SettingsWriteRequest | SettingsBatchWriteRequest,
  workspaceId?: string,
  hostId?: string,
): Promise<WriteConfigResult> {
  if (request.scope === 'repository' && !workspaceId) return { ok: false, stale: false, error: chooseWorkspace() };
  let response: Response;
  try {
    response = await writeTo(hostId)(
      workspaceRoute(SETTINGS_VALUE_API_ROUTE, request.scope === 'repository' ? workspaceId : undefined),
      {
        method: 'PUT',
        headers: JSON_HEADERS,
        body: JSON.stringify(settingsWriteToWire(request)),
      },
    );
  } catch {
    return { ok: false, stale: false, error: unreachable() };
  }
  const body = await readBody(response);
  if (response.status === 409) {
    const hash = isRecord(body) && typeof body.hash === 'string' ? body.hash : undefined;
    return {
      ok: false,
      stale: true,
      error: errorOf(body, t('webDashboard.settings.api.stale', 'The config changed since it was read.')),
      ...(hash === undefined ? {} : { hash }),
    };
  }
  if (!response.ok) {
    return { ok: false, stale: false, error: errorOf(body, answered(response.status)) };
  }
  if (!isRecord(body)) return { ok: false, stale: false, error: noConfiguration() };
  return { ok: true, config: settingsConfigViewFromWire(body) };
}

export type ListSettingsRepositoriesResult =
  | { ok: true; repositories: readonly SettingsRepository[] }
  | { ok: false; error: string; offline?: boolean };

/** The repositories the picker offers; an empty list is a machine with no sessions, an unreachable hub is offline. */
export async function listSettingsRepositories(): Promise<ListSettingsRepositoriesResult> {
  let response: Response;
  try {
    response = await browserTransport.fetch(SETTINGS_REPOSITORIES_API_ROUTE);
  } catch {
    return { ok: false, error: unreachable(), offline: true };
  }
  const body = await readBody(response);
  if (!response.ok) return { ok: false, error: errorOf(body, answered(response.status)) };
  if (!isRecord(body) || !Array.isArray(body.repositories)) {
    return { ok: false, error: answered(response.status) };
  }
  return { ok: true, repositories: body.repositories as SettingsRepository[] };
}

export type ReadRepositorySettingsResult =
  | { ok: true; settings: RepositorySettingsView }
  | { ok: false; error: string };

export async function readRepositorySettings(repositoryId: string): Promise<ReadRepositorySettingsResult> {
  try {
    const response = await browserTransport.fetch(workspaceRoute(SETTINGS_REPOSITORY_API_ROUTE, repositoryId));
    const body = await readBody(response);
    if (!response.ok) return { ok: false, error: errorOf(body, answered(response.status)) };
    if (!isRecord(body)) return { ok: false, error: noRepositorySettings() };
    return { ok: true, settings: repositorySettingsViewFromWire(body) };
  } catch {
    return { ok: false, error: unreachable() };
  }
}

export async function writeRepositorySelection(
  request: RepositorySelectionWriteRequest,
): Promise<ReadRepositorySettingsResult> {
  try {
    const response = await fetchWithStepUp(
      workspaceRoute(SETTINGS_REPOSITORY_SELECTION_API_ROUTE, request.repositoryId),
      {
        method: 'PUT',
        headers: JSON_HEADERS,
        body: JSON.stringify(request),
      },
    );
    const body = await readBody(response);
    if (!response.ok) return { ok: false, error: errorOf(body, answered(response.status)) };
    if (!isRecord(body)) return { ok: false, error: noRepositorySettings() };
    return { ok: true, settings: repositorySettingsViewFromWire(body) };
  } catch {
    return { ok: false, error: unreachable() };
  }
}
/**
 * The models a picker offers. An empty list is not an error: a machine with no
 * authenticated provider has none, and those fields fall back to free text.
 */
export async function listSettingsModels(hostId?: string): Promise<readonly SettingsModel[]> {
  const result = await readSettingsModels(hostId);
  return result.ok ? result.models : [];
}

type SettingsReadError = { ok: false; error: string; status?: number };
export type SettingsModelsResult = { ok: true; models: readonly SettingsModel[] } | SettingsReadError;

function isSettingsModel(value: unknown): value is SettingsModel {
  return (
    isRecord(value) &&
    typeof value.value === 'string' &&
    value.value !== '' &&
    typeof value.label === 'string' &&
    typeof value.group === 'string'
  );
}

export async function readSettingsModels(hostId?: string): Promise<SettingsModelsResult> {
  try {
    const response = await readFrom(hostId)(SETTINGS_MODELS_API_ROUTE);
    const body = await readBody(response).catch(() => undefined);
    if (response.ok && isRecord(body) && Array.isArray(body.models) && body.models.every(isSettingsModel))
      return { ok: true, models: body.models };
    return { ok: false, error: errorOf(body, answered(response.status)), status: response.status };
  } catch {
    return { ok: false, error: unreachable() };
  }
}

export type DefaultModelResult = { ok: true; model: string | null } | SettingsReadError;

/** The model new sessions start on when they ask for none, as `provider/id`; null when none is chosen. */
export async function readDefaultModel(workspaceId?: string): Promise<DefaultModelResult> {
  try {
    const response = await browserTransport.fetch(workspaceRoute(SETTINGS_DEFAULT_MODEL_API_ROUTE, workspaceId));
    const body = await readBody(response).catch(() => undefined);
    if (!response.ok) return { ok: false, error: errorOf(body, answered(response.status)), status: response.status };
    if (isRecord(body) && (body.model === null || typeof body.model === 'string'))
      return { ok: true, model: body.model };
    return { ok: false, error: answered(response.status), status: response.status };
  } catch {
    return { ok: false, error: unreachable() };
  }
}

export async function writeDefaultModel(model: string | null, workspaceId?: string): Promise<DefaultModelResult> {
  try {
    const response = await fetchWithStepUp(workspaceRoute(SETTINGS_DEFAULT_MODEL_API_ROUTE, workspaceId), {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({ model }),
    });
    const body = await readBody(response).catch(() => undefined);
    if (!response.ok) return { ok: false, error: errorOf(body, answered(response.status)), status: response.status };
    if (isRecord(body) && (body.model === null || typeof body.model === 'string'))
      return { ok: true, model: body.model };
    return { ok: true, model };
  } catch {
    return { ok: false, error: unreachable() };
  }
}

export type DefaultTierResult = { ok: true; tier: ModelTierName | null } | SettingsReadError;

function defaultTierFrom(value: unknown): ModelTierName | null | undefined {
  if (value === null) return null;
  return typeof value === 'string' && (MODEL_TIER_NAMES as readonly string[]).includes(value)
    ? (value as ModelTierName)
    : undefined;
}

/** The tier new sessions start on when they ask for no model; null falls back to the default model. */
export async function readDefaultTier(workspaceId?: string): Promise<DefaultTierResult> {
  try {
    const response = await browserTransport.fetch(workspaceRoute(SETTINGS_DEFAULT_TIER_API_ROUTE, workspaceId));
    const body = await readBody(response).catch(() => undefined);
    if (!response.ok) return { ok: false, error: errorOf(body, answered(response.status)), status: response.status };
    const tier = isRecord(body) ? defaultTierFrom(body.tier) : undefined;
    return tier === undefined
      ? { ok: false, error: answered(response.status), status: response.status }
      : { ok: true, tier };
  } catch {
    return { ok: false, error: unreachable() };
  }
}

export async function writeDefaultTier(tier: ModelTierName | null, workspaceId?: string): Promise<DefaultTierResult> {
  try {
    const response = await fetchWithStepUp(workspaceRoute(SETTINGS_DEFAULT_TIER_API_ROUTE, workspaceId), {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({ tier }),
    });
    const body = await readBody(response).catch(() => undefined);
    if (!response.ok) return { ok: false, error: errorOf(body, answered(response.status)), status: response.status };
    const saved = isRecord(body) ? defaultTierFrom(body.tier) : undefined;
    return { ok: true, tier: saved === undefined ? tier : saved };
  } catch {
    return { ok: false, error: unreachable() };
  }
}

export type PinnedModelsResult = { ok: true; models: readonly string[] } | SettingsReadError;

/** The models listed first in every model picker on this host, as `provider/id` refs in the person's order. */
export async function readPinnedModels(workspaceId?: string): Promise<PinnedModelsResult> {
  try {
    const response = await browserTransport.fetch(workspaceRoute(SETTINGS_PINNED_MODELS_API_ROUTE, workspaceId));
    const body = await readBody(response).catch(() => undefined);
    if (!response.ok) return { ok: false, error: errorOf(body, answered(response.status)), status: response.status };
    if (isRecord(body) && Array.isArray(body.models) && body.models.every((model) => typeof model === 'string'))
      return { ok: true, models: body.models };
    return { ok: false, error: answered(response.status), status: response.status };
  } catch {
    return { ok: false, error: unreachable() };
  }
}

export async function writePinnedModels(models: readonly string[], workspaceId?: string): Promise<PinnedModelsResult> {
  try {
    const response = await fetchWithStepUp(workspaceRoute(SETTINGS_PINNED_MODELS_API_ROUTE, workspaceId), {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({ models }),
    });
    const body = await readBody(response).catch(() => undefined);
    if (!response.ok) return { ok: false, error: errorOf(body, answered(response.status)), status: response.status };
    const saved = isRecord(body) && Array.isArray(body.models) ? body.models : models;
    return { ok: true, models: saved.filter((model): model is string => typeof model === 'string') };
  } catch {
    return { ok: false, error: unreachable() };
  }
}

export type DefaultThinkingResult = { ok: true; thinking: string | null } | SettingsReadError;

/** The thinking level new sessions start at when they ask for none; null leaves it to each model. */
export async function readDefaultThinking(workspaceId?: string): Promise<DefaultThinkingResult> {
  try {
    const response = await browserTransport.fetch(workspaceRoute(SETTINGS_DEFAULT_THINKING_API_ROUTE, workspaceId));
    const body = await readBody(response).catch(() => undefined);
    if (!response.ok) return { ok: false, error: errorOf(body, answered(response.status)), status: response.status };
    if (isRecord(body) && (body.thinking === null || typeof body.thinking === 'string'))
      return { ok: true, thinking: body.thinking };
    return { ok: false, error: answered(response.status), status: response.status };
  } catch {
    return { ok: false, error: unreachable() };
  }
}

export async function writeDefaultThinking(
  thinking: string | null,
  workspaceId?: string,
): Promise<DefaultThinkingResult> {
  try {
    const response = await fetchWithStepUp(workspaceRoute(SETTINGS_DEFAULT_THINKING_API_ROUTE, workspaceId), {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({ thinking }),
    });
    const body = await readBody(response).catch(() => undefined);
    if (!response.ok) return { ok: false, error: errorOf(body, answered(response.status)), status: response.status };
    return { ok: true, thinking };
  } catch {
    return { ok: false, error: unreachable() };
  }
}
export type ModelTiersResult = { ok: true; tiers: ModelTiersView } | SettingsReadError;

function modelTiersFrom(value: unknown): ModelTiersView | undefined {
  if (!isRecord(value)) return undefined;
  const tiers = {} as ModelTiersView;
  for (const tier of MODEL_TIER_NAMES) {
    const entry = value[tier];
    if (entry === undefined) {
      tiers[tier] = { models: [] };
      continue;
    }
    if (!isRecord(entry) || !Array.isArray(entry.models) || !entry.models.every((model) => typeof model === 'string'))
      return undefined;
    tiers[tier] = {
      models: entry.models as string[],
      ...(typeof entry.thinking === 'string' ? { thinking: entry.thinking } : {}),
    };
  }
  return tiers;
}

/** The host's background model tiers, every tier present. */
export async function readModelTiers(workspaceId?: string): Promise<ModelTiersResult> {
  try {
    const response = await browserTransport.fetch(workspaceRoute(SETTINGS_MODEL_TIERS_API_ROUTE, workspaceId));
    const body = await readBody(response).catch(() => undefined);
    if (!response.ok) return { ok: false, error: errorOf(body, answered(response.status)), status: response.status };
    const tiers = isRecord(body) ? modelTiersFrom(body.tiers) : undefined;
    return tiers ? { ok: true, tiers } : { ok: false, error: answered(response.status), status: response.status };
  } catch {
    return { ok: false, error: unreachable() };
  }
}

/** Replace every tier; `expected` is what was last read, so a change made elsewhere answers 409. */
export async function writeModelTiers(
  expected: ModelTiersView,
  tiers: ModelTiersView,
  workspaceId?: string,
): Promise<ModelTiersResult> {
  try {
    const response = await fetchWithStepUp(workspaceRoute(SETTINGS_MODEL_TIERS_API_ROUTE, workspaceId), {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({ tiers, expected }),
    });
    const body = await readBody(response).catch(() => undefined);
    if (!response.ok) return { ok: false, error: errorOf(body, answered(response.status)), status: response.status };
    const saved = isRecord(body) ? modelTiersFrom(body.tiers) : undefined;
    return { ok: true, tiers: saved ?? tiers };
  } catch {
    return { ok: false, error: unreachable() };
  }
}

export type ModelOverridesResult = { ok: true; fields: readonly string[] } | SettingsReadError;

function overridesFrom(body: unknown, status: number): ModelOverridesResult {
  if (isRecord(body) && Array.isArray(body.fields) && body.fields.every((field) => typeof field === 'string'))
    return { ok: true, fields: body.fields };
  return { ok: false, error: answered(status), status };
}

/** The model settings this workspace sets for itself; every other field follows the host. */
export async function readModelOverrides(workspaceId: string): Promise<ModelOverridesResult> {
  try {
    const response = await browserTransport.fetch(workspaceRoute(SETTINGS_MODEL_OVERRIDES_API_ROUTE, workspaceId));
    const body = await readBody(response).catch(() => undefined);
    if (!response.ok) return { ok: false, error: errorOf(body, answered(response.status)), status: response.status };
    return overridesFrom(body, response.status);
  } catch {
    return { ok: false, error: unreachable() };
  }
}

/** Drop every workspace model setting so the workspace follows the host again. */
export async function clearModelOverrides(workspaceId: string): Promise<ModelOverridesResult> {
  try {
    const response = await fetchWithStepUp(workspaceRoute(SETTINGS_MODEL_OVERRIDES_API_ROUTE, workspaceId), {
      method: 'DELETE',
    });
    const body = await readBody(response).catch(() => undefined);
    if (!response.ok) return { ok: false, error: errorOf(body, answered(response.status)), status: response.status };
    return overridesFrom(body, response.status);
  } catch {
    return { ok: false, error: unreachable() };
  }
}

export type ModelHealthResult = { ok: true; now: number; entries: ModelHealthEntryView[] } | SettingsReadError;

function modelHealthFrom(body: unknown, status: number): ModelHealthResult {
  if (isRecord(body) && typeof body.now === 'number' && Array.isArray(body.entries))
    return { ok: true, now: body.now, entries: body.entries as ModelHealthEntryView[] };
  return { ok: false, error: answered(status), status };
}

/** Models and providers Po is skipping for now after a failure, with when each may be tried again. */
export async function readModelHealth(): Promise<ModelHealthResult> {
  try {
    const response = await browserTransport.fetch(SETTINGS_MODEL_HEALTH_API_ROUTE);
    const body = await readBody(response).catch(() => undefined);
    if (!response.ok) return { ok: false, error: errorOf(body, answered(response.status)), status: response.status };
    return modelHealthFrom(body, response.status);
  } catch {
    return { ok: false, error: unreachable() };
  }
}

/** "Try again now": forget one model's failure (and its provider's) on this host. */
export async function clearModelHealth(model: string): Promise<ModelHealthResult> {
  try {
    const response = await fetchWithStepUp(`${SETTINGS_MODEL_HEALTH_API_ROUTE}?model=${encodeURIComponent(model)}`, {
      method: 'DELETE',
    });
    const body = await readBody(response).catch(() => undefined);
    if (!response.ok) return { ok: false, error: errorOf(body, answered(response.status)), status: response.status };
    return modelHealthFrom(body, response.status);
  } catch {
    return { ok: false, error: unreachable() };
  }
}

export type ImageSettingsResult = { ok: true; images: SettingsImagesView } | { ok: false; error: string };

function imageSettingsOf(response: Response, body: unknown): ImageSettingsResult {
  if (!response.ok) return { ok: false, error: errorOf(body, answered(response.status)) };
  if (!isRecord(body))
    return {
      ok: false,
      error: t('webDashboard.settings.api.noImageSettings', 'The hub answered with no image settings.'),
    };
  return { ok: true, images: body as unknown as SettingsImagesView };
}

export async function readImageSettings(): Promise<ImageSettingsResult> {
  try {
    const response = await browserTransport.fetch(SETTINGS_IMAGES_API_ROUTE);
    return imageSettingsOf(response, await readBody(response));
  } catch {
    return { ok: false, error: unreachable() };
  }
}

/**
 * Writes through the step-up gate, as every other settings write does: this
 * one decides how much of a screenshot a remote caller can push into a model.
 */
export async function writeImageSettings(request: SettingsImagesWriteRequest): Promise<ImageSettingsResult> {
  try {
    const response = await fetchWithStepUp(SETTINGS_IMAGES_API_ROUTE, {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify(request),
    });
    return imageSettingsOf(response, await readBody(response));
  } catch {
    return { ok: false, error: unreachable() };
  }
}

/** `conflict` marks a write refused because `~/.po/presets.yaml` changed after it was read. */
export type PresetSettingsResult =
  | { ok: true; presets: SettingsPresetsView }
  | { ok: false; error: string; conflict?: true; hash?: string; references?: PresetReference[] };

function presetSettingsOf(response: Response, body: unknown): PresetSettingsResult {
  if (!response.ok)
    return {
      ok: false,
      error: errorOf(body, answered(response.status)),
      ...(response.status === 409 ? { conflict: true as const } : {}),
      ...(isRecord(body) && typeof body.hash === 'string' ? { hash: body.hash } : {}),
      ...(isRecord(body) && Array.isArray(body.references) ? { references: body.references as PresetReference[] } : {}),
    };
  if (!isRecord(body) || !Array.isArray(body.presets))
    return { ok: false, error: t('webDashboard.settings.api.noPresets', 'The hub answered with no presets.') };
  return { ok: true, presets: body as unknown as SettingsPresetsView };
}

export async function readPresetSettings(scope: PresetScope = 'host'): Promise<PresetSettingsResult> {
  try {
    const response = await browserTransport.fetch(presetRoute('', scope));
    return presetSettingsOf(response, await readBody(response));
  } catch {
    return { ok: false, error: unreachable() };
  }
}

/** Through the step-up gate: the default preset decides which Po plugins every new session loads. */
export async function writePresetSettings(request: SettingsPresetsWriteRequest): Promise<PresetSettingsResult> {
  try {
    const response = await fetchWithStepUp(presetRoute('', request.scope ?? 'host'), {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify(request),
    });
    return presetSettingsOf(response, await readBody(response));
  } catch {
    return { ok: false, error: unreachable() };
  }
}

function presetRoute(operation: string, scope: PresetScope): string {
  return workspaceRoute(
    `${SETTINGS_PRESETS_API_ROUTE}${operation ? `/${operation}` : ''}`,
    scope === 'host' ? undefined : scope.slice('workspace:'.length),
  );
}

async function editPreset(operation: string, request: PresetWriteRequest): Promise<PresetSettingsResult> {
  try {
    const response = await fetchWithStepUp(presetRoute(operation, request.scope), {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify(request),
    });
    return presetSettingsOf(response, await readBody(response));
  } catch {
    return { ok: false, error: unreachable() };
  }
}

export function createPreset(request: PresetCreateRequest): Promise<PresetSettingsResult> {
  return editPreset('create', request);
}

export function renamePreset(request: PresetRenameRequest): Promise<PresetSettingsResult> {
  return editPreset('rename', request);
}

export function deletePreset(request: PresetWriteRequest): Promise<PresetSettingsResult> {
  return editPreset('delete', request);
}

export function addPresetLayer(request: PresetLayerRequest): Promise<PresetSettingsResult> {
  return editPreset('add-layer', request);
}

export function removePresetLayer(request: PresetLayerRequest): Promise<PresetSettingsResult> {
  return editPreset('remove-layer', request);
}
