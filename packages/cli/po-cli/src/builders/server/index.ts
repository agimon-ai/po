import type { PoExpectedServiceProvidersResult } from '@agimon-ai/po-core/headless';
import { aggregateLocale, type LocaleCatalog } from '@agimon-ai/po-core/locale';
import type { PoApiScope } from '@agimon-ai/po-core/packageApi';
import {
  BACKGROUND_CONTEXT,
  FileError,
  type FileSystem,
  getOrThrow,
  pathExists,
  readTextIfExists,
} from '@agimon-ai/po-core/platform';
import {
  type DeclaredServerPackage,
  isOwnerSelected,
  type PoOwnerSelection,
  type PoServerBundleOwner,
  declaredServerPackagesOf,
  orderServerPackages,
} from '@agimon-ai/po-core/serverPlugin';

import { cliHost } from '../../bin/hostBootstrap';
import { type ExtensionComposition, isFixedHostPackage } from '../cli/extensionAssembler';
import { packageRootOf, waitForBuild } from './packageUrl';

/** Read the catalog for a pack from the composition's prepared package roots. */
export function readCompositionLocale(
  roots: readonly string[],
  tag: string,
  files: FileSystem,
): Promise<LocaleCatalog> {
  return aggregateLocale(roots, tag, async (root, locale) => {
    const file = cliHost.path.join(root, 'locales', `${locale}.json`);
    if (!(await pathExists(files, file, BACKGROUND_CONTEXT))) return undefined;
    const canonicalRoot = getOrThrow(await files.canonicalPath(root, BACKGROUND_CONTEXT));
    const canonicalFile = getOrThrow(await files.canonicalPath(file, BACKGROUND_CONTEXT));
    const relative = cliHost.path.relative(canonicalRoot, canonicalFile);
    if (relative === '..' || relative.startsWith(`..${cliHost.path.sep}`) || cliHost.path.isAbsolute(relative)) {
      throw new Error(`Locale catalog escapes package: ${file}`);
    }
    return readTextIfExists(files, canonicalFile, BACKGROUND_CONTEXT);
  });
}

/** The admitted packages declaring a pack select which catalogs the host prepares. */
export async function readCompositionLocales(
  roots: readonly string[],
  files: FileSystem,
): Promise<Readonly<Record<string, LocaleCatalog>>> {
  const tags = await Promise.all(
    roots.map(async (root) => {
      const manifest = JSON.parse(
        getOrThrow(await files.readTextFile(cliHost.path.join(root, 'package.json'), BACKGROUND_CONTEXT)),
      ) as { poLocale?: unknown };
      if (manifest.poLocale === undefined) return undefined;
      if (typeof manifest.poLocale !== 'string') throw new Error(`${root}/package.json: invalid poLocale`);
      return manifest.poLocale;
    }),
  );
  return Object.fromEntries(
    await Promise.all(
      [...new Set(tags.filter((tag) => tag !== undefined))].map(async (tag) => [
        tag,
        await readCompositionLocale(roots, tag, files),
      ]),
    ),
  );
}
/** One server package a composition set selects, with the built entry a host imports. */
export interface ServerPackageCandidate {
  readonly declaration: DeclaredServerPackage;
  /** Absolute, symlink-resolved path of the package's built `dist` entry. */
  readonly module: string;
  /** Every preset and layer that admitted the package. */
  readonly owners: readonly PoServerBundleOwner[];
}

export interface ServerProviderInventory {
  readonly providers: readonly {
    readonly packageName: string;
    readonly scopes: readonly PoApiScope[];
    readonly provides: readonly string[];
    readonly owners: readonly PoServerBundleOwner[];
  }[];
  readonly unresolved: readonly {
    readonly name: string;
    readonly owners: readonly PoServerBundleOwner[];
  }[];
}

export interface ServerPackageBundle {
  readonly candidates: ServerPackageCandidate[];
  readonly inventory: ServerProviderInventory;
}

export function resolveExpectedServiceProviders(
  inventory: ServerProviderInventory,
  contractName: string,
  selection: PoOwnerSelection,
): PoExpectedServiceProvidersResult {
  const unresolved = [
    ...new Set(
      inventory.unresolved
        .filter((entry) => entry.owners.some((owner) => isOwnerSelected(owner, selection)))
        .map((entry) => entry.name),
    ),
  ];
  if (unresolved.length > 0) {
    return {
      status: 'unknown',
      reason: `Active selection has unresolved or unbuilt server packages: ${unresolved.join(', ')}.`,
      unresolved,
    };
  }
  const providers = [
    ...new Set(
      inventory.providers
        .filter(
          (entry) =>
            entry.scopes.includes('session') &&
            entry.provides.includes(contractName) &&
            entry.owners.some((owner) => isOwnerSelected(owner, selection)),
        )
        .map((entry) => entry.packageName),
    ),
  ];
  return { status: 'known', providers };
}

/**
 * Resolves the server packages the given compositions select, in host installation order,
 * alongside the full pre-filter expected-provider inventory (including unresolved and unbuilt packages).
 */
export async function serverPackageBundle(
  compositions: readonly ExtensionComposition[],
  onSkip?: (message: string) => void,
  files: FileSystem = cliHost.files(),
): Promise<ServerPackageBundle> {
  const packages = new Map<string, { declaration: DeclaredServerPackage; owners: PoServerBundleOwner[] }>();
  const unresolvedMap = new Map<string, PoServerBundleOwner[]>();
  const addUnresolved = (name: string, owner: PoServerBundleOwner) => {
    const owners = unresolvedMap.get(name) ?? [];
    if (!owners.some((existing) => existing.preset === owner.preset && existing.layer === owner.layer)) {
      owners.push(owner);
    }
    unresolvedMap.set(name, owners);
  };
  for (const composition of compositions) {
    const preset = composition.preset?.name;
    if (!preset) throw new Error('A server bundle composition needs its preset');
    for (const selection of composition.selections) {
      if (selection.outcome === 'missing-optional' && !selection.optional) {
        addUnresolved(selection.selector, { preset, layer: selection.layer });
      }
    }
    const roots = new Set(await Promise.all(composition.packageEntries.map((entry) => packageRootOf(entry, files))));
    const selections = await Promise.all(
      composition.selections.map(async (selection) => ({
        selection,
        root:
          selection.outcome === 'resolved' && selection.path ? await packageRootOf(selection.path, files) : undefined,
      })),
    );
    for (const root of roots) {
      const manifest = JSON.parse(
        await waitForBuild(async () =>
          getOrThrow(await files.readTextFile(cliHost.path.join(root, 'package.json'), BACKGROUND_CONTEXT)),
        ),
      ) as Record<string, unknown>;
      for (const declaration of declaredServerPackagesOf(root, manifest)) {
        const previous = packages.get(declaration.packageName);
        if (previous && previous.declaration.packageDir !== root) {
          throw new Error(`Ambiguous server bundle package: ${declaration.packageName}`);
        }
        const candidate = previous ?? { declaration, owners: [] };
        const layers = selections.filter((entry) => entry.root === root).map(({ selection }) => selection.layer);
        // Fixed host packages have no layer selection; default is always explicitly admitted.
        for (const layer of new Set(layers.length > 0 ? layers : ['default'])) {
          if (!candidate.owners.some((owner) => owner.preset === preset && owner.layer === layer)) {
            candidate.owners.push({ preset, layer });
          }
        }
        packages.set(declaration.packageName, candidate);
      }
    }
  }
  const providers: ServerProviderInventory['providers'][number][] = [];
  const candidates: ServerPackageCandidate[] = [];
  for (const declaration of orderServerPackages([...packages.values()].map(({ declaration }) => declaration))) {
    const owners = packages.get(declaration.packageName)!.owners;
    if (declaration.provides && declaration.provides.length > 0) {
      providers.push({
        packageName: declaration.packageName,
        scopes: declaration.scopes,
        provides: declaration.provides,
        owners,
      });
    }
    let module: string;
    try {
      const entry = cliHost.path.resolve(declaration.packageDir, declaration.dist);
      module = await waitForBuild(async () => getOrThrow(await files.canonicalPath(entry, BACKGROUND_CONTEXT)));
    } catch (error) {
      if (!(error instanceof FileError && error.code === 'not_found')) throw error;
      // An unbuilt developer package must not take every other package down with it.
      if (onSkip === undefined || (declaration.required === true && isFixedHostPackage(declaration.packageName))) {
        throw error;
      }
      for (const owner of owners) addUnresolved(declaration.packageName, owner);
      onSkip(`Server package '${declaration.packageName}' was skipped: ${(error as Error).message}`);
      continue;
    }
    const relative = cliHost.path.relative(declaration.packageDir, module);
    if (relative === '..' || relative.startsWith(`..${cliHost.path.sep}`) || cliHost.path.isAbsolute(relative)) {
      throw new Error(`Server entry escapes package: ${declaration.packageName}`);
    }
    candidates.push({ declaration, module, owners });
  }
  const unresolved = [...unresolvedMap.entries()].map(([name, owners]) => ({ name, owners }));
  return { candidates, inventory: { providers, unresolved } };
}

/**
 * The server packages the given compositions select, in host installation order.
 */
export async function serverPackageCandidates(
  compositions: readonly ExtensionComposition[],
  onSkip?: (message: string) => void,
  files: FileSystem = cliHost.files(),
): Promise<ServerPackageCandidate[]> {
  return (await serverPackageBundle(compositions, onSkip, files)).candidates;
}
