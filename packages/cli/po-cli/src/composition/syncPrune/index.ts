import { createStandardFileSystem, type StandardDirent } from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { poHomeDirectory, poRuntimeDirectory } from '@agimon-ai/po-core/runtimePiSettings';

import { cliHost } from '../../bin/hostBootstrap';
import { pruneStagedCatalogArchives } from '../layerPackageInstaller';
import { type HostScan, otherPoHosts, systemHostScan } from '../poHostRegistry';

const { pruneRuntimePackages } = cliHost.drivers.packages;
const getFs = () =>
  createStandardFileSystem(cliHost.files(), BACKGROUND_CONTEXT, {
    resolvePath: (base, target) => cliHost.path.resolve(base, target),
  });

/**
 * What an explicit `po sync` drops once its installs and builds are done:
 * - the runtime project's stale entries and store content nothing references (upm's prune,
 *   which keeps anything written in the last hour);
 * - global web, native and MCP app builds other than the current key and the one before it.
 *
 * Sync calls this under its lock. Builds are pruned even while a Po server runs: the server
 * serves copies it publishes into `~/.po/server`, not these folders. The runtime is pruned only
 * when no other Po host runs, judged by the host registry scan: a running server
 * may be installing into it, and upm's prune cannot be told to keep the previous manifest's
 * packages, so the runtime store grows while a server stays up. The staged catalogue archives
 * under `runtime/catalog` share that gate: a running server imports from them.
 */

const BUILD_DIRECTORY = 'build';
const BUILD_KINDS = { web: 'web', native: 'native', mcpApp: 'mcp-app' } as const;
const RUNTIME_MANIFEST = 'package.json';
/** Builds an in-flight build writes start with a dot; they are never touched. */
const TEMPORARY_PREFIX = '.';

export interface SyncPruneInput {
  homeDirectory: string;
  environment: Record<string, string | undefined>;
  /** The root the global builds live under: `<root>/build/web/<key>`, `<root>/build/mcp-app/<key>`. */
  buildsRoot: string;
  /** The current global web build key; without one the web builds are left alone. */
  webKey?: string;
  /** The current global native build key; without one the native builds are left alone. */
  nativeKey?: string;
  /** The current MCP app build keys, one per distinct widget set; without any the MCP app builds are left alone. */
  mcpAppKeys?: readonly string[];
  /** Test seams. */
  scan?: HostScan;
  selfPid?: number;
  pruneRuntime?: typeof pruneRuntimePackages;
}

export interface SyncPruneResult {
  status: 'pruned';
  /** Build directories removed, as `<kind>/<key>`. */
  builds: string[];
  /** Store bytes upm released, or why the runtime was not pruned. */
  runtime: { bytes: number } | { skipped: string };
}

/**
 * Removes every build of one kind except the current keys and the most recently written
 * other key, the one a client that has not refreshed yet may still load.
 */
async function pruneBuilds(buildsRoot: string, kind: string, currentKeys: readonly string[]): Promise<string[]> {
  if (currentKeys.length === 0) return [];
  const directory = cliHost.path.join(buildsRoot, BUILD_DIRECTORY, kind);
  const entries = (await getFs()
    .readdir(directory, { withFileTypes: true })
    .catch((error: Error & { code?: string }) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    })) as StandardDirent[];
  const others = (
    await Promise.all(
      entries
        .filter(
          (entry) =>
            entry.isDirectory() && !entry.name.startsWith(TEMPORARY_PREFIX) && !currentKeys.includes(entry.name),
        )
        .map(async (entry) => ({
          name: entry.name,
          modified: (await getFs().stat(cliHost.path.join(directory, entry.name))).mtimeMs,
        })),
    )
  ).sort((left, right) => right.modified - left.modified);
  return Promise.all(
    others.slice(1).map(async (entry) => {
      await getFs().rm(cliHost.path.join(directory, entry.name), { recursive: true, force: true });
      return `${kind}/${entry.name}`;
    }),
  );
}

export async function pruneAfterSync(input: SyncPruneInput): Promise<SyncPruneResult> {
  const poHome = poHomeDirectory(input.homeDirectory, input.environment, cliHost.path);
  const builds = [
    ...(await pruneBuilds(input.buildsRoot, BUILD_KINDS.web, input.webKey === undefined ? [] : [input.webKey])),
    ...(await pruneBuilds(
      input.buildsRoot,
      BUILD_KINDS.native,
      input.nativeKey === undefined ? [] : [input.nativeKey],
    )),
    ...(await pruneBuilds(input.buildsRoot, BUILD_KINDS.mcpApp, input.mcpAppKeys ?? [])),
  ];
  // ponytail: upm's prune has no keep-list, so the previous manifest cannot be protected while a
  // server runs; the runtime and its staged catalogue folders stay gated on no other host. A keep
  // option in upm is the upgrade.
  const hosts = await otherPoHosts(poHome, input.scan ?? systemHostScan, input.selfPid ?? cliHost.hostProcess.pid);
  if (hosts.status === 'running') return { status: 'pruned', builds, runtime: { skipped: hosts.reason } };
  const runtimeDirectory = poRuntimeDirectory(input.homeDirectory, input.environment, cliHost.path);
  if (
    !(await getFs()
      .access(cliHost.path.join(runtimeDirectory, RUNTIME_MANIFEST))
      .then(
        () => true,
        (error: Error & { code?: string }) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        },
      ))
  ) {
    return { status: 'pruned', builds, runtime: { skipped: 'no runtime packages are installed' } };
  }
  await pruneStagedCatalogArchives(runtimeDirectory);
  const result = await (input.pruneRuntime ?? pruneRuntimePackages)({ dir: runtimeDirectory, poHome });
  return {
    status: 'pruned',
    builds,
    runtime: { bytes: result.content.bytes + (result.entries?.bytes ?? 0) },
  };
}
