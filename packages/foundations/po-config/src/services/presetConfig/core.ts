import type { ConfigDiagnostic } from '../../types/config';
import type { ConfigPath } from '../../types/configPath';
import { PO_DIR, type PoConfigProvenance, type PoConfigSource } from '../layeredConfig';

export type LayerPackageConfig = Record<string, unknown>;

/** One package selected by a layer, plus configuration owned by that package. */
export interface LayerPackage {
  name: string;
  optional?: boolean;
  config?: LayerPackageConfig;
}

/** One configured package found while walking selected layers in order. */
export interface ResolvedPackageConfiguration {
  layer: string;
  specifier: string;
  config: LayerPackageConfig;
  baseDirectory: string;
  filePath?: string;
}

export interface LayerDefinition {
  /**
   * Po built-in names, or Pi-compatible local extension paths.
   * Bare names resolve from Po's own extension entries. Paths beginning
   * with `./` or `../`, plus absolute paths, resolve against the config that
   * declares the layer and may name a script file or extension directory.
   */
  extensions?: string[];
  /**
   * npm specifiers, or local package paths retained for compatibility.
   * Relative paths resolve against the repository root for `.po/presets.yaml`
   * and against the global `.po` directory for
   * `~/.po/presets.yaml`.
   */
  packages?: Array<string | LayerPackage>;
  /** Legacy configuration accepted for compatibility, with no runtime effect. */
  hookGroups?: string[];
}

/** A layer plus the root its relative extension and package paths resolve against. */
export interface ResolvedLayerDefinition extends LayerDefinition {
  baseDirectory: string;
  /** Absolute path of the presets file that declared this layer. */
  filePath?: string;
}

export interface PresetDefinition {
  /** Human-readable purpose used by pickers and agent-facing catalogs. */
  description: string;
  /** Ordered layer names activated by this preset. */
  layers: string[];
}

export interface PresetsConfig {
  /** Unconditional package bundle loaded before packages from selected named layers. */
  default?: ResolvedLayerDefinition;
  layers: Record<string, ResolvedLayerDefinition>;
  /** The preset selected when neither a flag nor the environment names one. */
  defaultPreset: string;
  /** Source that last declared the default, absent for the built-in fallback. */
  defaultPresetSource?: PoConfigProvenance;
  /** Named presets, including their purpose and ordered layers. */
  preset: Record<string, PresetDefinition>;
  /** Declaring source for each surviving named preset. */
  presetSources?: Record<string, PoConfigProvenance>;
}

export interface LayerResolvers {
  ownEntry: (name: string) => string;
  packageEntry: (name: string) => string;
  optionalPackageEntry: (name: string) => string | undefined;
  /** Resolves every standard package.json pi.extensions entry for a package root. */
  packageEntries?: (name: string) => string[];
  /** Optional counterpart to packageEntries. */
  optionalPackageEntries?: (name: string) => string[] | undefined;
  /** Resolves one path-style layer entry against the config that declared it. */
  localEntry: (specifier: string, baseDirectory: string) => string | undefined;
  /** Resolves every Pi extension entry contributed by a local file or directory. */
  localEntries?: (specifier: string, baseDirectory: string) => string[] | undefined;
}

/**
 * The npm package name a layer package specifier stands for, or undefined when
 * it names none. Injected because answering it for a local path reads that
 * directory's package.json, which `moduleResolution` does on Node and a
 * precomputed composition answers on the edge.
 */
export type PackageNameResolver = (specifier: string, baseDirectory: string) => string | undefined;

export interface PresetsDocument {
  default?: unknown;
  layers?: unknown;
  defaultPreset?: unknown;
  preset?: unknown;
}

export const PRESETS_FILE = 'presets.yaml';
const FALLBACK_PRESET = 'copilot';
const presetsRelativePath = (path: ConfigPath) => path.join(PO_DIR, PRESETS_FILE);
const RELATIVE_PREFIXES = ['./', '../'] as const;
const DEFAULT_KEYS = ['packages'] as const;
/** Keys the presets file used before the rename, refused even by a lenient load. */
const RETIRED_PRESET_KEYS = [
  'majorMode', // retired-name
  'defaultMajorMode', // retired-name
] as const;

function assertNoRetiredPresetKeys(source: PoConfigSource<PresetsDocument>): void {
  if (!RETIRED_PRESET_KEYS.some((key) => Object.hasOwn(source.document, key))) return;
  throw new Error(
    `${source.filePath}: majorMode was renamed to preset (defaultMajorMode to defaultPreset).`, // retired-name
  );
}

/**
 * Whether a layer value names a path rather than a built-in or installed package.
 *
 * The same rule Node applies to import specifiers, so a bare name is always a
 * logical name and a path always looks like one.
 */
export function isLocalPackageSpecifier(specifier: string, path: ConfigPath): boolean {
  return path.isAbsolute(specifier) || RELATIVE_PREFIXES.some((prefix) => specifier.startsWith(prefix));
}
const LAYER_PACKAGE_KEYS = ['name', 'optional', 'config'] as const;
const PRESET_KEYS = ['description', 'layers'] as const;
const LAYER_KEYS = ['extensions', 'packages', 'hookGroups'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Rejects unknown keys, or records them in `sink` when a lenient load passed one. The sink travels as an explicit
 * argument so two concurrent loads never mix their diagnostics.
 */
function assertKnownKeys(
  path: ConfigPath,
  value: Record<string, unknown>,
  keys: readonly string[],
  location: string,
  sink?: ConfigDiagnostic[],
): void {
  const unsupported = Object.keys(value).filter((key) => !keys.includes(key));
  if (unsupported.length === 0) return;
  if (sink !== undefined) {
    for (const key of unsupported) {
      sink.push({
        filePath: presetsRelativePath(path),
        path: key,
        message: `${location} has unsupported field`,
        kind: 'unknown-key',
      });
    }
    return;
  }
  throw new Error(`${location} has unsupported field(s): ${unsupported.join(', ')}`);
}

/** Retired package names and what replaces each. */
const RETIRED_PACKAGES: Readonly<Record<string, string>> = {
  '@agimon-ai/po-loop': '@agimon-ai/po-calendar',
  '@agimon-ai/po-major-mode': // retired-name
    '@agimon-ai/po-preset',
  '@agimon-ai/po-minor-mode': // retired-name
    '@agimon-ai/po-mode',
  '@agimon-ai/po-vibe-lint': // retired-name
    '@agimon-ai/po-lint',
};
const RETIRED_LOOP_PACKAGE = '@agimon-ai/po-loop';

function assertNotRetired(name: string, location: string): void {
  const retired = Object.keys(RETIRED_PACKAGES).find((key) => name === key || name.startsWith(`${key}@`));
  if (retired === undefined) return;
  const loopNote =
    retired === RETIRED_LOOP_PACKAGE
      ? ' Loops from the old package are not migrated; recreate them as Calendar events.'
      : '';
  throw new Error(`${location} uses the retired ${retired}. Replace it with ${RETIRED_PACKAGES[retired]}.${loopNote}`);
}

function parseLayerPackage(
  path: ConfigPath,
  layerName: string,
  value: unknown,
  index: number,
  sink?: ConfigDiagnostic[],
): string | LayerPackage {
  const location = `Layer "${layerName}" package[${index}] in ${presetsRelativePath(path)}`;
  if (typeof value === 'string') {
    if (!value.trim()) throw new Error(`${location} must be a non-empty string or mapping`);
    assertNotRetired(value.trim(), location);
    return value.trim();
  }
  if (!isRecord(value)) throw new Error(`${location} must be a non-empty string or mapping`);
  assertKnownKeys(path, value, LAYER_PACKAGE_KEYS, location, sink);
  if (typeof value.name !== 'string' || !value.name.trim()) {
    throw new Error(`${location}.name must be a non-empty string`);
  }
  if (value.optional !== undefined && typeof value.optional !== 'boolean') {
    throw new Error(`${location}.optional must be a boolean`);
  }
  if (value.config !== undefined && !isRecord(value.config)) {
    throw new Error(`${location}.config must be a mapping`);
  }
  assertNotRetired(value.name.trim(), location);
  return {
    name: value.name.trim(),
    ...(value.optional === true ? { optional: true } : {}),
    ...(value.config ? { config: { ...value.config } } : {}),
  };
}

function parseLayerExtensions(path: ConfigPath, layerName: string, value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  const location = `Layer "${layerName}" extensions in ${presetsRelativePath(path)}`;
  if (!Array.isArray(value)) throw new Error(`${location} must be an array`);
  return value.map((entry, index) => {
    if (typeof entry !== 'string' || !entry.trim()) {
      throw new Error(`${location}[${index}] must be a non-empty string`);
    }
    return entry.trim();
  });
}

function parseLayerPackages(
  path: ConfigPath,
  layerName: string,
  value: unknown,
  sink?: ConfigDiagnostic[],
): Array<string | LayerPackage> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error(`Layer "${layerName}" packages in ${presetsRelativePath(path)} must be an array`);
  }
  return value.map((entry, index) => parseLayerPackage(path, layerName, entry, index, sink));
}

function parseDefaultPreset(path: ConfigPath, value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`defaultPreset in ${presetsRelativePath(path)} must be a non-empty string`);
  }
  return value.trim();
}

function parsePresetLayers(path: ConfigPath, presetName: string, value: unknown): string[] {
  const location = `Preset "${presetName}" layers in ${presetsRelativePath(path)}`;
  if (!Array.isArray(value)) throw new Error(`${location} must be an array`);
  return value.map((layerName, index) => {
    if (typeof layerName !== 'string' || !layerName.trim()) {
      throw new Error(`${location}[${index}] must be a non-empty string`);
    }
    return layerName.trim();
  });
}

function legacyPresetDescription(layers: readonly string[]): string {
  return layers.length > 0 ? `Uses layers: ${layers.join(', ')}.` : 'Uses Po Pi core extensions only.';
}

function parsePreset(path: ConfigPath, name: string, value: unknown, sink?: ConfigDiagnostic[]): PresetDefinition {
  if (Array.isArray(value)) {
    const layers = parsePresetLayers(path, name, value);
    return { description: legacyPresetDescription(layers), layers };
  }

  const location = `Preset "${name}" in ${presetsRelativePath(path)}`;
  if (!isRecord(value)) throw new Error(`${location} must be a mapping with description and layers`);
  assertKnownKeys(path, value, PRESET_KEYS, location, sink);
  if (typeof value.description !== 'string' || !value.description.trim()) {
    throw new Error(`${location}.description must be a non-empty string`);
  }
  return {
    description: value.description.trim(),
    layers: parsePresetLayers(path, name, value.layers),
  };
}

function parsePresets(
  path: ConfigPath,
  value: unknown,
  sink?: ConfigDiagnostic[],
): Record<string, PresetDefinition | null> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error(`preset in ${presetsRelativePath(path)} must be a mapping`);
  return Object.fromEntries(
    Object.entries(value).map(([name, definition]) => [
      name,
      definition === null ? null : parsePreset(path, name, definition, sink),
    ]),
  );
}

export function parseLayer(
  path: ConfigPath,
  name: string,
  definition: unknown,
  sink?: ConfigDiagnostic[],
): LayerDefinition {
  if (!isRecord(definition)) throw new Error(`Layer "${name}" in ${presetsRelativePath(path)} must be a mapping`);
  if ('targets' in definition) {
    throw new Error(
      `Layer "${name}" in ${presetsRelativePath(path)} uses removed field "targets"; select availability through presets`,
    );
  }
  if ('config' in definition) {
    throw new Error(
      `Layer "${name}" in ${presetsRelativePath(path)} uses unsupported field "config"; move it under the package entry that owns it`,
    );
  }
  assertKnownKeys(path, definition, LAYER_KEYS, `Layer "${name}" in ${presetsRelativePath(path)}`, sink);
  const extensions = parseLayerExtensions(path, name, definition.extensions);
  const packages = parseLayerPackages(path, name, definition.packages, sink);
  return {
    ...definition,
    ...(extensions === undefined ? {} : { extensions }),
    ...(packages === undefined ? {} : { packages }),
  } as LayerDefinition;
}

function parseLayers(
  path: ConfigPath,
  value: unknown,
  sink?: ConfigDiagnostic[],
): Record<string, LayerDefinition | null> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error(`layers in ${presetsRelativePath(path)} must be a mapping`);
  return Object.fromEntries(
    Object.entries(value).map(([name, definition]) => [
      name,
      definition === null ? null : parseLayer(path, name, definition, sink),
    ]),
  );
}

function parseDefault(path: ConfigPath, value: unknown, sink?: ConfigDiagnostic[]): LayerDefinition {
  const location = `default in ${presetsRelativePath(path)}`;
  if (!isRecord(value)) throw new Error(`${location} must be a mapping with packages`);
  assertKnownKeys(path, value, DEFAULT_KEYS, location, sink);
  if (!Object.hasOwn(value, 'packages')) {
    throw new Error(`Layer "default" packages in ${presetsRelativePath(path)} must be an array`);
  }
  const packages = parseLayerPackages(path, 'default', value.packages, sink);
  return { packages };
}

/**
 * Folds the global and repository presets documents, lowest precedence first.
 *
 * The repository is read last, so it replaces a global layer or preset of
 * the same name. Layers keep the root they were declared under so that a
 * global layer naming `./extensions/x` still points beside the global config
 * once it is loaded from inside some other repository.
 */
export function composePresetsConfig(
  path: ConfigPath,
  sources: ReadonlyArray<PoConfigSource<PresetsDocument>>,
  repoRoot: string,
  environment: Record<string, string | undefined>,
  resolvePackageName: PackageNameResolver,
): PresetsConfig {
  return composePresets(path, sources, repoRoot, environment, resolvePackageName);
}

function composePresets(
  path: ConfigPath,
  sources: ReadonlyArray<PoConfigSource<PresetsDocument>>,
  repoRoot: string,
  environment: Record<string, string | undefined>,
  resolvePackageName: PackageNameResolver,
  sink?: ConfigDiagnostic[],
): PresetsConfig {
  let defaultDefinition: ResolvedLayerDefinition | undefined;
  const layers: Record<string, ResolvedLayerDefinition> = {};
  const preset: Record<string, PresetDefinition> = {};
  const presetSources: Record<string, PoConfigProvenance> = {};
  let defaultPreset = FALLBACK_PRESET;
  let defaultPresetSource: PoConfigProvenance | undefined;
  let hasConfiguredDefault = false;
  for (const source of sources) {
    assertNoRetiredPresetKeys(source);
    if (Object.hasOwn(source.document, 'default')) {
      defaultDefinition = {
        ...parseDefault(path, source.document.default, sink),
        baseDirectory: source.baseDirectory,
        filePath: source.filePath,
      };
    }
    for (const [name, definition] of Object.entries(parseLayers(path, source.document.layers, sink))) {
      if (definition === null) {
        delete layers[name];
        continue;
      }
      layers[name] = {
        ...definition,
        baseDirectory: source.baseDirectory,
        filePath: source.filePath,
      };
    }
    if (Object.hasOwn(source.document, 'defaultPreset')) {
      defaultPreset = parseDefaultPreset(path, source.document.defaultPreset);
      defaultPresetSource = { filePath: source.filePath, baseDirectory: source.baseDirectory };
      hasConfiguredDefault = true;
    }
    for (const [name, definition] of Object.entries(parsePresets(path, source.document.preset, sink))) {
      if (definition === null) {
        delete preset[name];
        delete presetSources[name];
        continue;
      }
      preset[name] = definition;
      presetSources[name] = { filePath: source.filePath, baseDirectory: source.baseDirectory };
    }
  }

  for (const [presetName, definition] of Object.entries(preset)) {
    for (const name of definition.layers) {
      if (!layers[name]) {
        throw new Error(`Unknown layer "${name}" in preset.${presetName} of ${presetsRelativePath(path)}`);
      }
    }
  }
  if (hasConfiguredDefault && !Object.hasOwn(preset, defaultPreset)) {
    throw new Error(`Unknown default preset "${defaultPreset}" in ${presetsRelativePath(path)}`);
  }
  if (environment.PO_DISTRIBUTION === 'desktop') {
    const computerUsePackage = '@agimon-ai/po-computer-use';
    const packages = defaultDefinition?.packages ?? [];
    const hasComputerUse = packages.some((entry) => {
      const specifier = typeof entry === 'string' ? entry : entry.name;
      return resolvePackageName(specifier, defaultDefinition?.baseDirectory ?? repoRoot) === computerUsePackage;
    });
    if (!hasComputerUse) {
      defaultDefinition = {
        ...(defaultDefinition ?? { baseDirectory: repoRoot }),
        packages: [...packages, computerUsePackage],
      };
    }
  }
  return {
    ...(defaultDefinition ? { default: defaultDefinition } : {}),
    layers,
    defaultPreset,
    ...(defaultPresetSource ? { defaultPresetSource } : {}),
    preset,
    presetSources,
  };
}

/**
 * Finds configuration owned by one package while preserving layer and package order.
 * Pass a resolver to match local package paths by name without changing their specifiers.
 */
export function resolvePackageConfigurations(
  config: PresetsConfig,
  names: string[],
  packageName: string,
  resolvePackageName?: PackageNameResolver,
): ResolvedPackageConfiguration[] {
  const normalizedPackageName = packageName.trim();
  if (!normalizedPackageName) throw new Error('Package name must be a non-empty string');
  const configurations: ResolvedPackageConfiguration[] = [];
  const definitions: Array<{ name: string; definition: ResolvedLayerDefinition }> = [];
  if (config.default) definitions.push({ name: 'default', definition: config.default });
  for (const name of names) {
    const definition = config.layers[name];
    if (!definition) throw new Error(`Unknown layer: ${name}`);
    definitions.push({ name, definition });
  }
  for (const { name, definition } of definitions) {
    for (const entry of definition.packages ?? []) {
      if (typeof entry === 'string' || entry.config === undefined) continue;
      const resolvedName = resolvePackageName?.(entry.name, definition.baseDirectory) ?? entry.name;
      if (resolvedName !== normalizedPackageName && !resolvedName.startsWith(`${normalizedPackageName}/`)) continue;
      configurations.push({
        layer: name,
        specifier: entry.name,
        config: { ...entry.config },
        baseDirectory: definition.baseDirectory,
        ...(definition.filePath ? { filePath: definition.filePath } : {}),
      });
    }
  }
  return configurations;
}

/** Resolves one named preset into its configured layer components. */
export function resolveLayers(config: PresetsConfig, preset: string): string[] {
  if (!Object.hasOwn(config.preset, preset)) {
    throw new Error(`Unknown preset: ${preset}. Known presets: ${Object.keys(config.preset).sort().join(', ')}`);
  }
  return [...config.preset[preset]!.layers];
}

function resolveLocalEntries(
  resolvers: LayerResolvers,
  specifier: string,
  baseDirectory: string,
): string[] | undefined {
  const resolved = resolvers.localEntries?.(specifier, baseDirectory);
  if (resolved !== undefined) return resolved;
  const single = resolvers.localEntry(specifier, baseDirectory);
  return single ? [single] : undefined;
}

/** Resolves one layer's extension and package entries to absolute paths. */
export function layerEntries(
  config: PresetsConfig,
  name: string,
  resolvers: LayerResolvers,
  path: ConfigPath,
): string[] {
  const layer = config.layers[name];
  if (!layer) throw new Error(`Unknown layer: ${name}`);
  const entries: string[] = [];
  for (const entry of layer.extensions ?? []) {
    if (!isLocalPackageSpecifier(entry, path)) {
      entries.push(resolvers.ownEntry(entry));
      continue;
    }
    const resolved = resolveLocalEntries(resolvers, entry, layer.baseDirectory);
    if (!resolved?.length) {
      throw new Error(
        `Layer "${name}" extension "${entry}" does not resolve under ${layer.baseDirectory}. ` +
          'Point it at a Pi extension file or directory.',
      );
    }
    entries.push(...resolved);
  }
  for (const entry of layer.packages ?? []) {
    const specifier = typeof entry === 'string' ? entry : entry.name;
    const optional = typeof entry === 'string' ? false : entry.optional === true;
    if (isLocalPackageSpecifier(specifier, path)) {
      const resolved = resolveLocalEntries(resolvers, specifier, layer.baseDirectory);
      if (resolved?.length) entries.push(...resolved);
      else if (!optional) {
        throw new Error(
          `Layer "${name}" package "${specifier}" does not resolve under ${layer.baseDirectory}. ` +
            'Point it at an extension file, or a directory whose package.json declares pi.extensions.',
        );
      }
      continue;
    }
    if (optional) {
      let resolved = resolvers.optionalPackageEntries?.(specifier);
      if (resolved === undefined) {
        const single = resolvers.optionalPackageEntry(specifier);
        resolved = single ? [single] : undefined;
      }
      if (resolved) entries.push(...resolved);
      continue;
    }
    const resolved = resolvers.packageEntries?.(specifier) ?? [resolvers.packageEntry(specifier)];
    if (resolved.length === 0) {
      throw new Error(`Layer "${name}" package "${specifier}" declares no Pi extensions.`);
    }
    entries.push(...resolved);
  }
  return entries;
}

/** As `composePresetsConfig`, collecting unknown keys as diagnostics instead of throwing. */
export function composePresetsConfigLenient(
  path: ConfigPath,
  sources: ReadonlyArray<PoConfigSource<PresetsDocument>>,
  repoRoot: string,
  environment: Record<string, string | undefined>,
  resolvePackageName: PackageNameResolver,
): { config: PresetsConfig; diagnostics: ConfigDiagnostic[] } {
  const diagnostics: ConfigDiagnostic[] = [];
  return {
    config: composePresets(path, sources, repoRoot, environment, resolvePackageName, diagnostics),
    diagnostics,
  };
}
