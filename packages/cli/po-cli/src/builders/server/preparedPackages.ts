import {
  BACKGROUND_CONTEXT,
  type FileSystem,
  getOrThrow,
  pathExists,
  writeFileAtomic,
} from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { Hex } from 'effect/encoding';

import { cliHost, path, pathToFileURL } from '../../bin/hostBootstrap';
import type { SyncPointer } from '../../composition/syncService';
import { BUILD_DIRECTORY, POINTER_FILE } from '../../composition/syncService/layout';
import type { ExtensionComposition } from '../cli/extensionAssembler';
import { serverPackageBundle, type ServerPackageBundle } from './index';
import { createPackageUrls, packageFence } from './packageUrl';
import {
  parseServerGraph,
  preflightServerGraph,
  SERVER_GRAPH_FILE,
  type ServerGraphPreflightResult,
} from './serverGraph';

const FILE = 'server-packages.json';
const FORMAT = 1;
const digest = (bytes: Uint8Array) => {
  const hash = cliHost.hostCrypto.sha256Sync?.(bytes);
  if (!hash) throw new Error('SHA-256 is unavailable');
  return Hex.encode(hash);
};

function runtimeKey(install: string) {
  const { platform, arch, versions } = cliHost.hostProcess;
  return JSON.stringify([FORMAT, install, platform, arch, versions?.node]);
}

function selectionKey(selected: readonly ExtensionComposition[]) {
  return sha256(selected.map((item) => item.fingerprint).join('\n'));
}

type Receipt = {
  url: string;
  graph: Extract<ServerGraphPreflightResult, { ok: true }>;
  revision: string | null;
};

// The bundle depends on preset ownership and resolved entries, not the user's config directory.
function desktopSelection(selected: readonly ExtensionComposition[], install: string) {
  const relative = (file: string) => path.relative(install, file);
  return sha256(
    JSON.stringify(
      selected.map((item) => [
        item.preset?.name,
        item.packageEntries.map(relative),
        item.selections.map((s) => [s.layer, s.selector, s.optional, s.outcome, s.path && relative(s.path)]),
      ]),
    ),
  );
}

interface PreparedPackages {
  desktopSelection?: string;
  runtime: string;
  generation: number;
  signature: string;
  selection: string;
  directories: string[];
  stamps: Record<string, string>;
  inputs: Record<string, string | null>;
  bundle: ServerPackageBundle;
  receipts: Receipt[];
}

const within = (install: string, file: string) => file === install || file.startsWith(install + path.sep);

/** Only the installed host selection, never a workspace's own packages. No plugin imports or approvals. */
export async function prepareServerPackages(
  files: FileSystem,
  home: string,
  install: string,
  pointer: SyncPointer,
  selected: readonly ExtensionComposition[],
  directories: string[],
) {
  const selection = selectionKey(selected);
  if (
    !directories.length ||
    pointer.fingerprints?.[home] !== selection ||
    directories.some((dir) => !within(install, dir))
  )
    throw new Error('Server preparation needs a current host selection inside the installed payload');
  const stamps = await packageFence(directories, files);
  const bundle = await serverPackageBundle(selected, undefined, files);
  if (bundle.inventory.unresolved.length) throw new Error('Incomplete server package inventory');
  const inputs = new Map<string, string | null>();
  const record = async (file: string) => {
    if (!within(install, file)) throw new Error('Server input outside the installed payload');
    const canonical = await files.canonicalPath(file, BACKGROUND_CONTEXT);
    if (!canonical.ok && canonical.error.code === 'not_found') return inputs.set(file, null);
    if (getOrThrow(canonical) !== file) throw new Error('Non-canonical server input');
    return inputs.set(file, digest(getOrThrow(await files.readBinaryFile(file, BACKGROUND_CONTEXT))));
  };
  for (const dir of directories) await record(path.join(dir, 'package.json'));
  const urls = bundle.candidates.map(({ module }) => pathToFileURL(module).href);
  const graphs = await Promise.all(
    bundle.candidates.map(async ({ declaration, module }, i) => {
      if (!directories.includes(declaration.packageDir)) throw new Error('Unexpected server package root');
      await record(module);
      const graph = await preflightServerGraph(urls[i]!, declaration.packageDir, {
        files,
        expectedPackageName: declaration.packageName,
        installedRoot: install,
      });
      if (!graph.ok) throw new Error(declaration.packageName + ': ' + graph.graphError);
      await record(path.join(declaration.packageDir, SERVER_GRAPH_FILE));
      for (const [relative, meta] of Object.entries(graph.serverGraph?.modules ?? {}))
        inputs.set(path.join(declaration.packageDir, relative), meta.sha256);
      return graph;
    }),
  );
  const revisions = await createPackageUrls({ files, immutableRoot: install }).contentRevisionsFor!(urls);
  const after = await packageFence(directories, files);
  for (const [dir, stamp] of stamps)
    if (after.get(dir) !== stamp) throw new Error('Package changed during server preparation');
  const manifest: PreparedPackages = {
    runtime: runtimeKey(install),
    desktopSelection: desktopSelection(selected, install),
    generation: pointer.generation,
    signature: pointer.signature,
    selection,
    directories,
    stamps: Object.fromEntries(stamps),
    inputs: Object.fromEntries([...inputs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    bundle,
    receipts: urls.map((url, i) => ({ url, graph: graphs[i]!, revision: revisions.get(url) ?? null })),
  };
  const bytes = new TextEncoder().encode(JSON.stringify(manifest));
  await writeFileAtomic(files, path.join(home, BUILD_DIRECTORY, FILE), bytes, BACKGROUND_CONTEXT, path);
  return digest(bytes);
}

/** The pin comes from the sealed launcher, never the writable home or sync pointer. */
export function preparedServerReader(files: FileSystem, home: string, install: string, pin: string) {
  const desktop = pin === 'desktop';
  const source = desktop ? path.join(install, 'prebuilt', '.po') : home;
  const load = async () => {
    const bytes = getOrThrow(await files.readBinaryFile(path.join(source, BUILD_DIRECTORY, FILE), BACKGROUND_CONTEXT));
    const expected = desktop
      ? getOrThrow(await files.readTextFile(path.join(install, 'prebuilt', 'server.sha256'), BACKGROUND_CONTEXT))
      : pin;
    if (digest(bytes) !== expected) return;
    let manifest = JSON.parse(new TextDecoder().decode(bytes)) as PreparedPackages;
    if (desktop) {
      const [format, original, platform, arch, node] = JSON.parse(manifest.runtime) as [
        number,
        string,
        string,
        string,
        string,
      ];
      const host = cliHost.hostProcess;
      if (
        format !== FORMAT ||
        platform !== host.platform ||
        arch !== host.arch ||
        node.split('.')[0] !== host.versions?.node?.split('.')[0]
      )
        return;
      const rebase = (value: string) =>
        value.startsWith(original + path.sep) ? install + value.slice(original.length) : value;
      manifest = JSON.parse(JSON.stringify(manifest), (_, value) =>
        typeof value === 'string' ? rebase(value) : value,
      ) as PreparedPackages;
      manifest.inputs = Object.fromEntries(Object.entries(manifest.inputs).map(([file, hash]) => [rebase(file), hash]));
      manifest.stamps = Object.fromEntries(
        Object.entries(manifest.stamps).map(([file, stamp]) => [rebase(file), stamp]),
      );
      for (const receipt of manifest.receipts)
        receipt.url = receipt.url.replace(pathToFileURL(original).href, () => pathToFileURL(install).href);
    } else if (manifest.runtime !== runtimeKey(install)) return;
    for (const [file, expected] of Object.entries(manifest.inputs)) {
      if (!within(install, file)) return;
      if (expected === null) {
        if (await pathExists(files, file, BACKGROUND_CONTEXT)) return;
      } else if (
        getOrThrow(await files.canonicalPath(file, BACKGROUND_CONTEXT)) !== file ||
        digest(getOrThrow(await files.readBinaryFile(file, BACKGROUND_CONTEXT))) !== expected
      )
        return;
    }
    const graphs = new Map<string, ServerGraphPreflightResult>();
    const revisions = new Map<string, string | null>();
    for (const [index, { declaration, module }] of manifest.bundle.candidates.entries()) {
      const { url, graph, revision } = manifest.receipts[index]!;
      if (
        !within(install, declaration.packageDir) ||
        !module.startsWith(declaration.packageDir + path.sep) ||
        url !== pathToFileURL(module).href ||
        !graph.ok ||
        !manifest.inputs[module]
      )
        return;
      const serverGraph =
        graph.serverGraph &&
        parseServerGraph(graph.serverGraph, {
          packageName: declaration.packageName,
          entry: path.relative(declaration.packageDir, module).split(path.sep).join('/'),
        });
      graphs.set(url, { ...graph, serverGraph });
      revisions.set(url, revision);
    }
    return { manifest, graphs, revisions };
  };
  let loaded: ReturnType<typeof load> | undefined;
  return async (
    root: string,
    selected: readonly ExtensionComposition[],
    directories: string[],
    stamps: Map<string, string>,
  ) => {
    try {
      if (desktop && root !== home) return;
      const result = await (loaded ??= load());
      if (!result) return;
      const { manifest, graphs, revisions } = result;
      if (desktop) {
        if (manifest.desktopSelection !== desktopSelection(selected, install)) return;
      } else {
        const pointer = JSON.parse(
          getOrThrow(await files.readTextFile(path.join(home, BUILD_DIRECTORY, POINTER_FILE), BACKGROUND_CONTEXT)),
        ) as SyncPointer;
        const selection = selectionKey(selected);
        if (
          pointer.fingerprints?.[root] !== selection ||
          pointer.fingerprints[home] !== selection ||
          manifest.generation !== pointer.generation ||
          manifest.signature !== pointer.signature ||
          manifest.selection !== selection
        )
          return;
      }
      if (
        JSON.stringify(manifest.directories) !== JSON.stringify(directories) ||
        [...stamps].some(([dir, stamp]) => manifest.stamps[dir] !== stamp)
      )
        return;
      const desktopBuild = desktop
        ? { home: source, original: JSON.parse(manifest.runtime)[1] as string, install }
        : undefined;
      return { bundle: structuredClone(manifest.bundle), graphs, revisions, desktopBuild };
    } catch {
      // Missing, damaged or incompatible artifacts never block normal discovery.
      return;
    }
  };
}
