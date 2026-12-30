import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';

import { KEY_SEPARATOR, SELECTION_KEYS } from '../../constants/settings';
import type { PoConfigLayers } from '../../types/config';
import type { ConfigPath } from '../../types/configPath';
import type {
  RepositoryCatalogOption,
  RepositorySelectionChanges,
  RepositorySelectionWriteRequest,
  RepositorySettingsView,
  SettingsConfigView,
  SettingsRepository,
  SettingsFileScope,
  SettingsOrigin,
  SettingsValueView,
  SettingsBatchWriteRequest,
} from '../../types/settings';
import { globalPoConfigPath, readPoConfigLayers, repositoryPoConfigPath, type ConfigEnvironment } from '../config';
import { configScopeOf } from '../configPolicy';
import { defaultDomainsForPreset, loadDomainsAsync } from '../domains';
import { readPresetsConfig } from '../presetConfig';
import { loadProfilesAsync } from '../profiles';
import { settingsScopeFromWire } from '../settingsWire';

type SelectionKey = keyof typeof SELECTION_KEYS;
type IoContext = Parameters<FileSystem['readTextFile']>[1];

/** The mount's admitted home and environment, so no reader falls back to the host's. */
function readOptions(homeDirectory: string, environment: ConfigEnvironment) {
  return { ...(homeDirectory === undefined ? {} : { homeDirectory }), environment };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The display form of a config value; a record has no single-line form, so it has none. */
export function displayValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map((entry) => displayValue(entry) ?? '').join(', ');
  return undefined;
}

export function pathFor(
  path: ConfigPath,
  scope: SettingsFileScope,
  repoRoot: string,
  homeDirectory: string,
  environment: ConfigEnvironment,
): string {
  return scope === 'repository'
    ? repositoryPoConfigPath(repoRoot, environment, path)
    : globalPoConfigPath(homeDirectory, environment, path);
}

export function parseWrite(body: unknown): SettingsBatchWriteRequest | undefined {
  if (!isRecord(body)) return undefined;
  const { repoRoot, expectedHash } = body;
  const scope = settingsScopeFromWire(body.scope);
  if (typeof repoRoot !== 'string' || scope === undefined) return undefined;
  if (scope === 'repository' && repoRoot === '') return undefined;
  if (typeof expectedHash !== 'string') return undefined;
  const edits = body.edits === undefined ? [{ keyPath: body.keyPath, value: body.value }] : body.edits;
  if (!Array.isArray(edits) || edits.length === 0 || edits.length > 100) return undefined;
  const validated: Array<SettingsBatchWriteRequest['edits'][number]> = [];
  for (const edit of edits) {
    if (!isRecord(edit)) return undefined;
    const { keyPath, value } = edit;
    if (!Array.isArray(keyPath) || keyPath.length === 0 || keyPath.some((part) => typeof part !== 'string'))
      return undefined;
    if (value !== null && typeof value !== 'string' && (typeof value !== 'number' || !Number.isFinite(value)))
      return undefined;
    validated.push({ keyPath: keyPath as string[], value });
  }
  return { repoRoot, scope, expectedHash, edits: validated };
}

export function configuredSelectionValue<T>(
  layers: PoConfigLayers,
  key: SelectionKey,
  effective: T | undefined,
): { effective?: T; repository?: T; origin: SettingsOrigin } {
  const origin = layers.originOf(SELECTION_KEYS[key]);
  return {
    ...(effective === undefined ? {} : { effective }),
    ...(origin === 'repository' && effective !== undefined ? { repository: effective } : {}),
    origin,
  };
}

export async function repositorySettingsView(
  path: ConfigPath,
  fs: FileSystem,
  repository: SettingsRepository,
  homeDirectory: string,
  environment: ConfigEnvironment,
  io: IoContext,
): Promise<RepositorySettingsView> {
  const repoRoot = repository.path;
  const options = readOptions(homeDirectory, environment);
  const layers = await readPoConfigLayers(fs, repoRoot, io, { ...options, path });
  const presetsConfig = await readPresetsConfig(fs, repoRoot, io, { ...options, path });
  const domains = await loadDomainsAsync(fs, repoRoot, io, homeDirectory, environment, undefined, path);
  const profiles = await loadProfilesAsync(fs, repoRoot, io, homeDirectory, environment, path);
  const configured = layers.effective.selection;
  const effectivePreset = configured?.preset ?? presetsConfig.defaultPreset;
  const effectiveDomains = configured?.domains ?? defaultDomainsForPreset(effectivePreset, {}, domains.defaultDomains);
  const presets: RepositoryCatalogOption[] = Object.entries(presetsConfig.preset)
    .map(([name, definition]) => ({ name, description: definition.description, layers: definition.layers }))
    .sort((left, right) => left.name.localeCompare(right.name));
  const domainOptions: RepositoryCatalogOption[] = [
    ...Object.entries(domains.domains).map(([name, definition]) => ({
      name,
      ...(definition.description ? { description: definition.description } : {}),
    })),
    ...Object.entries(domains.aliases).map(([name, expandsTo]) => ({
      name,
      description: `Alias for ${expandsTo.join(', ') || 'no domains'}.`,
      expandsTo,
    })),
  ].sort((left, right) => left.name.localeCompare(right.name));

  return {
    repository,
    hash: layers.repositoryFile.hash,
    catalogs: {
      presets,
      domains: domainOptions,
      profiles: profiles.map((profile) => ({ name: profile.name })),
    },
    selection: {
      preset: configuredSelectionValue(layers, 'preset', effectivePreset),
      domains: configuredSelectionValue(layers, 'domains', effectiveDomains),
      profile: configuredSelectionValue(layers, 'profile', configured?.profile),
    },
  };
}

export function parseSelectionChanges(value: unknown): RepositorySelectionChanges | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.some((key) => !Object.hasOwn(SELECTION_KEYS, key))) return undefined;
  const changes: RepositorySelectionChanges = {};
  if (Object.hasOwn(value, 'preset')) {
    if (value.preset !== null && (typeof value.preset !== 'string' || value.preset.trim() === '')) return undefined;
    changes.preset = value.preset === null ? null : value.preset.trim();
  }
  if (Object.hasOwn(value, 'domains')) {
    if (
      value.domains !== null &&
      (!Array.isArray(value.domains) || value.domains.some((name) => typeof name !== 'string' || name.trim() === ''))
    ) {
      return undefined;
    }
    changes.domains =
      value.domains === null ? null : [...new Set((value.domains as string[]).map((name) => name.trim()))];
  }
  if (Object.hasOwn(value, 'profile')) {
    if (value.profile !== null && (typeof value.profile !== 'string' || value.profile.trim() === '')) return undefined;
    changes.profile = value.profile === null ? null : value.profile.trim();
  }
  return changes;
}

export function parseSelectionWrite(value: unknown): RepositorySelectionWriteRequest | undefined {
  if (!isRecord(value) || typeof value.repositoryId !== 'string' || typeof value.expectedHash !== 'string')
    return undefined;
  const changes = parseSelectionChanges(value.changes);
  return changes === undefined
    ? undefined
    : { repositoryId: value.repositoryId, expectedHash: value.expectedHash, changes };
}

export function validateSelectionChanges(
  view: RepositorySettingsView,
  changes: RepositorySelectionChanges,
): string | undefined {
  if (changes.preset !== undefined && changes.preset !== null) {
    if (!view.catalogs.presets.some((mode) => mode.name === changes.preset)) {
      return `Unknown preset '${changes.preset}'.`;
    }
  }
  if (changes.domains !== undefined && changes.domains !== null) {
    const known = new Set(view.catalogs.domains.map((domain) => domain.name));
    const unknown = changes.domains.find((domain) => !known.has(domain));
    if (unknown !== undefined) return `Unknown domain '${unknown}'.`;
  }
  if (changes.profile !== undefined && changes.profile !== null) {
    if (!view.catalogs.profiles.some((profile) => profile.name === changes.profile)) {
      return `Unknown profile '${changes.profile}'.`;
    }
  }
  return undefined;
}

export function selectionEdits(changes: RepositorySelectionChanges) {
  return (Object.entries(changes) as Array<[SelectionKey, string | readonly string[] | null]>).map(([key, value]) => ({
    keyPath: SELECTION_KEYS[key],
    ...(value === null ? {} : { value }),
  }));
}

export async function configView(
  path: ConfigPath,
  fs: FileSystem,
  context: PoApiContext,
  keys: readonly (string | readonly string[])[],
  io: IoContext,
): Promise<SettingsConfigView> {
  const root = context.scope === 'workspace' ? context.workspaceRoot : undefined;
  if (context.homeDirectory === undefined) {
    throw new Error('Settings context.homeDirectory is required; inject HostRuntime.homeDirectory.');
  }
  const layers = await readPoConfigLayers(fs, root, io, {
    path,
    ...readOptions(context.homeDirectory, context.environment ?? {}),
    includeGlobalLayer: true,
  });
  const values: Record<string, SettingsValueView> = {};
  for (const entry of keys) {
    const keyPath = typeof entry === 'string' ? entry.split(KEY_SEPARATOR) : entry;
    const key = typeof entry === 'string' ? entry : keyPath.join(KEY_SEPARATOR);
    const value = displayValue(layers.valueAt(keyPath));
    values[key] = {
      ...(value === undefined ? {} : { value }),
      origin: layers.originOf(keyPath),
      ...(layers.fromGlobal(keyPath) ? { fromGlobal: true as const } : {}),
      scope: configScopeOf(keyPath),
    };
  }
  return {
    repoRoot: root ?? '',
    values,
    hashes: {
      host: layers.globalFile.hash,
      repository: layers.repositoryFile.hash,
    },
  };
}
