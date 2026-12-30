import { BACKGROUND_CONTEXT, writeFileAtomic, type PoNpm } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import { cliHost, pathToFileURL } from '../../bin/hostBootstrap';
import { ensureRuntimeImportPackage } from '../../composition/layerPackageInstaller';
import { withSyncLock } from '../../composition/syncService';

interface NodeNpmOptions {
  readonly poHome: string;
  readonly homeDirectory: string;
  readonly temporaryDirectory: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
}

const PACKAGE_SPEC =
  /^(?<name>(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@(?<version>[a-zA-Z0-9.*~^<>=|+ -]+))?(?<subpath>\/.*)?$/u;

/** Registry packages only. The version is kept out of the Node import specifier. */
export function parseNpmSpecifier(specifier: string) {
  const match = specifier.startsWith('npm:') ? PACKAGE_SPEC.exec(specifier.slice(4)) : null;
  const name = match?.groups?.name;
  const version = match?.groups?.version ?? '*';
  const subpath = match?.groups?.subpath ?? '';
  if (
    !name ||
    !version.trim() ||
    subpath
      .split('/')
      .slice(1)
      .some((segment) => !segment || segment === '.' || segment === '..' || !/^[a-zA-Z0-9_.-]+$/u.test(segment))
  ) {
    throw new Error(`Invalid npm import ${JSON.stringify(specifier)}. Use npm:package@version/subpath.`);
  }
  return {
    name,
    version,
    module: `${name}${subpath}`,
    selector: `${name}@${version}`,
  };
}

/** Trusted Node packages in the hub's one upm runtime, shared across all sessions. */
export function createNodeNpm(options: NodeNpmOptions): PoNpm {
  const directory = cliHost.path.join(options.poHome, 'runtime');
  const bridges = new Map<string, string>();
  return {
    async import(specifier, { signal }) {
      signal?.throwIfAborted();
      if (specifier.startsWith('node:')) {
        // Only real Node built-ins load here; nothing is installed.
        if (!cliHost.moduleLoader.isBuiltin(specifier))
          throw new Error(`Unknown Node built-in ${JSON.stringify(specifier)}.`);
        const loaded = (await import(specifier)) as Record<string, unknown>;
        signal?.throwIfAborted();
        return loaded;
      }
      const parsed = parseNpmSpecifier(specifier);
      const builtin = cliHost.moduleLoader.isBuiltin(parsed.name);
      const alias = `__po_codemode_${sha256(parsed.name)}`;
      const module = builtin ? `${alias}${parsed.module.slice(parsed.name.length)}` : parsed.module;
      await withSyncLock(options.poHome, signal, async () => {
        await ensureRuntimeImportPackage(parsed.name, parsed.version, {
          homeDirectory: options.homeDirectory,
          environment: { ...options.environment, PO_HOME: options.poHome },
        });
        if (builtin) {
          // A bare builtin ignores node_modules. Each package needs its own stable alias.
          await cliHost.compositionFiles
            .symlink(
              cliHost.path.join(directory, 'node_modules', parsed.name),
              cliHost.path.join(directory, 'node_modules', alias),
              'junction',
            )
            .catch((error: Error & { code?: string }) => {
              if (error.code !== 'EEXIST') throw error;
            });
        }
      });
      signal?.throwIfAborted();
      const bridgeDirectory = cliHost.path.join(directory, '.codemode');
      await cliHost.hostControlFiles.mkdir(bridgeDirectory, { recursive: true });
      const bridge = cliHost.path.join(bridgeDirectory, `${sha256(parsed.module)}.mjs`);
      let url = bridges.get(bridge);
      if (!url) {
        await writeFileAtomic(
          cliHost.files(bridgeDirectory),
          bridge,
          `import * as value from ${JSON.stringify(module)};\nexport { value };\n`,
          BACKGROUND_CONTEXT,
          cliHost.path,
        );
        url = pathToFileURL(bridge).href;
        bridges.set(bridge, url);
      }
      signal?.throwIfAborted();
      // ponytail: package code has Node authority and cannot be preempted; a worker/process is the upgrade path.
      const loaded = await import(url);
      signal?.throwIfAborted();
      return loaded.value as Record<string, unknown>;
    },
  };
}
