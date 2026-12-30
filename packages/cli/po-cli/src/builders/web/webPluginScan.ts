import { createStandardFileSystem } from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';

import { cliHost, path } from '../../bin/hostBootstrap';
import { WebPluginManifestError } from '../../dataTypes/webPluginManifestErrors';
import {
  type DeclaredWebPlugin,
  declaredPluginsOf,
  orderDeclaredPlugins,
  type PluginManifestField,
} from './webPluginManifest';

const getFs = () =>
  createStandardFileSystem(cliHost.files(), BACKGROUND_CONTEXT, {
    resolvePath: (base, target) => cliHost.path.resolve(base, target),
  });

/**
 * Reads poWeb declarations from explicit package roots.
 *
 * No workspace walking and no hardcoded plugin names: the caller says which
 * packages are in play. At po-web's own build time that is just the host
 * package (its built-in plugins); at `po sync` time it is the installed
 * composition's package roots. A plugin package whose manifest is malformed
 * or whose entry file is missing is skipped with a notice, so one broken or
 * half-installed package never costs the rest of the cockpit; only the host's
 * own manifest still throws, because that is a build error of this package.
 *
 * `field` selects poNative for the native composition, which has no host
 * package: pass `undefined` as `hostDir` and only the plugin roots are read.
 */
export async function scanWebPlugins(
  hostDir: string | undefined,
  pluginRoots: readonly string[] = [],
  onNotice: (message: string) => void = () => undefined,
  field: PluginManifestField = 'poWeb',
): Promise<DeclaredWebPlugin[]> {
  const seen = new Set<string>();
  const plugins: DeclaredWebPlugin[] = [];
  const hostResolved = hostDir === undefined ? undefined : path.resolve(hostDir);
  const kind = field === 'poNative' ? 'native' : 'web';
  for (const root of hostDir === undefined ? pluginRoots : [hostDir, ...pluginRoots]) {
    const resolved = path.resolve(root);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    try {
      plugins.push(...(await declaredPluginsIn(resolved, resolved === hostResolved, field)));
    } catch (error) {
      if (resolved === hostResolved) throw error;
      const reason = error instanceof WebPluginManifestError ? error.message : String(error);
      onNotice(`${kind} plugin package ${resolved} skipped: ${reason}`);
    }
  }
  return orderDeclaredPlugins(plugins, onNotice, field);
}

async function declaredPluginsIn(
  resolved: string,
  isHost: boolean,
  field: PluginManifestField,
): Promise<DeclaredWebPlugin[]> {
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(
      await cliHost.hostControlFiles.readFile(path.join(resolved, 'package.json'), 'utf8'),
    ) as Record<string, unknown>;
  } catch (error) {
    throw new WebPluginManifestError({
      packageDir: resolved,
      detail: `package.json is unreadable: ${String(error)}`,
      field,
    });
  }
  const declared = await declaredPluginsOf(resolved, manifest, isHost, field);
  for (const plugin of declared) {
    const entryPath = path.join(resolved, plugin.client.entry);
    await getFs()
      .access(entryPath)
      .catch((error: Error & { code?: string }) => {
        if (error.code === 'ENOENT')
          throw new WebPluginManifestError({
            packageDir: resolved,
            detail: `client.entry '${plugin.client.entry}' does not exist.`,
            field,
          });
        throw error;
      });
  }
  return declared;
}
