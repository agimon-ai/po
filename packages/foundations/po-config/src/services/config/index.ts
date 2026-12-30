import { GLOBAL_SETTINGS_READ_OPERATION } from '@agimon-ai/po-core';
import { BACKGROUND_CONTEXT, readTextIfExists, writeFileAtomic, type FileSystem } from '@agimon-ai/po-core/platform';
import { marketplaceOrigin } from '@agimon-ai/po-core/verifiedArchive';
import { parse as parseYaml } from 'yaml';

import type {
  ConfigPreview,
  HostConfigService,
  WorkspaceConfigService,
  PoConfig,
  PoConfigLayers,
  LenientParseResult,
  WorkspaceCoordinationDeclaration,
  WorkspaceDeclaration,
} from '../../types/config';
import type { ConfigPath } from '../../types/configPath';
import { mergeGlobalConfigLayer, parsePoConfig } from '../configPolicy';
import type { ConfigEngine } from '../workspaceEngine';
import {
  absentRepositoryLayer,
  composeConfigLayers,
  configFromText,
  defaultPoConfig,
  discoverConfig,
  globalPoConfigPath,
  globalSettingsCachePath,
  globalSettingsMember,
  isGlobalSettingsBinding,
  globalSettingsOwnerPath,
  layerFromText,
  lenientConfigFromText,
  mergeConfigLayers,
  mergeLenientLayers,
  repositoryConfigFor,
  repositoryPoConfigPath,
  sameGlobalSettingsBinding,
  globalSettingsRecords,
  withGlobalLayer,
  type ConfigEnvironment,
  type GlobalSettingsRecord,
} from './core';

type IoContext = Parameters<FileSystem['readTextFile']>[1];

export interface ReadWorkspaceDeclarationsOptions {
  readonly path: ConfigPath;
  fs: FileSystem;
  repositoryRoot: string;
  context: IoContext;
}

export interface WorkspaceDeclarationsResult {
  declarations: WorkspaceDeclaration[];
  source: 'workspaces.yaml' | 'config.yaml' | undefined;
  notices: string[];
  /** The proposed reporting hierarchy from `workspaces.yaml`; a proposal only, never authority. */
  coordination?: WorkspaceCoordinationDeclaration;
}

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

function jsonValue(value: unknown, seen = new Set<object>()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || (!Array.isArray(value) && !object(value)) || seen.has(value)) return false;
  seen.add(value);
  const valid = (Array.isArray(value) ? value : Object.values(value)).every((entry) => jsonValue(entry, seen));
  seen.delete(value);
  return valid;
}

/** Repository-only declarations. An existing new document is authoritative, even when empty. */
export async function readWorkspaceDeclarations({
  path: pathService,
  fs,
  repositoryRoot,
  context,
}: ReadWorkspaceDeclarationsOptions): Promise<WorkspaceDeclarationsResult> {
  const filePath = pathService.join(repositoryRoot, '.po', 'workspaces.yaml');
  const text = await readTextIfExists(fs, filePath, context);
  if (text === undefined) {
    const legacyPath = pathService.join(repositoryRoot, '.po', 'config.yaml');
    const legacy = await readTextIfExists(fs, legacyPath, context);
    const declarations = legacy === undefined ? undefined : configFromText(legacy, legacyPath).workspaces;
    return {
      declarations: declarations ?? [],
      source: declarations === undefined ? undefined : 'config.yaml',
      notices:
        declarations === undefined
          ? []
          : [`Move workspaces from ${legacyPath} to ${filePath}; config.yaml workspaces is deprecated.`],
    };
  }
  let document: unknown;
  try {
    document = parseYaml(text);
  } catch (error) {
    throw new Error(`Could not parse workspace declarations at ${filePath}`, { cause: error });
  }
  if (
    !object(document) ||
    Object.keys(document).some((key) => key !== 'workspaces' && key !== 'coordination') ||
    !Array.isArray(document.workspaces)
  )
    throw new Error(`Workspace declarations at ${filePath} must be an object containing a workspaces list`);
  const aliases = new Set<string>();
  const declarations = document.workspaces.map((entry: unknown, index): WorkspaceDeclaration => {
    const location = `workspaces[${String(index)}]`;
    if (
      !object(entry) ||
      Object.keys(entry).some((key) => !['name', 'path', 'alias', 'instructions', 'metadata'].includes(key))
    )
      throw new Error(
        `Workspace declarations at ${filePath} require ${location} to contain only name, path, alias, instructions, metadata`,
      );
    // Reuse the established declaration name/instructions parser, without changing the legacy config contract.
    const base = parsePoConfig(
      JSON.stringify({ workspaces: [{ name: entry.name, instructions: entry.instructions }] }),
      filePath,
    ).workspaces![0]!;
    if (base.name.length > 80 || !/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/u.test(base.name) || base.name.includes('..'))
      throw new Error(
        `Workspace declarations at ${filePath} require ${location}.name to use letters, numbers, spaces, dots, dashes, or underscores (up to 80 characters)`,
      );
    if (
      entry.path !== undefined &&
      (typeof entry.path !== 'string' || entry.path.trim() === '' || entry.path.includes('\0'))
    )
      throw new Error(`Workspace declarations at ${filePath} require ${location}.path to be a non-empty path`);
    if (entry.alias !== undefined && (typeof entry.alias !== 'string' || entry.alias.trim() === ''))
      throw new Error(`Workspace declarations at ${filePath} require ${location}.alias to be a non-empty string`);
    const alias = typeof entry.alias === 'string' ? entry.alias.trim() : undefined;
    if (alias !== undefined) {
      if (aliases.has(alias)) throw new Error(`Workspace declarations at ${filePath} have duplicate alias: ${alias}`);
      aliases.add(alias);
    }
    if (entry.metadata !== undefined && (!object(entry.metadata) || !jsonValue(entry.metadata)))
      throw new Error(`Workspace declarations at ${filePath} require ${location}.metadata to be a JSON object`);
    return {
      ...base,
      ...(entry.path === undefined ? {} : { path: entry.path as string }),
      ...(alias === undefined ? {} : { alias }),
      ...(entry.metadata === undefined ? {} : { metadata: entry.metadata as Record<string, unknown> }),
    };
  });
  // Retain the legacy parser's case-insensitive duplicate-name rule across the entire document.
  parsePoConfig(
    JSON.stringify({ workspaces: declarations.map(({ name, instructions }) => ({ name, instructions })) }),
    filePath,
  );
  const coordination =
    document.coordination === undefined ? undefined : parseCoordination(document.coordination, declarations, filePath);
  return { declarations, source: 'workspaces.yaml', notices: [], ...(coordination ? { coordination } : {}) };
}

/** One coordinator and its direct members, by exact declaration name, so a cycle cannot be written. */
function parseCoordination(
  value: unknown,
  declarations: readonly WorkspaceDeclaration[],
  filePath: string,
): WorkspaceCoordinationDeclaration {
  const fail = (detail: string) => new Error(`Workspace coordination at ${filePath} ${detail}`);
  if (!object(value) || Object.keys(value).some((key) => key !== 'coordinator' && key !== 'members'))
    throw fail('must contain only coordinator and members');
  const declared = new Set(declarations.map((entry) => entry.name));
  const { coordinator, members } = value;
  if (typeof coordinator !== 'string' || !declared.has(coordinator))
    throw fail('requires coordinator to name a declared workspace');
  if (!Array.isArray(members) || members.length === 0) throw fail('requires a non-empty members list');
  const seen = new Set<string>();
  for (const member of members) {
    if (typeof member !== 'string' || !declared.has(member))
      throw fail(`requires every member to name a declared workspace: ${String(member)}`);
    if (member === coordinator) throw fail(`cannot list its coordinator as a member: ${member}`);
    if (seen.has(member)) throw fail(`has a duplicate member: ${member}`);
    seen.add(member);
  }
  return { coordinator, members: [...seen] };
}

export interface ReadPoConfigOptions {
  readonly path: ConfigPath;
  /** Defaults to the host's home directory. */
  readonly homeDirectory?: string;
  /** Admitted environment for locating Po home and member overrides. Defaults to empty. */
  readonly environment?: ConfigEnvironment;
}

function resolved(options: ReadPoConfigOptions): { homeDirectory: string; environment: ConfigEnvironment } {
  if (options.homeDirectory === undefined) {
    throw new Error('ReadPoConfigOptions.homeDirectory is required; inject HostRuntime.homeDirectory.');
  }
  return {
    homeDirectory: options.homeDirectory,
    environment: options.environment ?? {},
  };
}

/** Reads only the machine owner's config, never repository or org-member preferences. */
export async function readHostMarketplaceOrigin(
  fs: FileSystem,
  homeDirectory: string,
  environment: ConfigEnvironment,
  context: IoContext,
  pathService: ConfigPath,
): Promise<string> {
  const file = globalPoConfigPath(homeDirectory, environment, pathService);
  const config = configFromText(await readTextIfExists(fs, file, context), file);
  return marketplaceOrigin(config.marketplace?.url);
}

const readText = (fs: FileSystem, filePath: string | undefined, context: IoContext) =>
  filePath === undefined ? Promise.resolve(undefined) : readTextIfExists(fs, filePath, context);

/**
 * Loads the merged global and repository config over a FileSystem. A missing
 * file contributes the defaults, so a host with neither file, such as a fresh
 * Durable Object filesystem, reads the same config as an empty Node home.
 * One person's cached global settings sit beneath the host file, portable keys only: the session starter's
 * when the environment names one, else the host owner's.
 */
export async function readPoConfig(
  fs: FileSystem,
  repoRoot: string,
  context: IoContext,
  options: ReadPoConfigOptions,
  engine?: ConfigEngine,
): Promise<PoConfig> {
  const pathService = options.path;
  return readMerged(pathService, fs, repoRoot, context, resolved(options), undefined, false, engine);
}

/** Compatibility projection for the public Plan loader. Runtime plugins use the admitted snapshot. */
export async function readPlanningConfig(...args: Parameters<typeof readPoConfig>): Promise<Pick<PoConfig, 'modes'>> {
  const { modes } = await readPoConfig(...args);
  return modes ? { modes } : {};
}

interface SourceOptions {
  readonly path: ConfigPath;
  readonly fs: FileSystem;
  readonly homeDirectory: string;
  readonly environment: ConfigEnvironment;
}

export function createHostConfigService({
  path: pathService,
  fs,
  homeDirectory,
  environment,
}: SourceOptions): HostConfigService {
  const path = globalPoConfigPath(homeDirectory, environment, pathService);
  return {
    path,
    async read(options) {
      const text = await readText(fs, path, BACKGROUND_CONTEXT);
      return {
        path,
        text,
        settings: options?.lenient ? lenientConfigFromText(text, path).config : configFromText(text, path),
      };
    },
    global: () => readGlobalSettingsLayer(fs, BACKGROUND_CONTEXT, { path: pathService, homeDirectory, environment }),
  };
}

export function createWorkspaceConfigService({
  path: pathService,
  fs,
  homeDirectory,
  environment,
  workspaceRoot,
  reviewFeaturesTrusted,
}: SourceOptions & {
  readonly workspaceRoot: string;
  readonly reviewFeaturesTrusted?: boolean;
}): WorkspaceConfigService {
  const path = repositoryPoConfigPath(workspaceRoot, environment, pathService);
  const source = repositoryConfigFor(pathService, workspaceRoot, homeDirectory, environment);
  return {
    path,
    ...(reviewFeaturesTrusted ? { reviewFeaturesTrusted } : {}),
    async read(options) {
      const text = await readText(fs, source, BACKGROUND_CONTEXT);
      return {
        path,
        text,
        settings: options?.lenient ? lenientConfigFromText(text, path).config : configFromText(text, path),
      };
    },
    merged: (override) =>
      readMerged(
        pathService,
        fs,
        workspaceRoot,
        BACKGROUND_CONTEXT,
        { homeDirectory, environment },
        override,
        reviewFeaturesTrusted,
      ),
  };
}

async function readMerged(
  pathService: ConfigPath,
  fs: FileSystem,
  repoRoot: string,
  context: IoContext,
  { homeDirectory, environment }: Omit<SourceOptions, 'fs' | 'path'>,
  override?: ConfigPreview,
  reviewFeaturesTrusted = false,
  engine?: ConfigEngine,
): Promise<PoConfig> {
  const { globalPath, repositoryPath, cachePath, ownerPath } = engine
    ? await engine.discover(repoRoot, homeDirectory, environment.PO_HOME, environment.PO_ENVIRONMENT)
    : discoverConfig(pathService, repoRoot, homeDirectory, environment);
  const parse = (file: string, text: string | undefined) =>
    engine && text !== undefined ? engine.parse(file, text) : configFromText(text, file);
  const hostText = override?.scope === 'host' ? override.text : await readText(fs, globalPath, context);
  const cacheText = await readText(fs, cachePath, context);
  const member = globalSettingsMember(environment, await readText(fs, ownerPath, context));
  const globalConfig = await parse(globalPath, withGlobalLayer(cacheText, hostText, member));
  const repositoryConfig =
    repositoryPath === undefined
      ? defaultPoConfig()
      : await parse(
          repositoryPath,
          override?.scope === 'workspace' ? override.text : await readText(fs, repositoryPath, context),
        );
  return mergeConfigLayers(globalConfig, repositoryConfig, environment, { reviewFeaturesTrusted });
}

/**
 * The global settings layer `readPoConfig` puts beneath the host file, on its own: the same person's cached
 * copy, portable keys only. Empty when there is none, so it parses as an empty config.
 */
export async function readGlobalSettingsLayer(
  fs: FileSystem,
  context: IoContext,
  options: ReadPoConfigOptions,
): Promise<string> {
  const pathService = options.path;
  const { homeDirectory, environment } = resolved(options);
  const cacheText = await readText(fs, globalSettingsCachePath(homeDirectory, environment, pathService), context);
  const member = globalSettingsMember(
    environment,
    await readText(fs, globalSettingsOwnerPath(pathService, homeDirectory, environment), context),
  );
  return withGlobalLayer(cacheText, '', member) ?? '';
}

/**
 * Refreshes the global settings cache from what the host's federation answers: one entry for each person
 * whose grant it holds. `ok` replaces that person's copy and `removed` (they left the team, or took the
 * grant back) drops it, as does having no entry at all. Any other refusal keeps their last copy, and no
 * answer, such as no network, keeps the whole cache.
 */
export async function refreshGlobalSettingsCache(
  fs: FileSystem,
  accountCall: (operation: string, input: unknown) => Promise<unknown>,
  context: IoContext,
  options: Required<Omit<ReadPoConfigOptions, 'path'>> & Pick<ReadPoConfigOptions, 'path'>,
): Promise<'written' | 'removed' | 'kept'> {
  const pathService = options.path;
  const answers = await accountCall(GLOBAL_SETTINGS_READ_OPERATION, {}).catch(() => undefined);
  if (!Array.isArray(answers)) return 'kept';
  const cachePath = globalSettingsCachePath(options.homeDirectory, options.environment, pathService);
  const before = globalSettingsRecords(await readText(fs, cachePath, context));
  const after: GlobalSettingsRecord[] = [];
  for (const answer of answers as ({ ok?: unknown; yaml?: unknown; code?: unknown; binding?: unknown } | null)[]) {
    const binding = answer?.binding;
    // An answer that names nobody is about nobody, so it is never written.
    if (!answer || !isGlobalSettingsBinding(binding)) continue;
    const last = before.find((record) => sameGlobalSettingsBinding(record.binding, binding));
    if (answer.ok === true && typeof answer.yaml === 'string') after.push({ binding, yaml: answer.yaml });
    else if (answer.code !== 'removed' && last) after.push(last);
  }
  if (JSON.stringify(after) === JSON.stringify(before)) return 'kept';
  if (after.length) {
    await writeFileAtomic(fs, cachePath, JSON.stringify({ members: after }), context, pathService);
    return 'written';
  }
  const removed = await fs.remove(cachePath, { force: true }, context);
  if (!removed.ok) throw new Error(`Could not remove ${cachePath}`, { cause: removed.error });
  return 'removed';
}

/**
 * As `readPoConfig`, global layer included, tolerating unknown keys, rejected values and host-only keys in the
 * repository file: each is left out and reported, and every valid sibling still loads.
 */
export async function readPoConfigLenient(
  fs: FileSystem,
  repoRoot: string,
  context: IoContext,
  options: ReadPoConfigOptions,
): Promise<LenientParseResult> {
  const pathService = options.path;
  const { homeDirectory, environment } = resolved(options);
  const globalPath = globalPoConfigPath(homeDirectory, environment, pathService);
  const repositoryPath = repositoryConfigFor(pathService, repoRoot, homeDirectory, environment);
  const member = globalSettingsMember(
    environment,
    await readText(fs, globalSettingsOwnerPath(pathService, homeDirectory, environment), context),
  );
  const hostText = withGlobalLayer(
    await readText(fs, globalSettingsCachePath(homeDirectory, environment, pathService), context),
    await readText(fs, globalPath, context),
    member,
  );
  const globalConfig = lenientConfigFromText(hostText, globalPath);
  const repositoryConfig =
    repositoryPath === undefined
      ? lenientConfigFromText(undefined, '')
      : lenientConfigFromText(await readText(fs, repositoryPath, context), repositoryPath);
  return mergeLenientLayers(globalConfig, repositoryConfig, environment, repositoryPath ?? '');
}

/**
 * The host document with the Global layer merged beneath it, as JSON (which is YAML). An unparsable host file
 * is returned unchanged so `configFromText` reports it with its path, exactly as `withGlobalLayer` does.
 */
function hostTextBeneath(globalSettingsText: string, hostText: string | undefined): string | undefined {
  let host: unknown;
  try {
    host = parseYaml(hostText ?? '');
  } catch {
    return hostText;
  }
  return JSON.stringify(mergeGlobalConfigLayer(parseYaml(globalSettingsText), host));
}

/**
 * The two config files kept apart, with the merge alongside them.
 *
 * `repoRoot` is optional because the global file is complete on its own: a
 * settings surface with no repository in view still has settings to show.
 * `includeGlobalLayer` adds the cached issuer-global layer beneath the host file, as `readPoConfig` applies
 * it; off by default so runtime readers keep their two-layer view.
 */
export async function readPoConfigLayers(
  fs: FileSystem,
  repoRoot: string | undefined,
  context: IoContext,
  options: ReadPoConfigOptions & { includeGlobalLayer?: boolean },
): Promise<PoConfigLayers> {
  const pathService = options.path;
  const { homeDirectory, environment } = resolved(options);
  const globalPath = globalPoConfigPath(homeDirectory, environment, pathService);
  const repositoryPath =
    repoRoot === undefined ? undefined : repositoryConfigFor(pathService, repoRoot, homeDirectory, environment);
  const globalText = await readText(fs, globalPath, context);
  const repositoryText = await readText(fs, repositoryPath, context);
  const globalLayer = layerFromText(globalPath, globalText);
  const repositoryLayer =
    repositoryPath === undefined ? absentRepositoryLayer() : layerFromText(repositoryPath, repositoryText);
  const repositoryConfig =
    repositoryPath === undefined ? defaultPoConfig() : configFromText(repositoryText, repositoryPath);
  if (!options.includeGlobalLayer) {
    const effective = mergeConfigLayers(configFromText(globalText, globalPath), repositoryConfig, environment);
    return composeConfigLayers(globalLayer, repositoryLayer, effective);
  }
  const globalSettingsText = await readGlobalSettingsLayer(fs, context, {
    path: pathService,
    homeDirectory,
    environment,
  });
  const globalSettingsLayer = layerFromText(
    globalSettingsCachePath(homeDirectory, environment, pathService),
    globalSettingsText === '' ? undefined : globalSettingsText,
  );
  const hostText = globalSettingsText === '' ? globalText : hostTextBeneath(globalSettingsText, globalText);
  const effective = mergeConfigLayers(configFromText(hostText, globalPath), repositoryConfig, environment);
  return composeConfigLayers(globalLayer, repositoryLayer, effective, globalSettingsLayer);
}

export {
  globalPoConfigDirectory,
  globalPoConfigPath,
  globalSettingsCachePath,
  globalSettingsPeople,
  isGlobalPoConfigRoot,
  SESSION_MEMBER_ENVIRONMENT,
  repositoryPoConfigPath,
  resolvePlanningPlansDirectory,
} from './core';
export type { ConfigEnvironment, GlobalSettingsPerson } from './core';
