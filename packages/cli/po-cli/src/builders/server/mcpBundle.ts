import { BACKGROUND_CONTEXT, type FileSystem, getOrThrow } from '@agimon-ai/po-core/platform';
import type { PoServerBundleOwner } from '@agimon-ai/po-core/serverPlugin';

import { cliHost } from '../../bin/hostBootstrap';
import type { ExtensionComposition } from '../cli/extensionAssembler';
import { packageRootOf, waitForBuild } from './packageUrl';

export interface DeclaredMcpPlugin {
  readonly packageName: string;
  readonly packageDir: string;
  readonly entry: string;
  readonly dist: string;
  readonly ui?: { readonly dist: string; readonly widgets: readonly string[] };
}

function packagePath(packageDir: string, field: string, value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('./') || value.includes('..'))
    throw new Error(`poMcp ${field} in ${packageDir} must be a package-relative ./path with no '..'.`);
  return value;
}

function declaredMcpPlugin(packageDir: string, manifest: Record<string, unknown>): DeclaredMcpPlugin | undefined {
  const value = manifest.poMcp;
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error(`poMcp manifest in ${packageDir} must be an object.`);
  const declaration = value as Record<string, unknown>;
  if (!Array.isArray(declaration.scopes) || declaration.scopes.length !== 1 || declaration.scopes[0] !== 'session')
    throw new Error(`poMcp scopes in ${packageDir} must be exactly ['session'].`);
  const packageName = manifest.name;
  if (typeof packageName !== 'string' || packageName === '') throw new Error(`Package in ${packageDir} has no name.`);
  let ui: DeclaredMcpPlugin['ui'];
  if (declaration.ui !== undefined) {
    const value = declaration.ui as { dist?: unknown; widgets?: unknown } | null;
    if (
      typeof value !== 'object' ||
      value === null ||
      !Array.isArray(value.widgets) ||
      value.widgets.some((key: unknown) => typeof key !== 'string' || !key.startsWith(`${packageName}/`)) ||
      new Set(value.widgets).size !== value.widgets.length
    )
      throw new Error(`Invalid MCP widget manifest in ${packageDir}`);
    ui = { dist: packagePath(packageDir, 'ui.dist', value.dist), widgets: value.widgets as string[] };
  }
  return {
    packageName,
    packageDir,
    ...(ui === undefined ? {} : { ui }),
    entry: packagePath(packageDir, 'entry', declaration.entry),
    dist: packagePath(packageDir, 'dist', declaration.dist),
  };
}

/** One MCP plugin a composition set selects, with the built entry a host imports. */
export interface McpPluginCandidate {
  readonly declaration: DeclaredMcpPlugin;
  /** Absolute, symlink-resolved path of the package's built `dist` entry. */
  readonly module: string;
  /** Every preset and layer that admitted the package. */
  readonly owners: readonly PoServerBundleOwner[];
}

/**
 * The MCP plugins the given compositions select, in first-selection order.
 *
 * A package that two different directories claim is ambiguous, and a built
 * entry that resolves outside its package is refused.
 */
export async function mcpPluginCandidates(
  compositions: readonly ExtensionComposition[],
  files: FileSystem = cliHost.files(),
): Promise<McpPluginCandidate[]> {
  const packages = new Map<string, { declaration: DeclaredMcpPlugin; owners: PoServerBundleOwner[] }>();
  for (const composition of compositions) {
    const preset = composition.preset?.name;
    if (!preset) throw new Error('An MCP bundle composition needs its preset');
    const selections = await Promise.all(
      composition.selections.map(async (selection) => ({
        selection,
        root:
          selection.outcome === 'resolved' && selection.path ? await packageRootOf(selection.path, files) : undefined,
      })),
    );
    for (const root of new Set(
      await Promise.all(composition.packageEntries.map((entry) => packageRootOf(entry, files))),
    )) {
      const manifest = JSON.parse(
        await waitForBuild(async () =>
          getOrThrow(await files.readTextFile(cliHost.path.join(root, 'package.json'), BACKGROUND_CONTEXT)),
        ),
      ) as Record<string, unknown>;
      const declaration = declaredMcpPlugin(root, manifest);
      if (declaration === undefined) continue;
      const previous = packages.get(declaration.packageName);
      if (previous && previous.declaration.packageDir !== root)
        throw new Error(`Ambiguous MCP bundle package: ${declaration.packageName}`);
      const candidate = previous ?? { declaration, owners: [] };
      const layers = selections.filter((entry) => entry.root === root).map(({ selection }) => selection.layer);
      for (const layer of new Set(layers.length > 0 ? layers : ['default'])) {
        if (!candidate.owners.some((owner) => owner.preset === preset && owner.layer === layer))
          candidate.owners.push({ preset, layer });
      }
      packages.set(declaration.packageName, candidate);
    }
  }
  return Promise.all(
    [...packages.values()].map(async ({ declaration, owners }) => {
      const module = await waitForBuild(async () =>
        getOrThrow(
          await files.canonicalPath(cliHost.path.resolve(declaration.packageDir, declaration.dist), BACKGROUND_CONTEXT),
        ),
      );
      const relative = cliHost.path.relative(declaration.packageDir, module);
      if (relative === '..' || relative.startsWith(`..${cliHost.path.sep}`) || cliHost.path.isAbsolute(relative))
        throw new Error(`MCP entry escapes package: ${declaration.packageName}`);
      return { declaration, module, owners };
    }),
  );
}
