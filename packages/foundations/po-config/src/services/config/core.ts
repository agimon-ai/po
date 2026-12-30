import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { parse as parseYaml } from 'yaml';

import type {
  ConfigDiagnostic,
  ConfigValueOrigin,
  PoConfig,
  PoConfigLayer,
  PoConfigLayers,
  LenientParseResult,
} from '../../types/config';
import type { ConfigPath } from '../../types/configPath';
import {
  configLeafKeys,
  configScopeOf,
  mergeGlobalConfigLayer,
  mergePoConfigs,
  parsePoConfig,
  valueAtKeyPath,
  withoutHostOnlyDeclarations,
} from '../configPolicy';

/**
 * Paths and pure parse/merge steps for the two Po config files.
 */

const PO_DIR = '.po';
const CONFIG_FILE = 'config.yaml';
const PLANS_DIR = 'plans';

export type ConfigEnvironment = Readonly<Record<string, string | undefined>>;

/** Runtime callers pass admitted environment; omission retains the legacy host lookup. */
export function globalPoConfigDirectory(
  homeDirectory: string,
  environment: ConfigEnvironment | undefined,
  path: ConfigPath,
): string {
  return poHomeDirectory(homeDirectory, environment ?? {}, path);
}

export function globalPoConfigPath(
  homeDirectory: string,
  environment: ConfigEnvironment | undefined,
  path: ConfigPath,
): string {
  return path.join(globalPoConfigDirectory(homeDirectory, environment, path), CONFIG_FILE);
}

/** The global settings of each person who granted them to this host, as the issuer last answered. Written by the host only. */
export function globalSettingsCachePath(
  homeDirectory: string,
  environment: ConfigEnvironment | undefined,
  path: ConfigPath,
): string {
  return path.join(globalPoConfigDirectory(homeDirectory, environment, path), 'global-settings.yaml');
}

export function globalSettingsOwnerPath(
  path: ConfigPath,
  homeDirectory: string,
  environment?: ConfigEnvironment,
): string {
  return path.join(globalPoConfigDirectory(homeDirectory, environment, path), 'web', 'hub-trust.json');
}

/** The host's owner, who is the member of every session that names no starter. */
export function globalSettingsOwner(text: string | undefined): GlobalSettingsBinding | undefined {
  try {
    const state = JSON.parse(text ?? 'null') as {
      owner?: { issuer?: unknown; subject?: unknown };
      ownerNetworkId?: unknown;
      issuers?: { issuer: string }[];
    } | null;
    const owner = state?.owner;
    if (
      !owner ||
      typeof owner.issuer !== 'string' ||
      !owner.issuer ||
      typeof owner.subject !== 'string' ||
      !owner.subject ||
      typeof state?.ownerNetworkId !== 'string' ||
      !state.ownerNetworkId ||
      !state.issuers?.some((pin) => pin.issuer === owner.issuer)
    )
      return undefined;
    return { issuer: owner.issuer, subject: owner.subject, org: state.ownerNetworkId };
  } catch {
    return undefined;
  }
}

function parsedYaml(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: parseYaml(text) };
  } catch {
    return { ok: false };
  }
}

export interface GlobalSettingsBinding {
  issuer: string;
  org: string;
  subject: string;
}

/** One person's settings in the cache. */
export interface GlobalSettingsRecord {
  binding: GlobalSettingsBinding;
  yaml: string;
}

/** The session variable naming the person who started a session. The host sets it, from a verified caller only. */
export const SESSION_MEMBER_ENVIRONMENT = 'PO_SESSION_MEMBER';

export function isGlobalSettingsBinding(value: unknown): value is GlobalSettingsBinding {
  const binding = value as Partial<GlobalSettingsBinding> | null;
  return (
    typeof binding === 'object' &&
    binding !== null &&
    typeof binding.issuer === 'string' &&
    !!binding.issuer &&
    typeof binding.org === 'string' &&
    !!binding.org &&
    typeof binding.subject === 'string' &&
    !!binding.subject
  );
}

export function sameGlobalSettingsBinding(left: GlobalSettingsBinding, right: GlobalSettingsBinding): boolean {
  return left.issuer === right.issuer && left.org === right.org && left.subject === right.subject;
}

/**
 * Whose global settings a read applies: the session's starter when the environment names one, else the
 * host's owner. A starter that cannot be read applies nobody's, never the owner's.
 */
export function globalSettingsMember(
  environment: ConfigEnvironment | undefined,
  ownerText: string | undefined,
): GlobalSettingsBinding | undefined {
  const starter = environment?.[SESSION_MEMBER_ENVIRONMENT];
  if (starter === undefined) return globalSettingsOwner(ownerText);
  const parsed = parsedYaml(starter);
  if (!parsed.ok || !isGlobalSettingsBinding(parsed.value)) return undefined;
  const { issuer, org, subject } = parsed.value;
  return { issuer, org, subject };
}

/** The well-formed records of a cache file. An unreadable file holds none. */
export function globalSettingsRecords(cacheText: string | undefined): GlobalSettingsRecord[] {
  const cached = parsedYaml(cacheText ?? '');
  if (!cached.ok || !cached.value || typeof cached.value !== 'object') return [];
  const { members } = cached.value as { members?: unknown };
  // A cache written before teammates could grant holds the owner's record alone.
  return (Array.isArray(members) ? members : [cached.value]).filter(
    (record: Partial<GlobalSettingsRecord> | null): record is GlobalSettingsRecord =>
      !!record && isGlobalSettingsBinding(record.binding) && typeof record.yaml === 'string',
  );
}

/** One cached member's `person` profile: its string fields only, as that member saved them. */
export interface GlobalSettingsPerson {
  binding: GlobalSettingsBinding;
  person: Readonly<Record<string, string>>;
}

/** The `person` section of each cached member's settings. A member without one, or an unreadable document, has none. */
export function globalSettingsPeople(cacheText: string | undefined): GlobalSettingsPerson[] {
  return globalSettingsRecords(cacheText).flatMap(({ binding, yaml }) => {
    const parsed = parsedYaml(yaml);
    const person = parsed.ok ? (parsed.value as { person?: unknown } | null)?.person : undefined;
    if (typeof person !== 'object' || person === null || Array.isArray(person)) return [];
    const fields = Object.entries(person).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
    return [{ binding, person: Object.fromEntries(fields) }];
  });
}

/**
 * The host file's text with one person's cached global layer beneath it. A missing or unreadable cache, or a
 * host file that does not parse, leaves the host text untouched so its own errors still surface.
 */
export function withGlobalLayer(
  cacheText: string | undefined,
  hostText: string | undefined,
  binding?: GlobalSettingsBinding,
): string | undefined {
  if (cacheText === undefined || !binding) return hostText;
  const host = parsedYaml(hostText ?? '');
  const record = globalSettingsRecords(cacheText).find((entry) => sameGlobalSettingsBinding(entry.binding, binding));
  if (!host.ok || !record) return hostText;
  const settings = parsedYaml(record.yaml);
  if (!settings.ok) return hostText;
  // JSON is YAML, so the merged document parses like any host file.
  return JSON.stringify(mergeGlobalConfigLayer(settings.value, host.value));
}

export function resolvePlanningPlansDirectory(
  configured: string | undefined,
  repoRoot: string,
  homeDirectory: string,
  path: ConfigPath,
): string {
  // Under Po's home, so Po writes nothing into ~/.pi.
  if (!configured) return path.join(globalPoConfigDirectory(homeDirectory, undefined, path), PLANS_DIR);
  if (configured === '~') return homeDirectory;
  if (configured.startsWith('~/')) return path.resolve(homeDirectory, configured.slice(2));
  if (configured.startsWith('~')) {
    throw new Error("Po planning plansDirectory supports only '~' or '~/' home aliases");
  }
  return path.isAbsolute(configured) ? path.normalize(configured) : path.resolve(repoRoot, configured);
}

/** The checkout environments `po --environment` selects; each keeps its own `.po/<name>` folder. */
const NAMED_CONFIG_ENVIRONMENTS: readonly string[] = ['dev', 'test', 'staging', 'local'];

/** The named checkout environment (`PO_ENVIRONMENT`) this process runs under, or undefined for the stable one. */
export function namedConfigEnvironment(environment?: ConfigEnvironment): string | undefined {
  const name = environment?.PO_ENVIRONMENT;
  return name !== undefined && NAMED_CONFIG_ENVIRONMENTS.includes(name) ? name : undefined;
}

/**
 * A workspace's Po folder: `<root>/.po`, or `<root>/.po/<name>` under a named environment, so `--environment local`
 * reads the workspace config beside the host config it already reads from `.po/local`. Po Test, installed with its home in
 * `~/.po-test`, has the same name but no checkout. It reads `<root>/.po` like every installed Po, because `.po/test` in a
 * checkout is the home of the checkout's own host.
 */
export function repositoryPoConfigDirectory(
  path: ConfigPath,
  repoRoot: string,
  environment?: ConfigEnvironment,
): string {
  const name = namedConfigEnvironment(environment);
  const installed = !!environment?.PO_HOME && path.basename(environment.PO_HOME) === `${PO_DIR}-${name}`;
  return name === undefined || installed ? path.join(repoRoot, PO_DIR) : path.join(repoRoot, PO_DIR, name);
}

export function repositoryPoConfigPath(
  repoRoot: string,
  environment: ConfigEnvironment | undefined,
  path: ConfigPath,
): string {
  return path.join(repositoryPoConfigDirectory(path, repoRoot, environment), CONFIG_FILE);
}

/**
 * True when a repository's `.po` folder is a Po home itself, as it is for a
 * session rooted at home. That folder is already the global layer; reading it
 * again as the repository layer would apply global-only keys at repository scope.
 * `~/.po` counts under every home: for Po Test it is the stable Po's home, which is no workspace of Po Test either.
 */
export function isGlobalPoConfigRoot(
  path: ConfigPath,
  repoRoot: string,
  homeDirectory: string,
  environment?: ConfigEnvironment,
): boolean {
  const folder = path.resolve(repositoryPoConfigDirectory(path, repoRoot, environment));
  return (
    folder === path.resolve(globalPoConfigDirectory(homeDirectory, environment, path)) ||
    folder === path.resolve(homeDirectory, PO_DIR)
  );
}

export function repositoryConfigFor(
  path: ConfigPath,
  repoRoot: string,
  homeDirectory: string,
  environment?: ConfigEnvironment,
): string | undefined {
  return isGlobalPoConfigRoot(path, repoRoot, homeDirectory, environment)
    ? undefined
    : repositoryPoConfigPath(repoRoot, environment, path);
}

/** The config a missing file stands for. */
export function defaultPoConfig(): PoConfig {
  return { projectTrust: 'ask' };
}

/** Parses one file's text strictly; `undefined` text means the file is absent. */
export function configFromText(text: string | undefined, filePath: string): PoConfig {
  return text === undefined ? defaultPoConfig() : parsePoConfig(text, filePath);
}

/** Parses one file's text leniently; `undefined` text means the file is absent. */
export function lenientConfigFromText(text: string | undefined, filePath: string): LenientParseResult {
  return text === undefined
    ? { config: defaultPoConfig(), diagnostics: [] }
    : parsePoConfig(text, filePath, { lenient: true });
}

/** Process-local distribution defaults never grant native authority or modify user files. */
export function distributionDefaults(config: PoConfig, environment: ConfigEnvironment): PoConfig {
  if (environment.PO_DISTRIBUTION !== 'desktop') return config;
  return { ...config, computerUse: { ...config.computerUse, enabled: config.computerUse?.enabled ?? true } };
}

/** Merges the global and repository files, then applies distribution defaults. */
export function mergeConfigLayers(
  globalConfig: PoConfig,
  repositoryConfig: PoConfig,
  environment: ConfigEnvironment,
  options: { reviewFeaturesTrusted?: boolean } = {},
): PoConfig {
  // Admitting a workspace path does not authorize paid review or disabling host review.
  if (!options.reviewFeaturesTrusted && repositoryConfig.review?.features) {
    const review = { ...repositoryConfig.review };
    delete review.features;
    repositoryConfig = { ...repositoryConfig, review };
  }
  return distributionDefaults(mergePoConfigs(globalConfig, repositoryConfig), environment);
}

/**
 * Merges lenient parses. A host-only key the repository file declares is dropped and reported as a `scope`
 * diagnostic against `repositoryFilePath` instead of throwing, so one stray key never stops `po sync`.
 */
export function mergeLenientLayers(
  globalConfig: LenientParseResult,
  repositoryConfig: LenientParseResult,
  environment: ConfigEnvironment,
  repositoryFilePath = '',
): LenientParseResult {
  const diagnostics: ConfigDiagnostic[] = [...globalConfig.diagnostics, ...repositoryConfig.diagnostics];
  const repository = withoutHostOnlyDeclarations(repositoryConfig.config, diagnostics, repositoryFilePath);
  return { config: mergeConfigLayers(globalConfig.config, repository, environment), diagnostics };
}

/**
 * One config file as a layer: what it is, what it sets, and the bytes it held.
 * A file that does not exist is a layer that sets nothing, which is a normal
 * state rather than an error.
 */
export function layerFromText(filePath: string, text: string | undefined): PoConfigLayer {
  if (text === undefined) return { filePath, exists: false, hash: '', keys: [] };
  // The raw document, not the parsed config: this is the one read that has to
  // distinguish a key the file set from a key the parser defaulted.
  const document = (parseYaml(text) ?? {}) as unknown;
  return {
    filePath,
    exists: true,
    hash: sha256(text),
    keys: configLeafKeys(document),
  };
}

export function absentRepositoryLayer(): PoConfigLayer {
  return { filePath: '', exists: false, hash: '', keys: [] };
}

/**
 * The two config files kept apart, with the merge alongside them.
 *
 * The origin answer respects the merge's own per-field rules rather than simply
 * preferring the repository: `editor` is read from the global side whatever the
 * repository says, and `projectTrust` from the repository side whatever the
 * global one says. Reporting a file as the source of a value the merge discards
 * is the exact confusion this exists to remove.
 */
export function composeConfigLayers(
  globalLayer: PoConfigLayer,
  repositoryLayer: PoConfigLayer,
  effective: PoConfig,
  globalSettingsLayer?: PoConfigLayer,
): PoConfigLayers {
  const sets = (layer: PoConfigLayer, keyPath: readonly string[]): boolean => {
    const dotted = keyPath.join('.');
    return layer.keys.some((key) => key === dotted || key.startsWith(`${dotted}.`));
  };
  const originOf = (keyPath: readonly string[]): ConfigValueOrigin => {
    const scope = configScopeOf(keyPath);
    if (scope !== 'host' && sets(repositoryLayer, keyPath)) return 'repository';
    if (scope !== 'repository' && sets(globalLayer, keyPath)) return 'host';
    return 'default';
  };
  return {
    globalFile: globalLayer,
    repositoryFile: repositoryLayer,
    ...(globalSettingsLayer === undefined ? {} : { globalSettingsFile: globalSettingsLayer }),
    effective,
    originOf,
    // Global sits beneath host, so it is the source only when neither file set the key.
    fromGlobal: (keyPath: readonly string[]) =>
      globalSettingsLayer !== undefined &&
      originOf(keyPath) === 'default' &&
      configScopeOf(keyPath) !== 'repository' &&
      sets(globalSettingsLayer, keyPath),
    valueAt: (keyPath: readonly string[]) => valueAtKeyPath(effective, keyPath),
  };
}

export function discoverConfig(
  pathService: ConfigPath,
  repoRoot: string,
  homeDirectory: string,
  environment: ConfigEnvironment,
) {
  return {
    globalPath: globalPoConfigPath(homeDirectory, environment, pathService),
    repositoryPath: repositoryConfigFor(pathService, repoRoot, homeDirectory, environment),
    cachePath: globalSettingsCachePath(homeDirectory, environment, pathService),
    ownerPath: globalSettingsOwnerPath(pathService, homeDirectory, environment),
  };
}
