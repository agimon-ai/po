import { createStandardFileSystem } from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';

import { cliHost, fileURLToPath, path } from '../../bin/hostBootstrap';

const getFs = () =>
  createStandardFileSystem(cliHost.files(), BACKGROUND_CONTEXT, {
    resolvePath: (base, target) => path.resolve(base, target),
  });

// Sources Pi installs into the agent directory. Local paths load in place; builtin: needs no install.
const INSTALLED_SOURCE = /^(npm|git|github|https?|ssh):/u;

export interface ProviderPackagesResult {
  /** Sources that were missing and are now installed. */
  installed: string[];
  /** `<source>: <peer>` for each peer linked to Po's own copy. */
  linked: string[];
  failed: { source: string; reason: string }[];
}

async function exists(file: string): Promise<boolean> {
  return getFs()
    .access(file)
    .then(
      () => true,
      () => false,
    );
}

/** Whether Node can find `name` from `directory` through a node_modules folder it or an ancestor holds. */
async function resolvableFrom(directory: string, name: string): Promise<boolean> {
  for (let current = directory; ;) {
    if (await exists(path.join(current, 'node_modules', name, 'package.json'))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/** The folder of the copy of `name` this Po install loads, or undefined when Po has none. */
async function hostPackageRoot(name: string): Promise<string | undefined> {
  let entry: string;
  try {
    entry = fileURLToPath(import.meta.resolve(name));
  } catch {
    // Po does not ship this package; the provider has to bring its own.
    return undefined;
  }
  for (let current = path.dirname(entry); ;) {
    try {
      const manifest = JSON.parse((await getFs().readFile(path.join(current, 'package.json'), 'utf8')) as string) as {
        name?: unknown;
      };
      if (manifest.name === name) return current;
    } catch (error) {
      if (!(error instanceof Error)) throw new Error('Failed to read the host package manifest.', { cause: error });
      if (!('code' in error) || error.code !== 'ENOENT') throw error;
      // No manifest here; keep walking up.
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** Peer dependencies an installed provider cannot resolve that Po itself ships and can link. */
async function linkableHostPeers(installedPath: string): Promise<{ name: string; host: string }[]> {
  let peers: Record<string, string>;
  try {
    const manifest = JSON.parse(
      (await getFs().readFile(path.join(installedPath, 'package.json'), 'utf8')) as string,
    ) as {
      peerDependencies?: Record<string, string>;
    };
    peers = manifest.peerDependencies ?? {};
  } catch {
    // An entry file or a package without a manifest declares no peers.
    return [];
  }
  const missing: { name: string; host: string }[] = [];
  for (const name of Object.keys(peers)) {
    if (await resolvableFrom(installedPath, name)) continue;
    const host = await hostPackageRoot(name);
    if (host === undefined) continue;
    missing.push({ name, host });
  }
  return missing;
}

/**
 * Links each peer dependency an installed provider cannot resolve to the copy Po itself loads.
 *
 * Pi installs packages with peers omitted, because its loader maps `@earendil-works/*` to its own
 * copies. Po imports some providers (the Claude bridge) directly, so their peers must resolve from
 * the package folder, and to the same instance Po runs.
 */
async function linkHostPeers(installedPath: string): Promise<string[]> {
  const linked: string[] = [];
  for (const { name, host } of await linkableHostPeers(installedPath)) {
    const link = path.join(installedPath, 'node_modules', name);
    await getFs().mkdir(path.dirname(link), { recursive: true });
    // A dangling link from an earlier Po install is replaced.
    await getFs().rm(link, { recursive: true, force: true });
    await cliHost.compositionFiles.symlink(host, link, 'dir');
    linked.push(name);
  }
  return linked;
}

/**
 * Whether `ensureProviderPackages` would install a missing npm/git provider source or link a peer
 * dependency. Read-only: performs no installs, directory creation, or symlink writes.
 */
export async function providerPackagesNeedSync(options: {
  readonly agentDir: string;
  readonly cwd: string;
  readonly sources: readonly string[];
}): Promise<boolean> {
  if (options.sources.length === 0) return false;
  const { DefaultPackageManager, SettingsManager } = await cliHost.drivers.loadPackageManager();
  const manager = new DefaultPackageManager({
    cwd: options.cwd,
    agentDir: options.agentDir,
    settingsManager: SettingsManager.inMemory(),
  });
  for (const source of options.sources) {
    if (!INSTALLED_SOURCE.test(source)) continue;
    const installedPath = manager.getInstalledPath(source, 'user');
    if (installedPath === undefined) return true;
    if ((await linkableHostPeers(installedPath)).length > 0) return true;
  }
  return false;
}

/**
 * Installs the `providers.packages` sources that are missing from Po's agent directory and makes
 * the peers of installed npm and git sources resolvable. Installed sources are not updated, and
 * local paths are left as they are. One failing source does not stop the others.
 */
export async function ensureProviderPackages(options: {
  readonly agentDir: string;
  readonly cwd: string;
  readonly sources: readonly string[];
  readonly onProgress?: (message: string) => void;
}): Promise<ProviderPackagesResult> {
  const result: ProviderPackagesResult = { installed: [], linked: [], failed: [] };
  if (options.sources.length === 0) return result;
  const { DefaultPackageManager, SettingsManager } = await cliHost.drivers.loadPackageManager();
  const manager = new DefaultPackageManager({
    cwd: options.cwd,
    agentDir: options.agentDir,
    settingsManager: SettingsManager.inMemory(),
  });
  for (const source of options.sources) {
    if (!INSTALLED_SOURCE.test(source)) continue;
    try {
      let installedPath = manager.getInstalledPath(source, 'user');
      if (installedPath === undefined) {
        options.onProgress?.(`installing ${source}`);
        await manager.install(source);
        result.installed.push(source);
        installedPath = manager.getInstalledPath(source, 'user');
      }
      if (installedPath === undefined) continue;
      for (const peer of await linkHostPeers(installedPath)) result.linked.push(`${source}: ${peer}`);
    } catch (error) {
      result.failed.push({ source, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}
