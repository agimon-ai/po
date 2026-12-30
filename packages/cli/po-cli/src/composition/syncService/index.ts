import { createStandardFileSystem } from '@agimon-ai/po-agent/env';
import { globalPoConfigDirectory, readPoConfigLenient } from '@agimon-ai/po-config/config';
import { isLocalPackageSpecifier, readPresetsConfig, readPresetsConfigLenient } from '@agimon-ai/po-config/presets';
import type { ConfigDiagnostic } from '@agimon-ai/po-config/types';
import { localWorkspaceRecords, type WorkspaceRegistry } from '@agimon-ai/po-core/history';
import { formatMessage } from '@agimon-ai/po-core/locale';
import { PO_HOME_ENV, piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT, writeFileAtomic } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import { cliHost } from '../../bin/hostBootstrap';
import { installedPayloadRoot, poPackageRoot } from '../../builders/cli/entryResolution';
import { rootCompositions } from '../../builders/cli/sessionComposition';
import { ensureGlobalNativeBuild } from '../../builders/native';
import { ensureMcpAppBuild, mcpAppKey } from '../../builders/server/mcpAppBuild';
import { mcpPluginCandidates } from '../../builders/server/mcpBundle';
import { prepareServerPackages } from '../../builders/server/preparedPackages';
import {
  BUILD_RECORD,
  compositionPackageRoots,
  duplicatePluginCopies,
  ensureGlobalWebBuild,
  readGlobalWebBuildStatus,
  webHostVersion,
} from '../../builders/web';
import {
  catalogInstallSpecifiers,
  catalogPackageRoots,
  ensureLayerPackages,
  type LayerPackageResult,
  packageCatalogHash,
  runtimeLayerPackageSpecifiers,
} from '../layerPackageInstaller';
import { readTrustedWorkspaces, writeTrustedWorkspaces } from '../projectTrust';
import { ensureProviderPackages, providerPackagesNeedSync } from '../providerPackages';
import { pruneAfterSync, type SyncPruneInput } from '../syncPrune';
import { BUILD_DIRECTORY, POINTER_FILE, WEB_LABEL } from './layout';
import { buildLocalPackages, type LocalPackage, localBuildStamp, readLocalBuildStamps } from './localBuilds';

const { path } = cliHost;
const getFs = () =>
  createStandardFileSystem(cliHost.files(), BACKGROUND_CONTEXT, {
    resolvePath: (base: string, target: string) => path.resolve(base, target),
  });
const { splitPackageSpecifier, checkoutPackageRoot } = cliHost.drivers.modules;
const { createWorkspaceRegistryAsync, identifyWorkspaceAsync, readWorkspaceMarkerAsync, writeWorkspaceMarkerAsync } =
  cliHost.drivers.workspace;

export { localBuildStamp } from './localBuilds';

/**
 * The sync service: installs what the configuration names, ensures the global builds,
 * prunes, and reports what happened as one `SyncReport`.
 *
 * The roots are the Po home, every registered workspace whose folder exists, and the
 * repository sync runs from, which it registers. One install covers the catalogue and every
 * root's published packages. When the signature over the catalogue, each root's selection,
 * each local package's build stamp and the host identity (the po package and po-web host
 * versions) matches `current.json` and every artifact it names exists, sync returns `noop`
 * without installing or building. The pointer records that identity, so a server from another
 * Po install can tell the build is not its own.
 *
 * Only one sync runs at a time per Po home, guarded by `<po home>/build/.sync.lock`. A CLI
 * run that finds the lock held reports `busy`. A background run instead leaves
 * `.sync.rerun`, and the holder runs once more, so the background request is never lost.
 */

const LOCK_FILE = '.sync.lock';
const RERUN_FILE = '.sync.rerun';
const LAST_ATTEMPT_FILE = 'last-attempt.json';
const MCP_APP_FILE = 'index.html';
const ROOTS_LABEL = 'roots';
const PACKAGES_LABEL = 'packages';
const PROVIDERS_LABEL = 'providers';
const NATIVE_LABEL = 'native';
const MCP_LABEL = 'mcp app';
const ARTIFACT_BUILDS_SKIPPED = 'skipped (--skip-artifact-builds)';
const NATIVE_DEFERRED = 'deferred until a native client connects';
const PRUNE_LABEL = 'prune';
const LOCAL_LABEL = 'local';
export const LOCAL_NOT_TRUSTED = 'not built: workspace not trusted';
const BYTES_PER_MEGABYTE = 1024 * 1024;
/** A lock file younger than this that cannot be parsed is still being written by its owner. */
const UNREADABLE_LOCK_GRACE_MS = 10_000;
const NO_SUCH_PROCESS = 'ESRCH';
/**
 * Bumped when the pointer gains a field a reader relies on, so an older pointer never matches
 * the fast-exit signature and the next sync rewrites it. 2: per-root `fingerprints`. 3: `host`.
 */
const SIGNATURE_FORMAT = 3;
const PACKAGE_MANIFEST = 'package.json';
const ALREADY_EXISTS = 'EEXIST';
const NO_SUCH_FILE = 'ENOENT';

export const SYNC_EXIT_OK = 0;
export const SYNC_EXIT_FAILED = 1;
/** EX_TEMPFAIL: another sync holds the lock. */
export const SYNC_EXIT_BUSY = 75;

export type SyncOrigin = 'cli' | 'background';
export type SyncStatus = 'ok' | 'noop' | 'partial' | 'failed' | 'busy';
/** A build a pass may leave to a later one, because only some clients need it. */
export type DeferredArtifact = 'native' | 'mcp-app';

export interface SyncResult {
  packages: Pick<LayerPackageResult, 'installed' | 'updated' | 'unchecked'>;
  /** The global web build key, or why there is none. */
  web: { status: 'built' | 'cached'; key: string } | { status: 'skipped'; reason: string };
  /** The global native build key, or why there is none. */
  native?: { status: 'built' | 'cached'; key: string } | { status: 'skipped'; reason: string };
  /** The MCP app build keys, comma separated, when any root's packages declare MCP UI widgets. */
  mcpApp?: string;
}

export interface SyncRootReport {
  root: string;
  status: 'ok' | 'partial' | 'failed';
  unsynced: { selector: string; reason: string; stderr?: string[] }[];
}

export interface SyncReport {
  status: SyncStatus;
  /** Assigned once sync writes a pointer; null until then. */
  generation: number | null;
  /** Assigned once sync computes the fast-exit signature; null until then. */
  catalogueHash: string | null;
  webKey: string | null;
  mcpKeys: string[];
  roots: SyncRootReport[];
  /** External commands sync ran, such as local package builds. */
  commands: string[];
  errors: string[];
  finishedAt: string;
  /** Pin for a launcher built together with the immutable installation. */
  serverPackagesSha256?: string;
}

/** One progress event; the CLI renders these as text or as JSON lines. */
export type SyncEvent =
  | { type: 'start'; label: string; message: string }
  | { type: 'line'; label: string; message: string }
  | { type: 'done'; label: string; summary: string }
  | { type: 'result'; result: SyncResult };

export interface SyncLockHolder {
  pid: number;
  /** Unique per acquisition, so a holder can tell its lock from a later one, even under its pid. */
  token?: string;
  startedAt: string;
  origin: SyncOrigin;
}

export interface SyncOptions {
  homeDirectory: string;
  environment: Record<string, string | undefined>;
  /** The Po home every global build and the lock live under. */
  globalRoot: string;
  /**
   * The repository sync runs from: registered as a workspace and synced as a root.
   * Undefined with `--global`, which registers nothing.
   */
  repoRoot?: string;
  origin: SyncOrigin;
  onEvent?: (event: SyncEvent) => void;
  /** Human CLI progress only. Omit for JSON, persisted reports and background logs. */
  translateProgress?: SyncTranslate;
  /** Carries the display text beside, never inside, the raw report error. */
  onErrorPresentation?: (raw: string, display: string) => void;
  /**
   * Installs packages and builds local ones, but skips the web, native and MCP app builds. The pointer
   * still moves, naming no build. A contained server runs sync this way, because its host serves the UI.
   */
  skipArtifactBuilds?: boolean;
  /** Explicit image build only. Not part of the regular sync signature or automatic recovery. */
  prepareServer?: boolean;
  /**
   * Builds this pass leaves to a later one. The pointer keeps the previous pointer's builds of
   * that kind that still exist, so they keep serving (and survive prune) until a pass builds it.
   */
  deferArtifacts?: readonly DeferredArtifact[];
}

export type SyncCurrentOptions = Pick<
  SyncOptions,
  'homeDirectory' | 'environment' | 'globalRoot' | 'repoRoot' | 'origin' | 'skipArtifactBuilds' | 'deferArtifacts'
>;

export interface SyncCurrentDecision {
  needed: boolean;
  reason: string;
  /** Every sync signature part that differs from the pointer, when the signature changed. */
  changed?: readonly string[];
}

export interface SyncDeps {
  install: typeof ensureLayerPackages;
  buildWeb: typeof ensureGlobalWebBuild;
  buildNative: typeof ensureGlobalNativeBuild;
  bundleMcpApp: typeof ensureMcpAppBuild;
  prune: typeof pruneAfterSync;
  /** Whether a lock holder's process still runs. */
  isAlive: (pid: number) => boolean;
  pid: number;
  now: () => Date;
  /** Filesystem hooks used by lock takeover and release. */
  renameLock: (from: string, to: string) => Promise<void>;
  linkLock: (from: string, to: string) => Promise<void>;
  removeLock: (target: string, options?: { force?: boolean }) => Promise<void>;
}

/** `kill(pid, 0)` probes without signalling; only ESRCH means the process is gone. */
export function processIsAlive(pid: number): boolean {
  if (!cliHost.hostProcess.kill) return cliHost.hostProcess.isProcessAlive?.(pid) ?? false;
  try {
    cliHost.hostProcess.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means it runs under another user, which still holds the lock.
    return (error as { code?: string }).code !== NO_SUCH_PROCESS;
  }
}

const DEFAULT_DEPS: SyncDeps = {
  install: ensureLayerPackages,
  buildWeb: ensureGlobalWebBuild,
  buildNative: ensureGlobalNativeBuild,
  bundleMcpApp: ensureMcpAppBuild,
  prune: pruneAfterSync,
  isAlive: processIsAlive,
  pid: cliHost.hostProcess.pid,
  now: () => new Date(),
  renameLock: (from, to) => getFs().rename(from, to),
  linkLock: (from, to) => cliHost.compositionFiles.link(from, to),
  removeLock: (target, options) => getFs().rm(target, options),
};

export function syncExitCode(status: SyncStatus): number {
  if (status === 'busy') return SYNC_EXIT_BUSY;
  return status === 'ok' || status === 'noop' ? SYNC_EXIT_OK : SYNC_EXIT_FAILED;
}

export function syncLockPath(globalRoot: string): string {
  return path.join(globalRoot, BUILD_DIRECTORY, LOCK_FILE);
}

export function syncRerunPath(globalRoot: string): string {
  return path.join(globalRoot, BUILD_DIRECTORY, RERUN_FILE);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type SyncTranslate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;
const englishMessage: SyncTranslate = (_key, fallback, vars) => formatMessage(fallback, vars);

function errorText(options: SyncOptions): SyncTranslate {
  return (key, fallback, vars) => {
    const raw = englishMessage(key, fallback, vars);
    if (options.onErrorPresentation && options.translateProgress)
      options.onErrorPresentation(raw, options.translateProgress(key, fallback, vars));
    return raw;
  };
}

function packageSummary(result: SyncResult['packages'], t: SyncTranslate = englishMessage): string {
  const parts: string[] = [];
  if (result.updated.length > 0) {
    const count = result.updated.length;
    parts.push(
      count === 1
        ? t('cli.sync.updatedOne', 'updated {count} package', { count })
        : t('cli.sync.updatedMany', 'updated {count} packages', { count }),
    );
  }
  if (result.installed.length > 0) {
    const count = result.installed.length;
    parts.push(
      count === 1
        ? t('cli.sync.installedOne', 'installed {count} missing package', { count })
        : t('cli.sync.installedMany', 'installed {count} missing packages', { count }),
    );
  }
  if (parts.length === 0) parts.push(t('cli.sync.alreadyCurrent', 'already up to date'));
  if (result.unchecked.length > 0) {
    const count = result.unchecked.length;
    parts.push(
      count === 1
        ? t('cli.sync.uncheckedOne', '{count} package left unchecked', { count })
        : t('cli.sync.uncheckedMany', '{count} packages left unchecked', { count }),
    );
  }
  return parts.join(', ');
}

function artifactSummary(artifact: SyncResult['web'], t: SyncTranslate, skipped?: string): string {
  if (artifact.status === 'skipped') return skipped ?? artifact.reason;
  const status = artifact.status === 'built' ? t('cli.sync.built', 'built') : t('cli.sync.cached', 'cached');
  return `${artifact.key} (${status})`;
}

/** Human presentation only. The service report and JSON events retain their stable raw fields. */
export function formatSyncResult(result: SyncResult, t: SyncTranslate = englishMessage): string {
  return [
    t('cli.sync.result.packages', 'packages: {summary}', { summary: packageSummary(result.packages, t) }),
    t('cli.sync.result.web', 'web:      {summary}', {
      summary: artifactSummary(result.web, t),
    }),
    ...(result.native === undefined
      ? []
      : [
          t('cli.sync.result.native', 'native:   {summary}', {
            summary: artifactSummary(result.native, t),
          }),
        ]),
    ...(result.mcpApp === undefined
      ? []
      : [t('cli.sync.result.mcp', 'mcp app:  {summary}', { summary: result.mcpApp })]),
    '',
  ].join('\n');
}

function workspaceRegistry(
  homeDirectory: string,
  environment: Record<string, string | undefined>,
  onNotice: (message: string) => void,
): Promise<WorkspaceRegistry> {
  return createWorkspaceRegistryAsync({
    directory: path.join(piAgentDirectory(environment, homeDirectory, cliHost.path), 'server'),
    onNotice,
  });
}

type RootCompositions = Awaited<ReturnType<typeof rootCompositions>>;

/**
 * Each root's compositions, resolved the way the server resolves them: a selection that does
 * not resolve yet (an unbuilt local package, say) is left out with a diagnostic instead of
 * failing the whole root, so sync and the server derive the same web, MCP and fingerprint
 * inputs. A root that cannot be composed at all maps to why.
 */
function formatRootDiagnostic(entry: ConfigDiagnostic): string {
  if (entry.path === '<root>' || entry.message.includes(entry.path)) {
    return `${entry.filePath}: ${entry.message}`;
  }
  return `${entry.filePath}: ${entry.path} (${entry.message})`;
}

async function composeRoots(
  roots: readonly string[],
  homeDirectory: string,
  environment: Record<string, string | undefined>,
  onDiagnostics?: (root: string, diagnostics: readonly ConfigDiagnostic[]) => void,
  presetsOf?: PresetsReader,
): Promise<Map<string, RootCompositions | Error>> {
  const seen = new Set<string>();
  return new Map(
    await Promise.all(
      roots.map(async (root): Promise<[string, RootCompositions | Error]> => {
        try {
          const compositions = await rootCompositions({
            root,
            homeDirectory,
            environment,
            tolerateUnsynced: true,
            lenient: true,
            ...(presetsOf ? { presets: await presetsOf.lenient(root) } : {}),
            ...(onDiagnostics
              ? {
                  onDiagnostics: (entries) => {
                    const unique: ConfigDiagnostic[] = [];
                    for (const entry of entries) {
                      const key = `${entry.filePath}\0${entry.path}\0${entry.message}`;
                      if (seen.has(key)) continue;
                      seen.add(key);
                      unique.push(entry);
                    }
                    if (unique.length > 0) onDiagnostics(root, unique);
                  },
                }
              : {}),
          });
          return [root, compositions];
        } catch (error) {
          return [root, error instanceof Error ? error : new Error(String(error))];
        }
      }),
    ),
  );
}

/** Each root's composition package roots; a root that cannot be composed is left out with a notice. */
async function packageRootsByRoot(
  composed: ReadonlyMap<string, RootCompositions | Error>,
  onNotice: (message: string) => void,
  t: SyncTranslate,
): Promise<Map<string, string[]>> {
  return new Map(
    await Promise.all(
      [...composed].map(async ([root, compositions]): Promise<[string, string[]]> => {
        if (!(compositions instanceof Error)) return [root, await compositionPackageRoots(compositions)];
        onNotice(
          t('cli.sync.progress.webLeftOut', "'{root}' is left out of the web build: {reason}", {
            root,
            reason: compositions.message,
          }),
        );
        return [root, []];
      }),
    ),
  );
}

/** The selectors a lenient composition left out, each once with the first diagnostic that explains it. */
function skippedSelections(compositions: RootCompositions): SyncRootReport['unsynced'] {
  const skipped = new Map<string, string>();
  for (const composition of compositions)
    for (const selection of composition.selections)
      if (selection.outcome === 'missing-optional' && !selection.optional && !skipped.has(selection.selector))
        skipped.set(selection.selector, selection.diagnostic ?? 'it does not resolve');
  return [...skipped].map(([selector, reason]) => ({ selector, reason }));
}

/**
 * The plugin roots one global web build covers: every installed catalogue package, so each
 * first-party plugin has a slot whether or not a config names it yet, then each root's own
 * composition package roots. Sync builds with these and the server derives the same key.
 */
async function webPluginRootsOf(
  globalRoot: string,
  rootPackageRoots: ReadonlyMap<string, readonly string[]>,
  environment: Record<string, string | undefined>,
): Promise<string[]> {
  return [...(await catalogPackageRoots(globalRoot, environment)), ...[...rootPackageRoots.values()].flat()];
}

/**
 * Every package root the global web build covers: the catalogue packages, the global root,
 * every workspace the server has admitted, and `targetRoot`, which the server admits when it
 * opens it. A root whose configuration cannot be read is left out with a notice, as sync
 * leaves it out of the build when it cannot compose it.
 */
export async function globalWebPluginRoots(
  targetRoot: string,
  homeDirectory: string,
  environment: Record<string, string | undefined>,
  onNotice: (message: string) => void,
  t: SyncTranslate = englishMessage,
  presetsOf?: PresetsReader,
): Promise<string[]> {
  const globalRoot = globalPoConfigDirectory(homeDirectory, environment, cliHost.path);
  const roots = await admittedRoots(targetRoot, homeDirectory, environment, onNotice);
  const composed = await composeRoots(
    roots,
    homeDirectory,
    environment,
    (_root, diagnostics) => {
      for (const diagnostic of diagnostics) {
        onNotice(
          t('cli.sync.progress.configWarning', 'config warning: {detail}', {
            detail: formatRootDiagnostic(diagnostic),
          }),
        );
      }
    },
    presetsOf,
  );
  return webPluginRootsOf(globalRoot, await packageRootsByRoot(composed, onNotice, t), environment);
}

/**
 * The Po home, every registered workspace whose folder exists and `targetRoot`, read without
 * registering or removing anything. The server admits `targetRoot` when it opens it, but never
 * serves a sandboxed one on the host.
 */
async function admittedRoots(
  targetRoot: string,
  homeDirectory: string,
  environment: Record<string, string | undefined>,
  onNotice: (message: string) => void,
): Promise<string[]> {
  const globalRoot = globalPoConfigDirectory(homeDirectory, environment, cliHost.path);
  const records = (await workspaceRegistry(homeDirectory, environment, onNotice)).list();
  const admitted: string[] = [];
  for (const workspace of environment.PO_CHECKOUT_PACKAGES !== undefined ? [] : localWorkspaceRecords(records))
    if (
      await getFs()
        .access(workspace.root)
        .then(
          () => true,
          () => false,
        )
    )
      admitted.push(workspace.root);
  const sandboxedRoots = new Set(records.filter((record) => record.sandbox !== undefined).map((record) => record.root));
  return [...new Set([globalRoot, ...admitted, targetRoot])].filter((root) => !sandboxedRoots.has(root));
}

/**
 * Registers the repository the way the server admits it, relocating its sibling workspaces
 * together after a move, and returns the workspace root it belongs to. A repository whose workspace
 * runs in a sandbox is left alone, and returns undefined: it is not re-added or renamed, and its
 * marker is neither read nor written, because the marker lives behind the repository's `.git`
 * pointer, which the sandbox can control.
 */
async function registerRepository(
  registry: WorkspaceRegistry,
  repoRoot: string,
  onNotice: (message: string) => void,
  t: SyncTranslate,
): Promise<string | undefined> {
  const checkoutRoot = await getFs().realpath(repoRoot);
  if (registry.list().some((workspace) => workspace.root === checkoutRoot && workspace.sandbox !== undefined))
    return undefined;
  const { id, root, moved } = await identifyWorkspaceAsync({
    records: registry.list(),
    checkoutRoot,
    marker: await readWorkspaceMarkerAsync(checkoutRoot),
  });
  const record = registry.list().find((workspace) => workspace.id === id);
  if (record?.sandbox !== undefined) return undefined;
  if (record === undefined) await registry.add({ id, root });
  if (moved && record !== undefined) {
    const repositoryId = record.repositoryId ?? record.id;
    for (const sibling of registry.list()) {
      if (sibling.root !== record.root || (sibling.repositoryId ?? sibling.id) !== repositoryId) continue;
      await registry.add({ ...sibling, root });
      onNotice(t('cli.sync.progress.workspaceMoved', "workspace '{id}' moved to '{root}'", { id: sibling.id, root }));
    }
  }
  try {
    if ((await readWorkspaceMarkerAsync(root)) === undefined) await writeWorkspaceMarkerAsync(root, id);
  } catch (error) {
    onNotice(
      t('cli.sync.progress.workspaceMarkerFailed', "'{root}' id could not be recorded in its git data: {reason}", {
        root,
        reason: errorMessage(error),
      }),
    );
  }
  return root;
}

/** Partitions registered local workspaces into live and gone without mutating the registry. */
async function inspectRegisteredWorkspaces(
  registry: WorkspaceRegistry,
  environment: Record<string, string | undefined>,
): Promise<{ live: string[]; missing: ReturnType<typeof localWorkspaceRecords> }> {
  const live: string[] = [];
  const missing: ReturnType<typeof localWorkspaceRecords> = [];
  for (const workspace of environment.PO_CHECKOUT_PACKAGES !== undefined
    ? []
    : localWorkspaceRecords(registry.list())) {
    if (
      await getFs()
        .access(workspace.root)
        .then(
          () => true,
          () => false,
        )
    ) {
      live.push(workspace.root);
      continue;
    }
    missing.push(workspace);
  }
  return { live, missing };
}

/**
 * The roots this sync covers: the Po home, every registered workspace whose folder exists,
 * and the repository, registered first. Entries whose folder is gone are removed with a warning.
 * Test mode covers only the Po home and the folder it was given, so another folder opened in the
 * test console never blocks or rebuilds the checkout's sync.
 */
async function resolveRoots(
  options: SyncOptions,
  progress: Steps,
): Promise<{ roots: string[]; repository: string | undefined }> {
  const t = options.translateProgress ?? englishMessage;
  const notice = (message: string): void => progress.line(ROOTS_LABEL, message);
  const registry = await workspaceRegistry(options.homeDirectory, options.environment, notice);
  const repository =
    options.repoRoot === undefined || path.resolve(options.repoRoot) === path.resolve(options.globalRoot)
      ? undefined
      : await registerRepository(registry, options.repoRoot, notice, t);
  const { live, missing } = await inspectRegisteredWorkspaces(registry, options.environment);
  for (const workspace of missing) {
    notice(
      t('cli.sync.progress.workspaceRemoved', "warning: removed workspace '{id}': '{root}' no longer exists", {
        id: workspace.id,
        root: workspace.root,
      }),
    );
    await registry.remove(workspace.id);
  }
  return {
    roots: [...new Set([options.globalRoot, ...live, ...(repository === undefined ? [] : [repository])])],
    repository,
  };
}

type PresetsConfig = Awaited<ReturnType<typeof readPresetsConfigLenient>>['config'];

/**
 * Each root's presets configuration, parsed once per pass while its `presets.yaml` is unchanged.
 * Scoped to one caller, never module state, so a later pass always reads the files again.
 */
type LenientPresets = Awaited<ReturnType<typeof readPresetsConfigLenient>>;
/** A pass's presets reader: the parsed config by root, and the whole lenient result for root compositions. */
type PresetsReader = ((root: string) => Promise<PresetsConfig>) & {
  readonly lenient: (root: string) => Promise<LenientPresets>;
};

function presetsReader(homeDirectory: string, environment: Record<string, string | undefined>): PresetsReader {
  const parsed = new Map<string, Promise<LenientPresets>>();
  const lenient = async (root: string): Promise<LenientPresets> => {
    let mtime = 'missing';
    try {
      mtime = String(cliHost.compositionFiles.statSync(path.join(root, '.po', 'presets.yaml')).mtimeMs);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== NO_SUCH_FILE && code !== 'ENOTDIR') throw error;
      // No workspace presets file: the key still names the root.
    }
    const key = `${root}\0${mtime}`;
    let result = parsed.get(key);
    if (result === undefined) {
      result = readPresetsConfigLenient(cliHost.files(root), root, BACKGROUND_CONTEXT, {
        homeDirectory,
        environment,
        path: cliHost.path,
      });
      parsed.set(key, result);
    }
    return result;
  };
  return Object.assign(async (root: string) => (await lenient(root)).config, { lenient });
}

interface RootLocalPackage extends LocalPackage {
  /** The workspace whose configuration names it by path; absent for the Po home and checkout test overrides. */
  workspace?: string;
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** Local-path selections and checkout test overrides, stamped and built by the same local build pipeline. */
function localPackages(
  config: PresetsConfig,
  environment: Record<string, string | undefined>,
  root: string,
  globalRoot: string,
): RootLocalPackage[] {
  const definitions = [...(config.default ? [config.default] : []), ...Object.values(config.layers)];
  const packages = new Map<string, RootLocalPackage>();
  for (const definition of definitions)
    for (const configured of definition.packages ?? []) {
      const selector = typeof configured === 'string' ? configured : configured.name;
      const local = isLocalPackageSpecifier(selector, cliHost.path);
      const directory = local
        ? path.resolve(definition.baseDirectory, selector)
        : checkoutPackageRoot(splitPackageSpecifier(selector).name, environment);
      if (directory === undefined) continue;
      // A layer the Po home declares keeps the home's trust inside any root that loads it.
      const workspace =
        local && !isWithin(path.resolve(globalRoot), path.resolve(definition.baseDirectory)) ? root : undefined;
      if (!packages.has(directory))
        packages.set(directory, { selector, directory, ...(workspace === undefined ? {} : { workspace }) });
    }
  return [...packages.values()];
}

async function canonical(file: string): Promise<string> {
  return getFs()
    .realpath(file)
    .catch(() => path.resolve(file));
}

/**
 * Why sync must not run a local package's build script, or undefined when it may. A workspace's
 * package must stay inside the workspace, symbolic links resolved, and the workspace must be trusted.
 */
async function localBuildRefusal(local: RootLocalPackage, trusted: ReadonlySet<string>): Promise<string | undefined> {
  if (local.workspace === undefined) return undefined;
  if (!isWithin(await canonical(local.workspace), await canonical(local.directory)))
    return `not built: '${local.selector}' resolves outside workspace '${local.workspace}'`;
  return trusted.has(local.workspace) ? undefined : LOCAL_NOT_TRUSTED;
}

/**
 * The trusted workspaces, and whether the record must be written. The first read after upgrade
 * finds no record and imports every root that has a package with a local build stamp.
 */
async function workspaceTrust(
  globalRoot: string,
  localByRoot: ReadonlyMap<string, readonly RootLocalPackage[]>,
): Promise<{ trusted: Set<string>; changed: boolean }> {
  const recorded = await readTrustedWorkspaces(globalRoot);
  if (recorded !== undefined) return { trusted: recorded, changed: false };
  // ponytail: migration bridge for workspaces built before trust was recorded; remove after two releases.
  const stamps = await readLocalBuildStamps(globalRoot);
  const trusted = new Set<string>();
  for (const [root, packages] of localByRoot)
    if (packages.some((local) => local.workspace !== undefined && typeof stamps[local.directory] === 'string'))
      trusted.add(root);
  return { trusted, changed: true };
}

/**
 * What `po sync --check` reports about local packages across every admitted root: trusted ones
 * whose build stamp moved since their last build are stale; refused ones are reported apart.
 */
export async function extensionPackageSource(
  layer: string,
  entry: { packageName: string; module: string },
  root: string,
  homeDirectory: string,
  environment: Record<string, string | undefined>,
): Promise<import('@agimon-ai/po-core/headless').PoSessionExtensionSource | undefined> {
  const globalRoot = globalPoConfigDirectory(homeDirectory, environment, cliHost.path);
  const config = await readPresetsConfig(cliHost.files(root), root, BACKGROUND_CONTEXT, {
    homeDirectory,
    environment,
    path: cliHost.path,
  });
  const definition = config.layers[layer];
  if (!definition) return undefined;
  const { default: _defaults, ...rest } = config;
  const scoped = { ...rest, layers: { [layer]: definition } };
  const candidates = localPackages(scoped, environment, root, globalRoot);
  const module = await canonical(entry.module);
  for (const local of candidates) {
    const directory = await canonical(local.directory);
    if (!isWithin(directory, module) && !isWithin(local.directory, entry.module)) continue;
    const { trusted } = await workspaceTrust(globalRoot, new Map([[root, candidates]]));
    const sourceStamp = await localBuildStamp(local.directory);
    const stamps = await readLocalBuildStamps(globalRoot);
    const buildCurrent =
      stamps[local.directory] === sourceStamp && (await localBuildRefusal(local, trusted)) === undefined;
    return { kind: 'local', root: directory, buildCurrent, sourceStamp };
  }
  for (const configured of definition.packages ?? []) {
    const selector = typeof configured === 'string' ? configured : configured.name;
    if (isLocalPackageSpecifier(selector, cliHost.path)) continue;
    const { name } = splitPackageSpecifier(selector);
    if (name === entry.packageName && !checkoutPackageRoot(name, environment)) return { kind: 'registry' };
  }
  return undefined;
}

export async function localBuildReadiness(
  targetRoot: string,
  homeDirectory: string,
  environment: Record<string, string | undefined>,
): Promise<{ stale: string[]; refused: string[] }> {
  const roots = await admittedRoots(targetRoot, homeDirectory, environment, () => undefined);
  return selectedBuildReadiness(roots, homeDirectory, environment);
}

/** Check only the roots whose packages will be reloaded, not unrelated admitted workspaces. */
export async function selectedBuildReadiness(
  roots: readonly string[],
  homeDirectory: string,
  environment: Record<string, string | undefined>,
): Promise<{ stale: string[]; refused: string[] }> {
  const globalRoot = globalPoConfigDirectory(homeDirectory, environment, cliHost.path);
  const presetsOf = presetsReader(homeDirectory, environment);
  const localByRoot = new Map(
    await Promise.all(
      roots.map(async (root) => [root, localPackages(await presetsOf(root), environment, root, globalRoot)] as const),
    ),
  );
  const { trusted } = await workspaceTrust(globalRoot, localByRoot);
  const stamps = await readLocalBuildStamps(globalRoot);
  const stale: string[] = [];
  const refused: string[] = [];
  for (const [root, packages] of localByRoot)
    for (const local of packages) {
      const refusal = await localBuildRefusal(local, trusted);
      if (refusal !== undefined) {
        refused.push(`${local.selector} in ${root}: ${refusal}`);
        continue;
      }
      const manifest = await getFs()
        .readFile(path.join(local.directory, PACKAGE_MANIFEST), 'utf8')
        .then((text) => JSON.parse(text as string) as { scripts?: Record<string, unknown> })
        .catch(() => undefined);
      // A package without a build script is never stamped; the build step checks its entries.
      if (typeof manifest?.scripts?.build !== 'string') continue;
      if (stamps[local.directory] !== (await localBuildStamp(local.directory)))
        stale.push(`local package is not built: ${local.selector} (${local.directory})`);
    }
  return { stale, refused };
}

/**
 * SHA-256 over every mode's composition fingerprint, or why the root cannot be composed. The
 * pointer records it per root, so a server can tell a root whose selection changed since the
 * last sync by computing it again with the environment sync ran under.
 */
export async function rootSelectionFingerprint(
  root: string,
  homeDirectory: string,
  environment: Record<string, string | undefined>,
  presetsOf?: PresetsReader,
): Promise<string> {
  try {
    const fingerprints = (
      await rootCompositions({
        root,
        homeDirectory,
        environment,
        tolerateUnsynced: true,
        lenient: true,
        ...(presetsOf ? { presets: await presetsOf.lenient(root) } : {}),
      })
    ).map((composition) => composition.fingerprint);
    return sha256(fingerprints.join('\n'));
  } catch (error) {
    return `unresolved:${errorMessage(error)}`;
  }
}

/** The po package version this process runs from, or why it cannot be read. */
async function poPackageVersion(): Promise<string> {
  try {
    const manifest = JSON.parse(
      (await getFs().readFile(path.join(poPackageRoot(), PACKAGE_MANIFEST), 'utf8')) as string,
    ) as {
      version?: unknown;
    };
    return typeof manifest.version === 'string' ? manifest.version : 'unversioned';
  } catch (error) {
    return `unreadable:${errorMessage(error)}`;
  }
}

/**
 * The Po install a sync or a server runs from: its po package version and the po-web host
 * version it builds with. Sync records it in the pointer; a server whose identity differs
 * refuses that pointer's builds and syncs with its own install.
 */
export async function syncHostIdentity(
  globalRoot: string,
  environment: Record<string, string | undefined>,
): Promise<string> {
  const checkout = environment.PO_CHECKOUT_PACKAGES
    ? `+checkout@${sha256(JSON.stringify([environment.PO_ENVIRONMENT, environment.PO_HOME, environment.PO_CHECKOUT_PACKAGES]))}`
    : '';
  return `po@${await poPackageVersion()}+po-web@${await webHostVersion(globalRoot, environment)}${checkout}`;
}

/** The fast-exit signature: catalogue, root selections/local stamps, host identity and derived web build. */
async function syncSignature(
  options: SyncCurrentOptions,
  roots: readonly string[],
  catalogueHash: string,
  presetsOf: PresetsReader,
) {
  const { homeDirectory, environment } = options;
  const value = {
    format: SIGNATURE_FORMAT,
    catalogueHash,
    roots: await Promise.all(
      roots.map(async (root) => ({
        root,
        selection: await rootSelectionFingerprint(root, homeDirectory, environment, presetsOf),
        local: await Promise.all(
          localPackages(await presetsOf(root), environment, root, options.globalRoot).map(async ({ directory }) => [
            directory,
            await localBuildStamp(directory),
          ]),
        ),
      })),
    ),
    host: await syncHostIdentity(options.globalRoot, environment),
    web:
      options.skipArtifactBuilds === true
        ? undefined
        : await readGlobalWebBuildStatus({
            poHome: options.globalRoot,
            pluginRoots: await globalWebPluginRoots(
              options.globalRoot,
              homeDirectory,
              environment,
              () => undefined,
              englishMessage,
              presetsOf,
            ),
            environment,
          }),
    // A pass without builds never stands in for one with them.
    ...(options.skipArtifactBuilds === true ? { skipArtifactBuilds: true } : {}),
  };
  const digest = (input: unknown) => sha256(JSON.stringify(input) ?? 'undefined');
  // Diagnostic hashes only. Keep the original signature and never log paths or config values.
  return {
    signature: digest(value),
    signatureParts: {
      'signature format': digest(value.format),
      'artifact build mode': digest(options.skipArtifactBuilds === true),
      'workspace roots': digest(value.roots.map((r) => r.root)),
      'package selection': digest(value.roots.map((r) => r.selection)),
      'local package builds': digest(value.roots.map((r) => r.local)),
      'host identity': digest(value.host),
      'web build status': digest(value.web),
    },
  };
}

/** `current.json`: the last successful report minus its transient fields, plus what fast exit needs. */
export interface SyncPointer {
  generation: number;
  signature: string;
  signatureParts?: Record<string, string>;
  catalogueHash: string;
  webKey: string | null;
  nativeKey: string | null;
  mcpKeys: string[];
  roots: SyncRootReport[];
  commands: string[];
  /** Each root's `rootSelectionFingerprint` at the time of the sync; absent in older pointers. */
  fingerprints?: Record<string, string>;
  /** The `syncHostIdentity` of the install that wrote the pointer; absent in older pointers. */
  host?: string;
  /** The builds this pass deferred; their keys were carried from an earlier pass and may be stale. */
  deferred?: DeferredArtifact[];
}

export function syncPointerPath(globalRoot: string): string {
  return path.join(globalRoot, BUILD_DIRECTORY, POINTER_FILE);
}

export function syncLastAttemptPath(globalRoot: string): string {
  return path.join(globalRoot, BUILD_DIRECTORY, LAST_ATTEMPT_FILE);
}

/** The current pointer, or undefined when sync has not written one yet or it is unreadable. */
export async function readSyncPointer(globalRoot: string): Promise<SyncPointer | undefined> {
  try {
    const parsed = JSON.parse(
      (await getFs().readFile(syncPointerPath(globalRoot), 'utf8')) as string,
    ) as Partial<SyncPointer>;
    return typeof parsed.signature === 'string' && typeof parsed.generation === 'number'
      ? (parsed as SyncPointer)
      : undefined;
  } catch {
    // Missing or unreadable: there is nothing to fast-exit against.
    return undefined;
  }
}

/** The files whose presence proves each artifact a pointer names is complete. */
function pointerArtifacts(
  globalRoot: string,
  pointer: Pick<SyncPointer, 'webKey' | 'nativeKey' | 'mcpKeys'>,
): string[] {
  const build = path.join(globalRoot, BUILD_DIRECTORY);
  return [
    ...(pointer.webKey === null ? [] : [path.join(build, WEB_LABEL, pointer.webKey, BUILD_RECORD)]),
    ...(pointer.nativeKey === null ? [] : [path.join(build, NATIVE_LABEL, pointer.nativeKey, BUILD_RECORD)]),
    ...pointer.mcpKeys.map((key) => path.join(build, 'mcp-app', key, MCP_APP_FILE)),
  ];
}

/** Whether every artifact `pointer` names exists. */
async function artifactsExist(
  globalRoot: string,
  pointer: Pick<SyncPointer, 'webKey' | 'nativeKey' | 'mcpKeys'>,
): Promise<boolean> {
  return (await unavailableArtifact(globalRoot, pointer)) === undefined;
}

async function unavailableArtifact(globalRoot: string, pointer: Pick<SyncPointer, 'webKey' | 'nativeKey' | 'mcpKeys'>) {
  const present = await Promise.all(
    pointerArtifacts(globalRoot, pointer).map((file) =>
      getFs()
        .access(file)
        .then(
          () => true,
          () => false,
        ),
    ),
  );
  const index = present.indexOf(false);
  if (index === -1) return undefined;
  if (pointer.webKey !== null && index === 0) return 'web';
  if (pointer.nativeKey !== null && index === Number(pointer.webKey !== null)) return 'native';
  return 'MCP app';
}

/** The report of the last sync attempt, successful or not, or undefined when there is none. */
export async function readSyncLastAttempt(globalRoot: string): Promise<SyncReport | undefined> {
  try {
    const parsed = JSON.parse(
      (await getFs().readFile(syncLastAttemptPath(globalRoot), 'utf8')) as string,
    ) as Partial<SyncReport>;
    return Array.isArray(parsed.roots) ? (parsed as SyncReport) : undefined;
  } catch {
    // Missing or unreadable: no attempt to report reasons from.
    return undefined;
  }
}

async function writeJsonFile(file: string, value: unknown): Promise<void> {
  await writeFileAtomic(
    cliHost.files(path.dirname(file)),
    file,
    `${JSON.stringify(value, null, 2)}\n`,
    BACKGROUND_CONTEXT,
    cliHost.path,
  );
}

type LockAttempt = { acquired: true; token: string } | { acquired: false; holder: SyncLockHolder | undefined };

async function readHolder(lockPath: string): Promise<SyncLockHolder | undefined> {
  try {
    const parsed = JSON.parse((await getFs().readFile(lockPath, 'utf8')) as string) as Partial<SyncLockHolder>;
    return typeof parsed.pid === 'number' ? (parsed as SyncLockHolder) : undefined;
  } catch {
    // Missing or half-written: the caller decides from the file's age.
    return undefined;
  }
}

async function lockIsStale(lockPath: string, deps: SyncDeps): Promise<boolean> {
  const holder = await readHolder(lockPath);
  if (holder !== undefined) return !deps.isAlive(holder.pid);
  try {
    return deps.now().getTime() - (await getFs().stat(lockPath)).mtimeMs > UNREADABLE_LOCK_GRACE_MS;
  } catch {
    // Gone between the failed create and this check: free to retry.
    return true;
  }
}

async function tryCreateLock(lockPath: string, holder: SyncLockHolder): Promise<boolean> {
  try {
    await getFs().writeFile(lockPath, JSON.stringify(holder), { flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === ALREADY_EXISTS) return false;
    throw error;
  }
}

/**
 * Takes over a lock judged stale. Removing it by path could remove a lock another taker created
 * since the check, so it is first renamed to a name only this process knows and checked again
 * there: a lock that turns out live is linked back (link never replaces), a stale one is dropped
 * before the exclusive create, which at most one taker wins.
 */
async function takeOverStaleLock(lockPath: string, holder: SyncLockHolder, deps: SyncDeps): Promise<boolean> {
  const moved = `${lockPath}.${String(deps.pid)}.${crypto.randomUUID()}.stale`;
  try {
    await deps.renameLock(lockPath, moved);
  } catch (error) {
    // Already gone: released, or moved by another taker; the create decides.
    if ((error as { code?: string }).code === NO_SUCH_FILE) return tryCreateLock(lockPath, holder);
    throw error;
  }
  try {
    if (!(await lockIsStale(moved, deps))) {
      try {
        await deps.linkLock(moved, lockPath);
      } catch (error) {
        if ((error as { code?: string }).code === ALREADY_EXISTS) {
          // Another holder won the race. Leave its lock in place and report busy.
          return false;
        }
        throw error;
      }
      return false;
    }
  } finally {
    await deps.removeLock(moved, { force: true });
  }
  return tryCreateLock(lockPath, holder);
}

/** Creates the lock, taking over one whose holder is dead. Never inspects other processes beyond `kill(pid, 0)`. */
async function acquireLock(lockPath: string, origin: SyncOrigin, deps: SyncDeps): Promise<LockAttempt> {
  await getFs().mkdir(path.dirname(lockPath), { recursive: true });
  const token = crypto.randomUUID();
  const holder: SyncLockHolder = { pid: deps.pid, token, startedAt: deps.now().toISOString(), origin };
  if (await tryCreateLock(lockPath, holder)) return { acquired: true, token };
  // A racing taker that wins the takeover makes this attempt report busy, as it should.
  if ((await lockIsStale(lockPath, deps)) && (await takeOverStaleLock(lockPath, holder, deps)))
    return { acquired: true, token };
  return { acquired: false, holder: await readHolder(lockPath) };
}

/**
 * The lock as the holder with `token` sees it: undefined while the lock still names it, else
 * the busy report to stop with. A takeover that moved a live lock aside can let a third taker
 * create a new one, so a holder checks before each step whose overlap would do harm.
 */
async function lostLock(
  lockPath: string,
  token: string,
  deps: SyncDeps,
  options: SyncOptions,
): Promise<SyncReport | undefined> {
  const holder = await readHolder(lockPath);
  if (holder?.token === token) return undefined;
  const by = holder === undefined ? 'another process' : `pid ${String(holder.pid)}`;
  const t = errorText(options);
  return emptyReport(
    'busy',
    [t('cli.sync.failure.lockLost', 'po sync lost its lock to {holder}', { holder: by })],
    deps,
  );
}

async function releaseLock(lockPath: string, token: string, deps: SyncDeps = DEFAULT_DEPS): Promise<void> {
  if ((await readHolder(lockPath))?.token === token) await deps.removeLock(lockPath, { force: true });
}

/** Serializes runtime npm imports with sync, including sync's child process. */
export async function withSyncLock<T>(
  globalRoot: string,
  signal: AbortSignal | undefined,
  action: () => Promise<T>,
): Promise<T> {
  const waiting = AbortSignal.any([AbortSignal.timeout(120_000), ...(signal ? [signal] : [])]);
  const lockPath = syncLockPath(globalRoot);
  for (;;) {
    waiting.throwIfAborted();
    const lock = await acquireLock(lockPath, 'background', DEFAULT_DEPS);
    if (!lock.acquired) {
      await cliHost.sleep(50, waiting);
      continue;
    }
    try {
      waiting.throwIfAborted();
      if ((await readHolder(lockPath))?.token !== lock.token) continue;
      // upm cannot abort safely. Keep the lock until installation settles.
      return await action();
    } finally {
      await releaseLock(lockPath, lock.token);
    }
  }
}

/** Consumes the rerun marker; true when a background run asked for another pass. */
async function takeRerunRequest(rerunPath: string): Promise<boolean> {
  try {
    await getFs().unlink(rerunPath);
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === NO_SUCH_FILE) return false;
    throw error;
  }
}

function emptyReport(status: SyncStatus, errors: string[], deps: SyncDeps): SyncReport {
  return {
    status,
    generation: null,
    catalogueHash: null,
    webKey: null,
    mcpKeys: [],
    roots: [],
    commands: [],
    errors,
    finishedAt: deps.now().toISOString(),
  };
}

/** A step reporter over the event stream, mirroring the presenter's start/done/line. */
function steps(emit: (event: SyncEvent) => void) {
  return {
    start(label: string, message: string): (summary: string) => void {
      emit({ type: 'start', label, message });
      return (summary) => emit({ type: 'done', label, summary });
    },
    line(label: string, message: string): void {
      emit({ type: 'line', label, message });
    },
  };
}

type Steps = ReturnType<typeof steps>;

/**
 * Drops old builds and unreferenced store content once installs and builds are done.
 * Never fatal: a failed prune leaves everything for the next explicit sync.
 */
async function pruneStep(
  progress: Steps,
  prune: SyncDeps['prune'],
  input: SyncPruneInput,
  t: SyncTranslate,
): Promise<void> {
  const done = progress.start(PRUNE_LABEL, t('cli.sync.progress.pruning', 'dropping old builds and unused packages'));
  try {
    const result = await prune(input);
    const runtime =
      'skipped' in result.runtime
        ? result.runtime.skipped
        : t('cli.sync.progress.bytesReleased', '{size} MB of packages released', {
            size: (result.runtime.bytes / BYTES_PER_MEGABYTE).toFixed(1),
          });
    const count = result.builds.length;
    done(
      count === 1
        ? t('cli.sync.progress.prunedOne', 'removed {count} old build, {runtime}', { count, runtime })
        : t('cli.sync.progress.prunedMany', 'removed {count} old builds, {runtime}', { count, runtime }),
    );
  } catch (error) {
    done(t('cli.sync.progress.pruneFailed', 'failed: {reason}', { reason: errorMessage(error) }));
  }
}

async function readProviderPackageSources(
  homeDirectory: string,
  environment: Record<string, string | undefined>,
): Promise<readonly string[]> {
  const files = cliHost.files(homeDirectory);
  const readHome = async (home: Readonly<Record<string, string | undefined>>) =>
    (
      await readPoConfigLenient(files, globalPoConfigDirectory(homeDirectory, home, cliHost.path), BACKGROUND_CONTEXT, {
        path: cliHost.path,
        homeDirectory,
        environment: home,
      })
    ).config;
  const own = await readHome(environment);
  const personal = { ...environment, [PO_HOME_ENV]: undefined };
  const inherited =
    globalPoConfigDirectory(homeDirectory, personal, cliHost.path) ===
    globalPoConfigDirectory(homeDirectory, environment, cliHost.path)
      ? undefined
      : await readHome(personal);
  return own.providers?.packages ?? inherited?.providers?.packages ?? [];
}

/**
 * Installs the missing `providers.packages` of the host config and links their peers, so a provider
 * the person listed loads at the next session start. Runs before the unchanged-signature exit, since
 * the signature does not cover the agent directory. Never fatal: a session skips a missing provider.
 */
async function providersStep(options: SyncOptions, progress: Steps, t: SyncTranslate): Promise<void> {
  const { homeDirectory, environment } = options;
  let sources: readonly string[];
  try {
    sources = await readProviderPackageSources(homeDirectory, environment);
  } catch (error) {
    progress.line(
      PROVIDERS_LABEL,
      t('cli.sync.progress.providersUnreadable', 'could not read providers.packages: {reason}', {
        reason: errorMessage(error),
      }),
    );
    return;
  }
  if (sources.length === 0) return;
  const done = progress.start(PROVIDERS_LABEL, t('cli.sync.progress.checkingProviders', 'checking provider packages'));
  const result = await ensureProviderPackages({
    agentDir: piAgentDirectory(environment, homeDirectory, cliHost.path),
    cwd: homeDirectory,
    sources,
    onProgress: (message) => progress.line(PROVIDERS_LABEL, message),
  });
  for (const { source, reason } of result.failed)
    progress.line(
      PROVIDERS_LABEL,
      t('cli.sync.progress.providerFailed', '{source} failed: {reason}', { source, reason }),
    );
  const parts: string[] = [];
  if (result.installed.length > 0)
    parts.push(t('cli.sync.progress.providersInstalled', 'installed {count}', { count: result.installed.length }));
  if (result.linked.length > 0)
    parts.push(t('cli.sync.progress.providersLinked', 'linked {count} peer(s)', { count: result.linked.length }));
  if (result.failed.length > 0)
    parts.push(t('cli.sync.progress.providersFailed', '{count} failed', { count: result.failed.length }));
  done(parts.length > 0 ? parts.join(', ') : t('cli.sync.alreadyCurrent', 'already up to date'));
}

/** A path with its symlinks resolved, or as given when it does not exist. */
async function realPath(file: string): Promise<string> {
  try {
    return await getFs().realpath(file);
  } catch {
    // Missing: compare it as written.
    return path.resolve(file);
  }
}

/**
 * Whether the MCP app build the server will look for exists for every root. Its key hashes the
 * widget packages' built files, which the signature does not cover, so a rebuilt `dist/` moves
 * the key without moving the signature.
 */
async function mcpAppsBuilt(
  globalRoot: string,
  roots: readonly string[],
  homeDirectory: string,
  environment: Record<string, string | undefined>,
  presetsOf?: PresetsReader,
): Promise<boolean> {
  for (const compositions of (await composeRoots(roots, homeDirectory, environment, undefined, presetsOf)).values()) {
    if (compositions instanceof Error) continue;
    let key: string | undefined;
    try {
      key = await mcpAppKey(await mcpPluginCandidates(compositions));
    } catch {
      // A widget package that cannot be read: not built; the full pass reports why.
      return false;
    }
    if (
      key !== undefined &&
      !(await getFs()
        .access(path.join(globalRoot, BUILD_DIRECTORY, 'mcp-app', key, MCP_APP_FILE))
        .then(
          () => true,
          () => false,
        ))
    )
      return false;
  }
  return true;
}
interface SyncInvalidation {
  reason: string;
  /** Every differing signature part, set only when the signature itself changed. */
  changed?: string[];
}

/** Shared fast-exit predicate used by both `syncOnce` and read-only startup checks. */
async function syncInvalidation(
  options: SyncCurrentOptions,
  roots: readonly string[],
  catalogueHash: string,
  presetsOf: PresetsReader,
  previous: SyncPointer | undefined,
): Promise<SyncInvalidation | undefined> {
  if (previous === undefined) return { reason: 'missing sync pointer' };
  const { homeDirectory, environment, globalRoot } = options;
  const skipBuilds = options.skipArtifactBuilds === true;
  // Deferring means nothing when no artifact is built at all.
  const deferred = new Set(skipBuilds ? [] : (options.deferArtifacts ?? []));
  if (options.origin !== 'background' && previous.roots.some((root) => root.unsynced.length > 0))
    return { reason: 'unsynced package selectors' };
  const current = await syncSignature(options, roots, catalogueHash, presetsOf);
  if (previous.signature !== current.signature) {
    if (previous.catalogueHash !== catalogueHash) return { reason: 'package catalogue changed' };
    const before = previous.signatureParts;
    if (!before) return { reason: 'sync signature changed without prior component hashes' };
    const changed = Object.entries(current.signatureParts)
      .filter(([name, hash]) => before[name] !== hash)
      .map(([name]) => name);
    if (changed.length > 0) return { reason: `${changed[0]} changed`, changed };
    return { reason: 'sync signature mismatch with matching components' };
  }
  for (const kind of previous.deferred ?? [])
    if (!deferred.has(kind)) return { reason: `previously deferred ${kind} build required` };
  const missing = await unavailableArtifact(globalRoot, previous);
  if (missing) return { reason: `${missing} artifact missing or inaccessible` };
  if (
    !skipBuilds &&
    !deferred.has('mcp-app') &&
    !(await mcpAppsBuilt(globalRoot, roots, homeDirectory, environment, presetsOf))
  )
    return { reason: 'MCP app build not current' };
  return undefined;
}

/**
 * Read-only decision on whether running `runSync` with the same options would do real work.
 * Performs no installs, workspace registration/pruning, lock writes, or builds; any unreadable,
 * pending, or incomplete state fails open to `needed: true`.
 */
export async function checkSyncNeeded(
  options: SyncCurrentOptions,
  overrides: Partial<Pick<SyncDeps, 'isAlive' | 'now'>> = {},
): Promise<SyncCurrentDecision> {
  const { homeDirectory, environment, globalRoot } = options;
  const deps: SyncDeps = { ...DEFAULT_DEPS, ...overrides };
  if (
    await getFs()
      .access(syncRerunPath(globalRoot))
      .then(
        () => true,
        () => false,
      )
  ) {
    return { needed: true, reason: 'pending rerun marker' };
  }
  const lockPath = syncLockPath(globalRoot);
  if (
    (await getFs()
      .access(lockPath)
      .then(
        () => true,
        () => false,
      )) &&
    !(await lockIsStale(lockPath, deps))
  ) {
    return { needed: true, reason: 'sync lock active' };
  }
  let registryWarning: string | undefined;
  const registry = await workspaceRegistry(homeDirectory, environment, (message) => {
    registryWarning ??= message;
  });
  if (registryWarning !== undefined) {
    return { needed: true, reason: `workspace registry unreadable: ${registryWarning}` };
  }
  const { live, missing } = await inspectRegisteredWorkspaces(registry, environment);
  if (missing.length > 0) {
    return { needed: true, reason: `removed workspace pending prune (${String(missing.length)})` };
  }
  let repository: string | undefined;
  if (options.repoRoot !== undefined && path.resolve(options.repoRoot) !== path.resolve(globalRoot)) {
    const resolvedRepo = await realPath(options.repoRoot);
    const liveRealPaths = await Promise.all(live.map((entry) => realPath(entry)));
    if (!liveRealPaths.includes(resolvedRepo)) {
      return { needed: true, reason: 'repository not registered' };
    }
    repository = resolvedRepo;
  }
  const roots = [...new Set([globalRoot, ...live, ...(repository === undefined ? [] : [repository])])];
  try {
    const sources = await readProviderPackageSources(homeDirectory, environment);
    if (
      await providerPackagesNeedSync({
        agentDir: piAgentDirectory(environment, homeDirectory, cliHost.path),
        cwd: homeDirectory,
        sources,
      })
    ) {
      return { needed: true, reason: 'provider packages need install or peer linking' };
    }
  } catch (error) {
    return { needed: true, reason: `provider packages check failed: ${errorMessage(error)}` };
  }
  const catalogueHash = await packageCatalogHash(environment);
  const previous = await readSyncPointer(globalRoot);
  if (previous === undefined) return { needed: true, reason: 'missing sync pointer' };
  const presetsOf = presetsReader(homeDirectory, environment);
  const invalidation = await syncInvalidation(options, roots, catalogueHash, presetsOf, previous);
  if (!invalidation) {
    return { needed: false, reason: `current at generation ${String(previous.generation)}` };
  }
  return invalidation.changed
    ? { needed: true, reason: invalidation.reason, changed: invalidation.changed }
    : { needed: true, reason: invalidation.reason };
}

/**
 * One sync pass under the lock. A failed step ends the pass with a `failed` report and leaves
 * the pointer alone; a lock that no longer names this holder (`lost`) ends it as busy.
 */
async function syncOnce(
  options: SyncOptions,
  deps: SyncDeps,
  emit: (event: SyncEvent) => void,
  lost: () => Promise<SyncReport | undefined>,
): Promise<SyncReport> {
  const { homeDirectory, environment, globalRoot } = options;
  const progress = steps(emit);
  const t = options.translateProgress ?? englishMessage;
  const failure = (make: (t: SyncTranslate) => string) => make(errorText(options));
  const commands: string[] = [];
  const { roots, repository } = await resolveRoots(options, progress);
  const presetsOf = presetsReader(homeDirectory, environment);
  await providersStep(options, progress, t);
  const catalogueHash = await packageCatalogHash(environment);
  const previous = await readSyncPointer(globalRoot);
  const skipBuilds = options.skipArtifactBuilds === true;
  // Deferring means nothing when no artifact is built at all.
  const deferred = new Set(skipBuilds ? [] : (options.deferArtifacts ?? []));
  const prepare = async (pointer: SyncPointer, host?: RootCompositions | Error) => {
    if (!options.prepareServer || options.origin !== 'cli') return {};
    if (host instanceof Error) throw host;
    // A no-op sync can still prepare an image without installing or changing generations.
    const selected =
      host ?? (await rootCompositions({ root: globalRoot, homeDirectory, environment, tolerateUnsynced: true }));
    const serverPackagesSha256 = await prepareServerPackages(
      cliHost.files(),
      globalRoot,
      installedPayloadRoot(poPackageRoot()),
      pointer,
      selected,
      await compositionPackageRoots(selected),
    );
    progress.line(PACKAGES_LABEL, 'PO_SERVER_PACKAGES_SHA256=' + serverPackagesSha256);
    return { serverPackagesSha256 };
  };
  if (previous !== undefined && !(await syncInvalidation(options, roots, catalogueHash, presetsOf, previous))) {
    progress.line(
      ROOTS_LABEL,
      t('cli.sync.progress.noChanges', 'nothing changed since generation {generation}', {
        generation: previous.generation,
      }),
    );
    return {
      ...emptyReport('noop', [], deps),
      generation: previous.generation,
      catalogueHash,
      webKey: previous.webKey,
      mcpKeys: previous.mcpKeys,
      roots: previous.roots,
      ...(await prepare(previous)),
    };
  }
  const unsynced = new Map<string, SyncRootReport['unsynced']>(roots.map((root) => [root, []]));
  const report = (status: 'ok' | 'failed', errors: string[], webKey: string | null, mcpKeys: string[]) => {
    const rootReports = roots.map((root): SyncRootReport => {
      const entries = unsynced.get(root) ?? [];
      return { root, status: status === 'ok' && entries.length > 0 ? 'partial' : status, unsynced: entries };
    });
    const partial = status === 'ok' && rootReports.some((root) => root.status === 'partial');
    return {
      ...emptyReport(partial ? 'partial' : status, errors, deps),
      generation: previous?.generation ?? null,
      catalogueHash,
      webKey,
      mcpKeys,
      roots: rootReports,
      commands,
    };
  };

  const lostBeforeInstall = await lost();
  if (lostBeforeInstall !== undefined) return lostBeforeInstall;
  const packagesDone = progress.start(
    PACKAGES_LABEL,
    t('cli.sync.progress.checkingPackages', 'checking configured packages for updates'),
  );
  let packages: SyncResult['packages'];
  try {
    const configOf = presetsOf;
    const globalConfig = await configOf(globalRoot);
    // One install covers the catalogue and every package some root does not get from its own
    // node_modules, including those the runtime already provides; the runtime manifest declares
    // exactly those, so pruning can drop anything no root needs. A name a root resolves from its
    // own node_modules stays out, so a workspace's local copy is never shadowed by, or blocked
    // on, a registry install.
    const specifiers = new Set(await catalogInstallSpecifiers(environment));
    for (const root of roots) {
      const config = await configOf(root);
      for (const specifier of await runtimeLayerPackageSpecifiers(config, Object.keys(config.layers), root))
        specifiers.add(specifier);
    }
    packages = await deps.install({
      repoRoot: globalRoot,
      config: globalConfig,
      // Every declared layer, so a later mode switch finds its packages installed.
      layers: Object.keys(globalConfig.layers),
      environment,
      // A background run never bumps versions; only a person running sync asks for updates.
      refresh: options.origin === 'cli',
      specifiers: [...specifiers],
      exactManifest: true,
      onProgress: (message) => progress.line(PACKAGES_LABEL, message),
      ...(options.translateProgress ? { translateProgress: options.translateProgress } : {}),
    });
  } catch (error) {
    packagesDone(t('cli.sync.progress.failed', 'failed'));
    return report(
      'failed',
      [
        failure((t) =>
          t('cli.sync.failure.install', 'Installing packages failed: {reason}', { reason: errorMessage(error) }),
        ),
      ],
      null,
      [],
    );
  }
  packagesDone(packageSummary(packages, t));

  const localByRoot = new Map(
    await Promise.all(
      roots.map(async (root) => [root, localPackages(await presetsOf(root), environment, root, globalRoot)] as const),
    ),
  );
  const trust = await workspaceTrust(globalRoot, localByRoot);
  // A person running sync in a workspace trusts it to build its own local packages.
  if (options.origin === 'cli' && repository !== undefined && !trust.trusted.has(repository)) {
    trust.trusted.add(repository);
    trust.changed = true;
  }
  if (trust.changed) await writeTrustedWorkspaces(globalRoot, trust.trusted);
  const localDirectories: string[] = [];
  for (const [root, packagesOfRoot] of localByRoot)
    for (const local of packagesOfRoot) {
      const refusal = await localBuildRefusal(local, trust.trusted);
      if (refusal === undefined) localDirectories.push(local.directory);
      else unsynced.get(root)?.push({ selector: local.selector, reason: refusal });
    }
  if (localDirectories.length > 0) {
    const localDone = progress.start(LOCAL_LABEL, t('cli.sync.progress.buildingLocal', 'building local packages'));
    const outcomes = await buildLocalPackages({
      globalRoot,
      environment,
      directories: localDirectories,
      onCommand: (command) => commands.push(command),
      onNotice: (_message, packageName) =>
        progress.line(LOCAL_LABEL, t('cli.sync.progress.buildingPackage', 'building {name}', { name: packageName })),
    });
    let failed = 0;
    for (const [root, packagesOfRoot] of localByRoot)
      for (const { selector, directory } of packagesOfRoot) {
        const outcome = outcomes.get(directory);
        if (outcome?.status !== 'failed') continue;
        unsynced.get(root)?.push({
          selector,
          reason: outcome.reason,
          ...(outcome.stderr === undefined ? {} : { stderr: outcome.stderr }),
        });
      }
    for (const outcome of outcomes.values()) if (outcome.status === 'failed') failed += 1;
    const count = outcomes.size;
    localDone(
      failed > 0
        ? t('cli.sync.progress.localFailed', '{count} failed', { count: failed })
        : count === 1
          ? t('cli.sync.progress.localReadyOne', '{count} package ready', { count })
          : t('cli.sync.progress.localReadyMany', '{count} packages ready', { count }),
    );
  }

  const composed = await composeRoots(
    roots,
    homeDirectory,
    environment,
    (root, diagnostics) => {
      if (
        options.origin === 'cli' &&
        options.repoRoot !== undefined &&
        path.resolve(root) === path.resolve(options.repoRoot)
      ) {
        return;
      }
      for (const diagnostic of diagnostics) {
        progress.line(
          ROOTS_LABEL,
          t('cli.sync.progress.configWarning', 'config warning: {detail}', {
            detail: formatRootDiagnostic(diagnostic),
          }),
        );
      }
    },
    presetsOf,
  );
  // What a root's selection leaves out still syncs the rest of the root; each is reported once.
  for (const [root, compositions] of composed) {
    if (compositions instanceof Error) continue;
    const entries = unsynced.get(root) ?? [];
    for (const skipped of skippedSelections(compositions))
      if (!entries.some((entry) => entry.selector === skipped.selector)) entries.push(skipped);
  }

  const webDone = progress.start(WEB_LABEL, t('cli.sync.progress.buildingWeb', 'ensuring the global web build'));
  let rootPackageRoots = await packageRootsByRoot(composed, (message) => progress.line(WEB_LABEL, message), t);
  const buildWeb = async (packageRoots: Map<string, string[]>) =>
    deps.buildWeb({
      poHome: globalRoot,
      pluginRoots: await webPluginRootsOf(globalRoot, packageRoots, environment),
      environment,
      onNotice: (message) => progress.line(WEB_LABEL, message),
    });
  let built: Awaited<ReturnType<typeof buildWeb>> = skipBuilds
    ? { status: 'skipped', reason: ARTIFACT_BUILDS_SKIPPED }
    : await buildWeb(rootPackageRoots);
  if (built.status === 'failed') {
    const buildFailure = built.reason;
    // A CLI bootstrap failure precedes all plugin loading. Dropping local copies would only
    // replace a working build with a reduced one if the builder comes back during the retry.
    const local = new Set(built.stage === 'bootstrap' ? [] : await Promise.all(localDirectories.map(realPath)));
    const withoutLocal = new Map<string, string[]>();
    for (const [root, packageRoots] of rootPackageRoots) {
      const resolved = await Promise.all(packageRoots.map(realPath));
      withoutLocal.set(
        root,
        packageRoots.filter((_, index) => !local.has(resolved[index]!)),
      );
    }
    const leftOut = [...rootPackageRoots].some(
      ([root, packageRoots]) => withoutLocal.get(root)?.length !== packageRoots.length,
    );
    const retried = leftOut ? await buildWeb(withoutLocal) : built;
    if (retried.status === 'failed') {
      webDone(t('cli.sync.progress.failed', 'failed'));
      const reason = leftOut
        ? failure((t) =>
            t('cli.sync.failure.webRetry', 'The global web build failed: {reason}; without local copies: {retry}', {
              reason: buildFailure,
              retry: retried.reason,
            }),
          )
        : failure((t) => t('cli.sync.failure.web', 'The global web build failed: {reason}', { reason: buildFailure }));
      return report('failed', [reason], null, []);
    }
    for (const [root, packagesOfRoot] of localByRoot) {
      const included = new Set(await Promise.all((rootPackageRoots.get(root) ?? []).map(realPath)));
      const entries = unsynced.get(root) ?? [];
      for (const { selector, directory } of packagesOfRoot)
        if (included.has(await realPath(directory)) && !entries.some((entry) => entry.selector === selector))
          entries.push({
            selector,
            reason: `left out of the web build, which failed with it: ${buildFailure}`,
          });
    }
    progress.line(
      WEB_LABEL,
      t('cli.sync.progress.webRetried', 'built without local copies after: {reason}', { reason: built.reason }),
    );
    rootPackageRoots = withoutLocal;
    built = retried;
  }
  const pluginRoots = await webPluginRootsOf(globalRoot, rootPackageRoots, environment);
  const web: SyncResult['web'] = built.status === 'skipped' ? built : { status: built.status, key: built.build.key };
  const skipped = skipBuilds ? t('cli.sync.progress.skipped', 'skipped (--skip-artifact-builds)') : undefined;
  webDone(artifactSummary(web, t, skipped));
  const webKey = web.status === 'skipped' ? null : web.key;

  const nativeDone = progress.start(
    NATIVE_LABEL,
    t('cli.sync.progress.buildingNative', 'ensuring the global native build'),
  );
  const nativeBuilt: Awaited<ReturnType<SyncDeps['buildNative']>> = skipBuilds
    ? { status: 'skipped', reason: ARTIFACT_BUILDS_SKIPPED }
    : deferred.has('native')
      ? { status: 'skipped', reason: NATIVE_DEFERRED }
      : await deps.buildNative({
          poHome: globalRoot,
          pluginRoots,
          onNotice: (message) => progress.line(NATIVE_LABEL, message),
        });
  if (nativeBuilt.status === 'failed') {
    nativeDone(t('cli.sync.progress.failed', 'failed'));
    return report(
      'failed',
      [
        failure((t) =>
          t('cli.sync.failure.native', 'The global native build failed: {reason}', { reason: nativeBuilt.reason }),
        ),
      ],
      webKey,
      [],
    );
  }
  const native: NonNullable<SyncResult['native']> =
    nativeBuilt.status === 'skipped' ? nativeBuilt : { status: nativeBuilt.status, key: nativeBuilt.build.key };
  nativeDone(
    artifactSummary(
      native,
      t,
      skipped ??
        (deferred.has('native')
          ? t('cli.sync.progress.nativeDeferred', 'deferred until a native client connects')
          : undefined),
    ),
  );
  let nativeKey = native.status === 'skipped' ? null : native.key;

  // One MCP app build per root; its key is a content hash, so roots with one widget set share it.
  const mcpDone = progress.start(
    MCP_LABEL,
    t('cli.sync.progress.buildingMcp', 'ensuring the MCP app build of each root'),
  );
  let mcpKeys: string[] = [];
  for (const [root, compositions] of skipBuilds || deferred.has('mcp-app') ? [] : composed) {
    if (compositions instanceof Error) {
      progress.line(
        MCP_LABEL,
        t('cli.sync.progress.mcpLeftOut', "'{root}' is left out of the MCP app build: {reason}", {
          root,
          reason: compositions.message,
        }),
      );
      continue;
    }
    try {
      const app = await deps.bundleMcpApp({ poHome: globalRoot, candidates: await mcpPluginCandidates(compositions) });
      if (app !== undefined && !mcpKeys.includes(app.key)) mcpKeys.push(app.key);
    } catch (error) {
      unsynced.get(root)?.push({ selector: MCP_LABEL, reason: `the MCP app build failed: ${errorMessage(error)}` });
    }
  }
  mcpDone(
    skipped ??
      (deferred.has('mcp-app')
        ? t('cli.sync.progress.mcpDeferred', 'deferred until a session needs MCP widgets')
        : mcpKeys.length === 0
          ? t('cli.sync.progress.noMcpWidgets', 'no MCP UI widgets')
          : mcpKeys.join(', ')),
  );
  const mcpApp = mcpKeys.length === 0 ? undefined : mcpKeys.join(', ');

  // A deferred kind keeps the previous builds that still exist, so they serve until a pass builds it.
  if (deferred.has('native') && previous?.nativeKey)
    if (await artifactsExist(globalRoot, { webKey: null, nativeKey: previous.nativeKey, mcpKeys: [] }))
      nativeKey = previous.nativeKey;
  if (deferred.has('mcp-app') && previous !== undefined) {
    const present = await Promise.all(
      previous.mcpKeys.map((key) => artifactsExist(globalRoot, { webKey: null, nativeKey: null, mcpKeys: [key] })),
    );
    mcpKeys = previous.mcpKeys.filter((_, index) => present[index]);
  }

  // The pointer names only artifacts that exist; a missing one keeps the previous pointer.
  const artifacts = pointerArtifacts(globalRoot, { webKey, nativeKey, mcpKeys });
  const present = await Promise.all(
    artifacts.map((file) =>
      getFs()
        .access(file)
        .then(
          () => true,
          () => false,
        ),
    ),
  );
  const missing = artifacts.filter((_, index) => !present[index]);
  if (missing.length > 0)
    return report(
      'failed',
      [
        failure((t) =>
          t('cli.sync.failure.missingArtifacts', 'Build artifacts are missing: {paths}', { paths: missing.join(', ') }),
        ),
      ],
      webKey,
      mcpKeys,
    );
  // A root that names two copies of one plugin serves only one of them under its plugin id.
  if (built.status !== 'skipped')
    for (const [root, packageRoots] of rootPackageRoots)
      for (const [pluginId, slots] of duplicatePluginCopies(built.build, packageRoots))
        unsynced.get(root)?.push({
          selector: pluginId,
          reason: `two copies of plugin '${pluginId}' are selected (${slots.join(', ')})`,
        });
  const succeeded = report('ok', [], webKey, mcpKeys);
  const generation = (previous?.generation ?? 0) + 1;
  const pointer: SyncPointer = {
    generation,
    ...(await syncSignature(options, roots, catalogueHash, presetsOf)),
    catalogueHash,
    webKey,
    nativeKey,
    mcpKeys,
    roots: succeeded.roots,
    commands,
    fingerprints: Object.fromEntries(
      await Promise.all(
        roots.map(
          async (root) => [root, await rootSelectionFingerprint(root, homeDirectory, environment, presetsOf)] as const,
        ),
      ),
    ),
    host: await syncHostIdentity(globalRoot, environment),
    ...(deferred.size === 0 ? {} : { deferred: [...deferred].sort() }),
  };
  const server = succeeded.status === 'ok' ? await prepare(pointer, composed.get(globalRoot)) : {};
  const lostBeforePointer = await lost();
  if (lostBeforePointer !== undefined) return lostBeforePointer;
  await writeJsonFile(syncPointerPath(globalRoot), pointer);

  await pruneStep(
    progress,
    deps.prune,
    {
      homeDirectory,
      environment,
      buildsRoot: globalRoot,
      ...(webKey === null ? {} : { webKey }),
      ...(nativeKey === null ? {} : { nativeKey }),
      ...(mcpKeys.length === 0 ? {} : { mcpAppKeys: mcpKeys }),
    },
    t,
  );
  emit({ type: 'result', result: { packages, web, native, ...(mcpApp === undefined ? {} : { mcpApp }) } });
  return { ...succeeded, generation, ...server };
}
/**
 * One pass whose report lands in `last-attempt.json`, so a failed background run leaves its
 * reasons. A pass that lost the lock leaves the file to the holder that took it.
 */
async function attempt(
  options: SyncOptions,
  deps: SyncDeps,
  emit: (event: SyncEvent) => void,
  lost: () => Promise<SyncReport | undefined>,
): Promise<SyncReport> {
  const t = errorText(options);
  let report: SyncReport;
  try {
    report = await syncOnce(options, deps, emit, lost);
  } catch (error) {
    report = emptyReport(
      'failed',
      [t('cli.sync.failure.sync', 'po sync failed: {reason}', { reason: errorMessage(error) })],
      deps,
    );
  }
  if (report.status === 'busy') return report;
  try {
    await writeJsonFile(syncLastAttemptPath(options.globalRoot), report);
  } catch (error) {
    report = {
      ...report,
      errors: [
        ...report.errors,
        t('cli.sync.failure.reportWrite', 'last-attempt.json could not be written: {reason}', {
          reason: errorMessage(error),
        }),
      ],
    };
  }
  return report;
}

/**
 * Runs sync under the Po home lock and reports the outcome.
 *
 * Busy when another live sync holds the lock; a background caller leaves a rerun marker
 * first. The holder repeats its pass while a marker is present. A marker that lands after
 * its last check but before the release is caught after the release: the holder takes the
 * lock again and runs once more, or leaves the marker to whoever took the lock first.
 */
export async function runSync(options: SyncOptions, overrides: Partial<SyncDeps> = {}): Promise<SyncReport> {
  const deps: SyncDeps = { ...DEFAULT_DEPS, ...overrides };
  const emit = options.onEvent ?? ((): void => {});
  const lockPath = syncLockPath(options.globalRoot);
  const rerunPath = syncRerunPath(options.globalRoot);
  let lock = await acquireLock(lockPath, options.origin, deps);
  if (!lock.acquired) {
    if (options.origin === 'background') await getFs().writeFile(rerunPath, deps.now().toISOString());
    const holder = lock.holder === undefined ? 'another process' : `pid ${String(lock.holder.pid)}`;
    const t = errorText(options);
    return emptyReport(
      'busy',
      [t('cli.sync.failure.lockBusy', 'po sync is already running ({holder})', { holder })],
      deps,
    );
  }
  for (;;) {
    const { token } = lock;
    const lost = () => lostLock(lockPath, token, deps, options);
    let report: SyncReport;
    try {
      // A marker left before this pass started is satisfied by this pass.
      await takeRerunRequest(rerunPath);
      report = await attempt(options, deps, emit, lost);
      // A pass that lost the lock leaves the rerun marker to the holder that took it.
      while (report.status !== 'busy' && (await takeRerunRequest(rerunPath)))
        report = await attempt(options, deps, emit, lost);
    } finally {
      await releaseLock(lockPath, token, deps);
    }
    if (
      report.status === 'busy' ||
      !(await getFs()
        .access(rerunPath)
        .then(
          () => true,
          () => false,
        ))
    )
      return report;
    lock = await acquireLock(lockPath, options.origin, deps);
    if (!lock.acquired) return report;
  }
}
