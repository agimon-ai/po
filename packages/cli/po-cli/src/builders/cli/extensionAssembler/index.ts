// sync: package resolvers implement po-config's synchronous LayerResolvers contract.
import { isLocalPackageSpecifier, type LayerResolvers, type PresetsConfig } from '@agimon-ai/po-config/presets';
import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import {
  declaredServerPackagesOf,
  FIXED_CORE_PACKAGES as FIXED_CORE_PACKAGE_NAMES,
} from '@agimon-ai/po-core/serverPlugin';

import { cliHost, fileURLToPath } from '../../../bin/hostBootstrap';
import { FixedPackageSelectionError } from '../../../dataTypes/extensionAssemblerErrors';
import { ownEntry } from '../entryResolution';

const {
  checkoutPackageEntry,
  consumerPackageEntry,
  localEntries,
  localEntry,
  localPackageEntries,
  localPackageExport,
  localPackageName: resolveLocalPackageName,
  optionalPackageEntry: resolveOptionalPackageEntry,
  packageEntry: resolvePackageEntry,
  splitPackageSpecifier,
} = cliHost.drivers.modules;
const { canonicalModulePath } = cliHost.drivers;
const { existsSync, readFileSync, realpathSync } = cliHost.compositionFiles;

export interface ExtensionLayerResolvers extends LayerResolvers {
  /** Resolves a path authored under packages to its native discovery anchor. */
  localPackageEntries?: (specifier: string, baseDirectory: string) => string[] | undefined;
  /** Canonical manifest name for a path that represents a package directory. */
  localPackageName?: (specifier: string, baseDirectory: string) => string | undefined;
}

export interface ExtensionContext {
  /** Named mode whose occurrence is part of composition identity. */
  preset?: string;
  /** Ordered layer occurrences selected by the active preset. */
  layers: string[];
  presetsConfig: PresetsConfig;
  /** Resolver override used by synchronized replay. */
  resolvers?: ExtensionLayerResolvers;
  /**
   * Turns a configured package that does not resolve yet (not installed, or a local package
   * not built) into a missing selection with a diagnostic instead of an error, so a host that
   * only reads what sync prepared can still open. A fixed host package selected as a feature
   * still throws: that is a configuration error, not something sync can fix.
   */
  tolerateUnsynced?: boolean;
}

export type SelectedEntryKind = 'extension' | 'package';
type ExtensionResolutionOutcome = 'resolved' | 'missing-optional';

/**
 * One resolver-derived extension occurrence.
 *
 * This remains private to Po composition. It is not package metadata and
 * deliberately retains authored duplicates even though activation paths are
 * deduplicated later.
 */
interface ResolvedExtensionSelection {
  readonly layer: string;
  readonly layerIndex: number;
  readonly entryKind: SelectedEntryKind;
  readonly entryIndex: number;
  readonly manifestIndex: number;
  readonly selector: string;
  readonly sourceFile?: string;
  readonly baseDirectory: string;
  readonly optional: boolean;
  readonly outcome: ExtensionResolutionOutcome;
  readonly path?: string;
  readonly canonicalPath?: string;
  readonly diagnostic?: string;
  readonly config?: Record<string, unknown>;
}

export interface CompositionLayerOccurrence {
  readonly name: string;
  readonly index: number;
  readonly sourceFile?: string;
  readonly baseDirectory: string;
}

/** Internal normalized composition shared by sync, bundles, and the session server. */
export interface ExtensionComposition {
  readonly preset?: {
    readonly name: string;
    readonly sourceFile?: string;
    readonly baseDirectory?: string;
  };
  readonly layers: readonly CompositionLayerOccurrence[];
  readonly selections: readonly ResolvedExtensionSelection[];
  /** Entries whose owning packages this composition selects, for native package discovery. */
  readonly packageEntries: readonly string[];
  /** Stable identity of this composition, published as the session's composition fingerprint. */
  readonly fingerprint: string;
}

const DEFAULT_SELECTION_LAYER = 'default';
const DEFAULT_SELECTION_LAYER_INDEX = -1;

const FIXED_CORE_PACKAGES = new Set<string>(FIXED_CORE_PACKAGE_NAMES);

/** A fixed Po host package: the only kind whose manifest may make a load failure fatal. */
export const isFixedHostPackage = (name: string): boolean => FIXED_CORE_PACKAGES.has(name);

/**
 * The config Safe Mode composes from. Presets and layers keep their names, so saved selections stay valid, but they
 * select no package or extension: only the fixed host packages load.
 */
export const fixedPackagesOnly = ({ default: _default, ...config }: PresetsConfig): PresetsConfig => ({
  ...config,
  layers: Object.fromEntries(
    Object.entries(config.layers).map(([name, { packages: _packages, extensions: _extensions, ...layer }]) => [
      name,
      layer,
    ]),
  ),
});

/** Native server entries of the fixed host packages every composition selects. */
const CORE_PACKAGE_ENTRIES = [
  '@agimon-ai/po-mode/extensions/server',
  '@agimon-ai/po-config/extensions/server',
  '@agimon-ai/po-db/extensions/server',
  '@agimon-ai/po-registry/extensions/server',
  '@agimon-ai/po-lang/extensions/server',
  '@agimon-ai/po-vault/extensions/server',
  '@agimon-ai/po-environment/extensions/server',
  '@agimon-ai/po-ui/extensions/server',
  '@agimon-ai/po-builtin-tools/extensions/server',
  '@agimon-ai/po-notification/extensions/server',
  '@agimon-ai/po-profile/extensions/server',
  '@agimon-ai/po-blocker/extensions/server',
  '@agimon-ai/po-home/extensions/server',
  '@agimon-ai/po-intelligence/extensions/server',
  '@agimon-ai/po-wake/extensions/server',
  '@agimon-ai/po-preset/extensions/server',
  '@agimon-ai/po-skill/extensions/server',
  '@agimon-ai/po-domain/extensions/server',
  '@agimon-ai/po-artifact/extensions/server',
  '@agimon-ai/po-author/extensions/server',
  '@agimon-ai/po-autocompact/extensions/server',
  '@agimon-ai/po-scaffold/extensions/server',
  '@agimon-ai/po-infinite-canvas/extensions/server',
  '@agimon-ai/po-approval/extensions/server',
  '@agimon-ai/po-review/extensions/server',
  '@agimon-ai/po-session-mcp/extensions/server',
  '@agimon-ai/po-federation/extensions/server',
  '@agimon-ai/po-pi-extension/extensions/server',
  '@agimon-ai/po-remote/extensions/server',
  '@agimon-ai/po-audit-trail/extensions/server',
] as const;
const CACHE_PACKAGE_ENTRY = '@agimon-ai/po-cache/extensions/server';
const SESSION_PACKAGE_ENTRY = '@agimon-ai/po-network/extensions/server';
/** Po's own server package, resolved through the distribution like any own entry. */
const PO_SERVER_ENTRY = 'server';

/** Manifest fields through which a selected package contributes to a Po host. */
const PO_CONTRIBUTION_FIELDS = ['poServer', 'poWeb', 'poMcp'] as const;

/**
 * Resolves a selected package to its built server entry, or to its manifest as the discovery
 * anchor of a web or MCP only package. A package with no Po contribution resolves empty.
 */
function nativePackageEntries(manifestPath: string, resolveExport: () => string | undefined): string[] {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  const root = cliHost.path.dirname(realpathSync(manifestPath));
  const declaration = declaredServerPackagesOf(root, manifest)[0];
  if (!declaration) {
    return PO_CONTRIBUTION_FIELDS.some((field) => manifest[field] !== undefined)
      ? [cliHost.path.join(root, 'package.json')]
      : [];
  }
  const exported = resolveExport();
  const dist = cliHost.path.resolve(root, declaration.dist);
  if (!exported || !existsSync(dist) || realpathSync(exported) !== realpathSync(dist)) {
    throw new Error(
      `Native package ${declaration.packageName} must export its built poServer dist as ./extensions/server.`,
    );
  }
  return [realpathSync(dist)];
}

/** Resolve only after admission. A symlink must not redirect the migration import outside the package. */
export async function migrationEntry(files: FileSystem, directory: string, dist: string): Promise<string> {
  const root = getOrThrow(await files.canonicalPath(directory, BACKGROUND_CONTEXT));
  const built = getOrThrow(await files.canonicalPath(cliHost.path.resolve(directory, dist), BACKGROUND_CONTEXT));
  const relative = cliHost.path.relative(root, built);
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith('..' + cliHost.path.sep) ||
    cliHost.path.isAbsolute(relative)
  )
    throw new Error('Migration entry escapes package');
  return built;
}

/** Resolves an installed package selection, or one explicit export subpath, from root. */
function installedPackageEntries(
  specifier: string,
  root: string,
  environment: Record<string, string | undefined> = cliHost.runtime.environment ?? {},
): string[] | undefined {
  if (splitPackageSpecifier(specifier).subpath !== '.') {
    const entry = consumerPackageEntry(specifier, root, environment);
    return entry ? [realpathSync(entry)] : undefined;
  }
  const manifestPath = consumerPackageEntry(`${specifier}/package.json`, root, environment);
  return manifestPath
    ? nativePackageEntries(manifestPath, () =>
        consumerPackageEntry(`${specifier}/extensions/server`, root, environment),
      )
    : undefined;
}

function localSelectedPackageEntries(specifier: string, baseDirectory: string): string[] | undefined {
  const manifest = cliHost.path.resolve(baseDirectory, specifier, 'package.json');
  return existsSync(manifest)
    ? nativePackageEntries(manifest, () => localPackageExport(specifier, baseDirectory, './extensions/server'))
    : localPackageEntries(specifier, baseDirectory);
}

const HOST_DIRECTORY = cliHost.path.dirname(fileURLToPath(import.meta.url));

export const LAYER_RESOLVERS: ExtensionLayerResolvers = {
  ownEntry,
  packageEntry: (specifier) => resolvePackageEntry(specifier, import.meta.url, cliHost.runtime.environment ?? {}),
  optionalPackageEntry: (specifier) =>
    resolveOptionalPackageEntry(specifier, import.meta.url, cliHost.runtime.environment ?? {}),
  packageEntries: (specifier) => {
    const entries = installedPackageEntries(specifier, HOST_DIRECTORY);
    if (!entries) throw new Error(`Cannot resolve package ${specifier}.`);
    return entries;
  },
  optionalPackageEntries: (specifier) => installedPackageEntries(specifier, HOST_DIRECTORY),
  localEntry,
  localEntries,
  localPackageEntries: localSelectedPackageEntries,
  localPackageName: resolveLocalPackageName,
};

function missingConsumerPackage(name: string, consumerRoot: string): Error {
  return new Error(`Cannot resolve configured package "${name}" from ${consumerRoot}.`);
}

/**
 * Resolves configured packages only from the consumer, while fixed core entries
 * may fall back to the host package's private dependency closure. `environment` names
 * the Po home whose shared runtime answers after the consumer's own tree.
 */
export function createLayerResolvers(
  consumerRoot?: string,
  environment: Record<string, string | undefined> = cliHost.runtime.environment ?? {},
): ExtensionLayerResolvers {
  if (!consumerRoot) return LAYER_RESOLVERS;
  // Fixed host packages must match the executable, even when home contains an older installation.
  const fallbackEntry = (name: string): string | undefined =>
    FIXED_CORE_PACKAGES.has(packageName(name))
      ? resolveOptionalPackageEntry(name, import.meta.url, environment)
      : undefined;
  // A checkout executable with no installed copy in the consumer still runs its own fixed packages.
  const entryOf = (name: string): string | undefined =>
    fallbackEntry(name) ??
    consumerPackageEntry(name, consumerRoot, environment) ??
    (FIXED_CORE_PACKAGES.has(packageName(name)) ? checkoutPackageEntry(name, import.meta.url) : undefined);
  const requiredEntry = (name: string): string => {
    const entry = entryOf(name);
    if (!entry) throw missingConsumerPackage(name, consumerRoot);
    return entry;
  };
  const requiredEntries = (name: string): string[] => {
    const entries = installedPackageEntries(name, consumerRoot, environment);
    if (!entries) throw missingConsumerPackage(name, consumerRoot);
    return entries;
  };
  return {
    ownEntry,
    packageEntry: requiredEntry,
    optionalPackageEntry: entryOf,
    packageEntries: requiredEntries,
    optionalPackageEntries: (name) => installedPackageEntries(name, consumerRoot, environment),
    localEntry,
    localEntries,
    localPackageEntries: localSelectedPackageEntries,
    localPackageName: resolveLocalPackageName,
  };
}

function packageName(specifier: string): string {
  const segments = specifier.split('/');
  return specifier.startsWith('@') ? segments.slice(0, 2).join('/') : (segments[0] ?? specifier);
}

function assertFeaturePackage(specifier: string, layer: string): void {
  const selectedPackage = packageName(specifier);
  if (FIXED_CORE_PACKAGES.has(selectedPackage)) {
    throw new FixedPackageSelectionError({
      message: `Layer "${layer}" cannot select fixed Po host package "${selectedPackage}" as a feature extension.`,
    });
  }
}

function resolveLocalExtensionEntries(
  resolvers: ExtensionLayerResolvers,
  specifier: string,
  baseDirectory: string,
): string[] | undefined {
  const resolved = resolvers.localEntries?.(specifier, baseDirectory);
  if (resolved !== undefined) return resolved;
  const single = resolvers.localEntry(specifier, baseDirectory);
  return single ? [single] : undefined;
}

function resolveLocalPackageSelections(
  resolvers: ExtensionLayerResolvers,
  specifier: string,
  baseDirectory: string,
): string[] | undefined {
  const resolved = resolvers.localPackageEntries?.(specifier, baseDirectory);
  if (resolved !== undefined) return resolved;
  return resolveLocalExtensionEntries(resolvers, specifier, baseDirectory);
}

interface SelectionIdentity {
  layer: string;
  layerIndex: number;
  entryKind: SelectedEntryKind;
  entryIndex: number;
  selector: string;
  sourceFile?: string;
  baseDirectory: string;
  optional: boolean;
  config?: Record<string, unknown>;
}

function resolvedSelection(
  identity: SelectionIdentity,
  manifestIndex: number,
  resolvedPath: string,
): ResolvedExtensionSelection {
  return {
    ...identity,
    manifestIndex,
    outcome: 'resolved',
    path: resolvedPath,
    canonicalPath: canonicalModulePath(resolvedPath),
  };
}

function missingOptionalSelection(identity: SelectionIdentity, diagnostic: string): ResolvedExtensionSelection {
  return {
    ...identity,
    manifestIndex: 0,
    outcome: 'missing-optional',
    diagnostic,
  };
}

/**
 * The selectors a tolerant composition left out because they do not resolve yet: the missing
 * selections of entries that are not optional, each once, in composition order.
 */
export function unsyncedSelectors(compositions: readonly ExtensionComposition[]): string[] {
  return [
    ...new Set(
      compositions.flatMap((composition) =>
        composition.selections
          .filter((selection) => selection.outcome === 'missing-optional' && !selection.optional)
          .map((selection) => selection.selector),
      ),
    ),
  ];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveDefinitionSelections(
  definition: PresetsConfig['layers'][string],
  layer: string,
  layerIndex: number,
  resolvers: ExtensionLayerResolvers,
  tolerateUnsynced = false,
): ResolvedExtensionSelection[] {
  const resolvedSelections: ResolvedExtensionSelection[] = [];
  const extensionEntries = definition.extensions ?? [];
  for (const [entryIndex, selector] of extensionEntries.entries()) {
    const identity: SelectionIdentity = {
      layer,
      layerIndex,
      entryKind: 'extension',
      entryIndex,
      selector,
      ...(definition.filePath ? { sourceFile: definition.filePath } : {}),
      baseDirectory: definition.baseDirectory,
      optional: false,
    };
    if (!isLocalPackageSpecifier(selector, cliHost.path)) {
      resolvedSelections.push(resolvedSelection(identity, 0, resolvers.ownEntry(selector)));
      continue;
    }
    const resolved = resolveLocalExtensionEntries(resolvers, selector, definition.baseDirectory);
    if (!resolved?.length) {
      throw new Error(
        `Layer "${layer}" extension "${selector}" does not resolve under ${definition.baseDirectory}. ` +
          'Point it at a Pi extension file or directory.',
      );
    }
    resolved.forEach((resolvedPath, manifestIndex) => {
      resolvedSelections.push(resolvedSelection(identity, manifestIndex, resolvedPath));
    });
  }

  const packageOffset = extensionEntries.length;
  for (const [packageIndex, configured] of (definition.packages ?? []).entries()) {
    const selector = typeof configured === 'string' ? configured : configured.name;
    // Older po init templates explicitly selected these now-fixed foundations.
    if (selector === '@agimon-ai/po-autocompact' || selector === '@agimon-ai/po-blocker') continue;
    const optional = typeof configured === 'string' ? false : configured.optional === true;
    const configValue = typeof configured === 'string' ? undefined : configured.config;
    const identity: SelectionIdentity = {
      layer,
      layerIndex,
      entryKind: 'package',
      entryIndex: packageOffset + packageIndex,
      selector,
      ...(definition.filePath ? { sourceFile: definition.filePath } : {}),
      baseDirectory: definition.baseDirectory,
      optional,
      ...(configValue === undefined ? {} : { config: configValue }),
    };

    let resolved: string[] | undefined;
    try {
      if (isLocalPackageSpecifier(selector, cliHost.path)) {
        const manifestName = resolvers.localPackageName?.(selector, definition.baseDirectory);
        if (manifestName) assertFeaturePackage(manifestName, layer);
        resolved = resolveLocalPackageSelections(resolvers, selector, definition.baseDirectory);
      } else {
        assertFeaturePackage(selector, layer);
        if (optional) {
          resolved = resolvers.optionalPackageEntries?.(selector);
          if (resolved === undefined && !resolvers.optionalPackageEntries) {
            const single = resolvers.optionalPackageEntry(selector);
            resolved = single ? [single] : undefined;
          }
        } else {
          resolved = resolvers.packageEntries?.(selector) ?? [resolvers.packageEntry(selector)];
        }
      }
    } catch (error) {
      if (optional || (tolerateUnsynced && !(error instanceof FixedPackageSelectionError))) {
        resolvedSelections.push(missingOptionalSelection(identity, errorMessage(error)));
        continue;
      }
      if (error instanceof Error) throw error;
      throw new Error(errorMessage(error), { cause: error });
    }

    if (!resolved?.length && tolerateUnsynced && !optional) {
      resolvedSelections.push(
        missingOptionalSelection(
          identity,
          `Package "${selector}" is not synced yet: it resolves to no Po server, web or MCP contribution.`,
        ),
      );
      continue;
    }
    if (!resolved?.length) {
      if (optional) {
        resolvedSelections.push(
          missingOptionalSelection(
            identity,
            `Optional package "${selector}" is unavailable or declares no Po server, web or MCP contribution.`,
          ),
        );
        continue;
      }
      if (isLocalPackageSpecifier(selector, cliHost.path)) {
        throw new Error(
          `Layer "${layer}" package "${selector}" does not resolve under ${definition.baseDirectory}. ` +
            'Point it at an extension file, or a package directory whose package.json declares a Po contribution.',
        );
      }
      throw new Error(`Layer "${layer}" package "${selector}" declares no Po server, web or MCP contribution.`);
    }

    resolved.forEach((resolvedPath, manifestIndex) => {
      resolvedSelections.push(resolvedSelection(identity, manifestIndex, resolvedPath));
    });
  }

  return resolvedSelections;
}

function resolveLayerSelections(
  config: PresetsConfig,
  layer: string,
  layerIndex: number,
  resolvers: ExtensionLayerResolvers,
  tolerateUnsynced: boolean,
): ResolvedExtensionSelection[] {
  const definition = config.layers[layer];
  if (!definition) throw new Error(`Unknown layer: ${layer}`);
  return resolveDefinitionSelections(definition, layer, layerIndex, resolvers, tolerateUnsynced);
}

function resolveDefaultSelections(
  config: PresetsConfig,
  resolvers: ExtensionLayerResolvers,
  tolerateUnsynced: boolean,
): ResolvedExtensionSelection[] {
  if (!config.default) return [];
  return resolveDefinitionSelections(
    config.default,
    DEFAULT_SELECTION_LAYER,
    DEFAULT_SELECTION_LAYER_INDEX,
    resolvers,
    tolerateUnsynced,
  );
}

function resolveSelectedExtensions(context: ExtensionContext): ResolvedExtensionSelection[] {
  const resolvers = context.resolvers ?? LAYER_RESOLVERS;
  return context.layers.flatMap((layer, layerIndex) =>
    resolveLayerSelections(context.presetsConfig, layer, layerIndex, resolvers, context.tolerateUnsynced === true),
  );
}

function deduplicatePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const selected: string[] = [];
  for (const entry of paths) {
    const identity = canonicalModulePath(entry);
    if (seen.has(identity)) continue;
    seen.add(identity);
    selected.push(entry);
  }
  return selected;
}

function selectedFeaturePaths(selections: readonly ResolvedExtensionSelection[]): string[] {
  return deduplicatePaths(
    selections.flatMap((entry) => (entry.outcome === 'resolved' && entry.path ? [entry.path] : [])),
  );
}

/** Package anchors in the order the previous host activated them, so discovery order holds. */
function selectedPackageEntries(
  resolve: ExtensionLayerResolvers,
  distributionPaths: readonly string[],
  featurePaths: readonly string[],
): string[] {
  return deduplicatePaths([
    resolve.ownEntry(PO_SERVER_ENTRY),
    ...CORE_PACKAGE_ENTRIES.map((entry) => resolve.packageEntry(entry)),
    ...distributionPaths,
    ...featurePaths,
    resolve.packageEntry(CACHE_PACKAGE_ENTRY),
    resolve.packageEntry(SESSION_PACKAGE_ENTRY),
  ]);
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalValue(entry)]),
  );
}

/** Resolve one deterministic composition from authored layer occurrences. */
export function resolveExtensionComposition(context: ExtensionContext): ExtensionComposition {
  const resolvers = context.resolvers ?? LAYER_RESOLVERS;
  const defaultSelections = resolveDefaultSelections(
    context.presetsConfig,
    resolvers,
    context.tolerateUnsynced === true,
  );
  const layerSelections = resolveSelectedExtensions(context);
  const selections = [...defaultSelections, ...layerSelections];
  const distributionPaths = selectedFeaturePaths(defaultSelections);
  const featurePaths = selectedFeaturePaths(layerSelections);
  const layers = context.layers.map((name, index): CompositionLayerOccurrence => {
    const definition = context.presetsConfig.layers[name];
    if (!definition) throw new Error(`Unknown layer: ${name}`);
    return {
      name,
      index,
      ...(definition.filePath ? { sourceFile: definition.filePath } : {}),
      baseDirectory: definition.baseDirectory,
    };
  });
  const modeSource = context.preset ? context.presetsConfig.presetSources?.[context.preset] : undefined;
  const composition = {
    ...(context.preset
      ? {
          preset: {
            name: context.preset,
            ...(modeSource?.filePath ? { sourceFile: modeSource.filePath } : {}),
            ...(modeSource?.baseDirectory ? { baseDirectory: modeSource.baseDirectory } : {}),
          },
        }
      : {}),
    layers,
    selections,
    packageEntries: selectedPackageEntries(resolvers, distributionPaths, featurePaths),
  };
  // Keys the prompt-cache namespace, so a different selection never shares cached prefixes.
  return {
    ...composition,
    fingerprint: sha256(
      JSON.stringify(
        canonicalValue({ ...composition, canonicalEntries: composition.packageEntries.map(canonicalModulePath) }),
      ),
    ),
  };
}
