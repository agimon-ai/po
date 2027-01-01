import { BACKGROUND_CONTEXT, type FileSystem, pathExists } from '@agimon-ai/po-core/platform';
import { Data, Effect, Result } from 'effect';

class ReloadPreparationFailure extends Data.TaggedError('ReloadPreparationFailure')<{ readonly cause: unknown }> {}
class ReloadPreparationTimeoutFailure extends Data.TaggedError('ReloadPreparationTimeoutFailure')<{
  readonly message: string;
}> {}

import { type CliBackgroundChildProcess, type CliBackgroundSpawnOptions, cliHost } from '../../bin/hostBootstrap';
import { HARNESS_STATE_KEYS, HARNESS_STATE_POINTER } from '../../composition/harnessState';
import { packageCatalogHash } from '../../composition/layerPackageInstaller';
import {
  checkSyncNeeded,
  readSyncLastAttempt,
  readSyncPointer,
  rootSelectionFingerprint,
  selectedBuildReadiness,
  SYNC_EXIT_BUSY,
  SYNC_EXIT_OK,
  type DeferredArtifact,
  type SyncCurrentDecision,
  type SyncCurrentOptions,
  type SyncPointer,
  type SyncReport,
  syncHostIdentity,
} from '../../composition/syncService';
import { poPackageRoot } from '../cli/entryResolution';
import { unsyncedSelectors } from '../cli/extensionAssembler';
import { rootCompositions } from '../cli/sessionComposition';
import { createRecoveryCache } from './recoveryCache';

/**
 * Background sync: hosts that only read what sync prepared start `po sync --json --global` as
 * a child process when a root is out of date, and pick its artifacts up when it exits. The
 * terminal app instead syncs from its repository without `--global`, which registers it.
 *
 * At most one job runs per host. Requests that arrive while it runs merge into one rerun, and
 * only explicit reload waits for pickup. Admission and session open never block on sync.
 *
 * Only a host with no synced artifact yet waits: its jobs are live until one succeeds, so they hold
 * session wakes and their pickup reloads live scopes. Once a synced artifact is served, jobs are
 * staged: they build for the next reload and leave live scopes, session wakes and the published
 * generation alone. A request with `live` (an explicit reload) runs live at any time, including as
 * the rerun of a staged job.
 *
 * Native and MCP app builds are deferred until a request names them (a native client connected,
 * a session needs MCP widgets). From then on every job of this host builds them, so they stay current.
 *
 * ponytail: there is no fs.watch on `.po`, so a config edit syncs at the next checkpoint
 * (server start, admission, session open). Add a watcher if edits must apply sooner.
 */

/** Set on every background sync child to the pid of the host that started it. */
export const SYNC_PARENT_PID_ENV = 'PO_SYNC_PARENT_PID';
/** `PO_AUTO_SYNC=0` turns background sync off, for CI and the system test. */
export const AUTO_SYNC_ENV = 'PO_AUTO_SYNC';
const AUTO_SYNC_OFF = '0';
const ROOT_ENV = 'PO_ROOT';
const SYNC_ARGS = ['sync', '--json'] as const;
const GLOBAL_OPTION = '--global';
const SKIP_ARTIFACT_BUILDS_OPTION = '--skip-artifact-builds';
const DEFER_OPTIONS: Record<DeferredArtifact, string> = { native: '--defer-native', 'mcp-app': '--defer-mcp-app' };
const CLI_ENTRY_SEGMENTS = ['dist', 'bin', 'cli.mjs'] as const;

/** The host pid a sync child was started by, or undefined when this process is not one. */
export function syncParentPid(environment: Record<string, string | undefined>): number | undefined {
  const pid = Number(environment[SYNC_PARENT_PID_ENV]);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/**
 * The environment a sync child runs under, and the one a host compares root fingerprints
 * with: no harness state and no root of the host's own, so both resolve every root alike.
 */
export function syncEnvironment(environment: Record<string, string | undefined>): Record<string, string | undefined> {
  const scoped = { ...environment };
  for (const key of [ROOT_ENV, HARNESS_STATE_POINTER, ...Object.values(HARNESS_STATE_KEYS)]) delete scoped[key];
  return scoped;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The distinct reasons a job runs for, in arrival order. */
function describeReasons(reasons: readonly string[]): string {
  const unique = [...new Set(reasons)];
  return unique.length === 0 ? 'requested' : unique.join('; ');
}

function formatSeconds(milliseconds: number): string {
  return `${(milliseconds / 1000).toFixed(1)}s`;
}

/** Selectors named per reason before the rest are only counted. */
const FAILURE_SELECTOR_LIMIT = 5;

/** Why the last sync did not fully succeed, naming the packages behind each reason; undefined when it did. */
export function describeSyncFailure(report: Pick<SyncReport, 'errors' | 'roots'> | undefined): string | undefined {
  if (report === undefined) return undefined;
  const byReason = new Map<string, Set<string>>();
  for (const root of report.roots)
    for (const { selector, reason } of root.unsynced)
      byReason.set(reason, (byReason.get(reason) ?? new Set()).add(selector));
  const lines = [...report.errors];
  for (const [reason, selectors] of byReason) {
    const named = [...selectors].slice(0, FAILURE_SELECTOR_LIMIT).join(', ');
    const rest = selectors.size - FAILURE_SELECTOR_LIMIT;
    lines.push(`${named}${rest > 0 ? ` and ${String(rest)} more` : ''}: ${reason}`);
  }
  return lines.length === 0 ? undefined : `Last sync report: ${lines.join('; ')}`;
}

/** What one finished job did, passed to `onExit`. */
export interface BackgroundSyncJob {
  /** True when the job only staged builds: no wake barrier, and live scopes must not pick it up. */
  readonly staged: boolean;
  /** Deferred artifacts this job built for the first time, such as a native build a client asked for. */
  readonly newlyWanted: readonly DeferredArtifact[];
}

export interface BackgroundSyncOptions {
  files?: FileSystem;
  environment: Record<string, string | undefined>;
  onNotice: (message: string) => void;
  /** Reports each job's start, queued rerun, finish and duration through `onNotice`, for a server terminal. */
  announce?: boolean;
  /** Held by each live job from its start until its `onExit` settles. Staged jobs never take it. */
  beginPublication?: () => () => void;
  /** Held by each staged job from its start until its `onExit` settles. */
  beginStaged?: () => () => void;
  /** Runs after each job's child exits, before a merged rerun starts. */
  onExit?: (code: number | null, job: BackgroundSyncJob) => void | Promise<void>;
  recordTiming?: (event: { staged: boolean; childMs: number; onExitMs: number; success: boolean }) => Promise<void>;
  /** Lets the child outlive this process, for a terminal app that exits before sync finishes. */
  detached?: boolean;
  /**
   * The repository the child syncs from, without `--global`, so sync registers it as a workspace.
   * Without one the child runs with `--global` and registers nothing.
   */
  repoRoot?: string;
  /** Runs the child with `--skip-artifact-builds`: packages only, no web, native or MCP app build. */
  skipArtifactBuilds?: boolean;
  /** Whether this host already serves an earlier sync's artifact, so even its first job only stages. */
  hasSyncedArtifact?: () => boolean;
  /** Test seams. */
  spawn?: (command: string, args: readonly string[], options: CliBackgroundSpawnOptions) => CliBackgroundChildProcess;
  cliEntry?: string;
  parentPid?: number;
}

export interface BackgroundSyncRequestOptions {
  /** Runs the job live even after the first pickup, as an explicit reload must. */
  live?: boolean;
}

export interface BackgroundSync {
  /**
   * Starts a job, or merges into the rerun of the running one. False when background sync is off.
   * `artifacts` names deferred builds this and every later job should build.
   */
  request(
    reason: string,
    artifacts?: readonly DeferredArtifact[],
    options?: BackgroundSyncRequestOptions,
  ): Promise<boolean>;
  /** Suppress unrelated pointer notifications after a no-op probe without consuming the first live job. */
  markStartupChecked(): void;
  /** Counts a completed live pickup. */
  markPickedUp(): void;
  /** Whether startup settled, including a probe that needed no job. */
  readonly pickedUp: boolean;
  /** Whether a live job runs now. */
  readonly live: boolean;
  /** Whether a job runs or a rerun is queued. */
  readonly syncing: boolean;
  readonly pickupFailure?: string | undefined;
  /** Resolves once no job runs and none is queued. */
  idle(): Promise<void>;
}

/** Whether this host may start background sync: on unless `PO_AUTO_SYNC=0`, and never inside a sync child. */
export function autoSyncEnabled(environment: Record<string, string | undefined>): boolean {
  return environment[AUTO_SYNC_ENV] !== AUTO_SYNC_OFF && syncParentPid(environment) === undefined;
}

export function createBackgroundSync(options: BackgroundSyncOptions): BackgroundSync {
  const enabled = autoSyncEnabled(options.environment);
  const files = options.files ?? cliHost.files();
  let running = false;
  let pickupFailure: string | undefined;
  const wanted = new Set<DeferredArtifact>();
  // Deferred artifacts a successful job already built, so a later job reports only new ones.
  const delivered = new Set<DeferredArtifact>();
  let rerun = false;
  // Without a synced artifact to serve, every job stays live until one succeeds.
  let startupChecked = false;
  let pickedUp = false;
  // A queued request asked for a live job, so the next job runs live even after the first pickup.
  let liveQueued = false;
  let liveRunning = false;
  const waiters: (() => void)[] = [];
  const queued: string[] = [];
  const announce = (message: string): void => {
    if (options.announce === true) options.onNotice(message);
  };
  const settle = (): void => {
    if (running) return;
    for (const resolve of waiters.splice(0)) resolve();
  };
  const start = async (): Promise<boolean> => {
    pickupFailure = undefined;
    const reasons = queued.splice(0);
    const live = liveQueued || !(pickedUp || options.hasSyncedArtifact?.() === true);
    liveQueued = false;
    const newlyWanted = [...wanted].filter((artifact) => !delivered.has(artifact));
    // Each job holds its own barrier until its pickup settles, never across merged reruns.
    const release = (live ? options.beginPublication : options.beginStaged)?.();
    liveRunning = live;
    const abandon = (): false => {
      running = false;
      liveRunning = false;
      rerun = false;
      release?.();
      settle();
      return false;
    };
    const entry = options.cliEntry ?? cliHost.path.join(poPackageRoot(), ...CLI_ENTRY_SEGMENTS);
    let child: CliBackgroundChildProcess;
    try {
      if (!(await pathExists(files, entry, BACKGROUND_CONTEXT))) {
        options.onNotice(`Background sync is unavailable because '${entry}' is missing; run po sync.`);
        return abandon();
      }
      // On desktop the child inherits ELECTRON_RUN_AS_NODE, so the app binary runs it as node.
      const scope = options.repoRoot === undefined ? [GLOBAL_OPTION] : [];
      const skip = options.skipArtifactBuilds === true ? [SKIP_ARTIFACT_BUILDS_OPTION] : [];
      const defer = (Object.keys(DEFER_OPTIONS) as DeferredArtifact[])
        .filter((artifact) => !wanted.has(artifact))
        .map((artifact) => DEFER_OPTIONS[artifact]);
      if (!cliHost.execPath) throw new Error('Host executable is unavailable.');
      child = (options.spawn ?? cliHost.processControl.spawnBackground)(
        cliHost.execPath,
        [...(cliHost.hostProcess.execArgv ?? []), entry, ...SYNC_ARGS, ...scope, ...skip, ...defer],
        {
          ...(options.repoRoot === undefined ? {} : { cwd: options.repoRoot }),
          env: {
            ...syncEnvironment(options.environment),
            [SYNC_PARENT_PID_ENV]: String(options.parentPid ?? cliHost.hostProcess.pid),
          },
          stdio: 'ignore',
          detached: options.detached === true,
          windowsHide: true,
        },
      );
    } catch (error) {
      options.onNotice(`Background sync could not start: ${errorMessage(error)}`);
      return abandon();
    }
    running = true;
    const startedAt = performance.now();
    announce(
      live
        ? `Background sync started (${describeReasons(reasons)}). Session wakes wait until it is picked up.`
        : `Background sync started (${describeReasons(reasons)}). It stages new builds and leaves live sessions alone.`,
    );
    if (options.detached === true) child.unref();
    let finished = false;
    const finish = (code: number | null): void => {
      if (finished) return;
      finished = true;
      const exitedAt = performance.now();
      const elapsed = formatSeconds(exitedAt - startedAt);
      let success = false;
      if (code === SYNC_EXIT_OK)
        announce(
          live
            ? `Background sync finished in ${elapsed}; picking up the new builds.`
            : `Background sync staged new builds in ${elapsed}; reload to apply them.`,
        );
      else if (code === SYNC_EXIT_BUSY) announce(`Background sync stopped after ${elapsed}: another sync is running.`);
      else if (code !== null) options.onNotice(`Background sync exited with code ${String(code)} after ${elapsed}.`);
      void Promise.resolve()
        .then(async () => {
          await options.onExit?.(code, { staged: !live, newlyWanted });
          success = code === SYNC_EXIT_OK;
          if (code !== SYNC_EXIT_OK) return;
          for (const artifact of newlyWanted) delivered.add(artifact);
          if (!live) return;
          pickedUp = true;
          announce(`Background sync picked up (${formatSeconds(performance.now() - startedAt)} in total).`);
        })
        .catch((error: unknown) => {
          pickupFailure = `Picking up background sync failed: ${errorMessage(error)}`;
          options.onNotice(pickupFailure);
        })
        .finally(async () => {
          if (options.recordTiming) {
            const timing = {
              staged: !live,
              childMs: Math.round(exitedAt - startedAt),
              onExitMs: Math.round(performance.now() - exitedAt),
              success,
            };
            void Promise.resolve()
              .then(() => options.recordTiming?.(timing))
              .catch((error: unknown) => options.onNotice('Background sync telemetry failed: ' + errorMessage(error)));
          }
          running = false;
          liveRunning = false;
          try {
            if (rerun) {
              rerun = false;
              running = true;
              // Acquire the next job's barrier before waking readers of the old revision.
              await start();
            }
          } finally {
            release?.();
            settle();
          }
        });
    };
    child.once('error', (error) => {
      options.onNotice(`Background sync could not start: ${error.message}`);
      finish(null);
    });
    child.once('exit', (code) => finish(code));
    return true;
  };
  return {
    async request(reason, artifacts = [], requestOptions = {}): Promise<boolean> {
      if (!enabled) return false;
      for (const artifact of artifacts) wanted.add(artifact);
      queued.push(reason);
      if (requestOptions.live === true) liveQueued = true;
      if (running) {
        if (!rerun) announce(`Background sync will run again after the current pass (${reason}).`);
        rerun = true;
        return true;
      }
      running = true;
      return start();
    },
    markStartupChecked() {
      startupChecked = true;
    },
    markPickedUp() {
      pickedUp = true;
    },
    get pickedUp() {
      return startupChecked || pickedUp || options.hasSyncedArtifact?.() === true;
    },
    get live() {
      return liveRunning;
    },
    get pickupFailure() {
      return pickupFailure;
    },
    get syncing() {
      return running || rerun;
    },
    idle() {
      return cliHost.run(
        Effect.callback<void>((resume) => {
          const resolve = () => resume(Effect.void);
          waiters.push(resolve);
          settle();
          return Effect.sync(() => {
            const index = waiters.indexOf(resolve);
            if (index >= 0) waiters.splice(index, 1);
          });
        }),
      );
    },
  };
}

/**
 * Publishes a build only when the key it is given differs from the last one published, so a
 * sync that changed nothing republishes nothing. A key whose build cannot be read is skipped.
 */
export function createKeyedPickup<T>(
  read: (key: string) => T | undefined | Promise<T | undefined>,
  publish: (build: T, key: string) => void,
): (key: string | null | undefined) => Promise<'published' | 'unchanged' | 'missing'> {
  let current: string | undefined;
  return async (key) => {
    if (key === null || key === undefined || key === current) return 'unchanged';
    const build = await read(key);
    if (build === undefined) return 'missing';
    current = key;
    publish(build, key);
    return 'published';
  };
}

export interface SyncedBuildKeys {
  webKey: string | null | undefined;
  nativeKey: string | null | undefined;
}

export interface SyncedBuildKeysInput {
  pointer: SyncPointer | undefined;
  /** Whether this host's own Po install wrote `pointer`. */
  ownsPointer: boolean;
  /** The kinds this host already publishes. */
  published: { web: boolean; native: boolean };
  /** The keys this install derives the way sync does, each only when its build exists. */
  ownKeys: () => { webKey?: string; nativeKey?: string } | Promise<{ webKey?: string; nativeKey?: string }>;
  /** The newest web build in the Po home, whichever install made it. */
  newestWebKey: () => string | undefined | Promise<string | undefined>;
}

/**
 * The build keys a host publishes. Its own pointer names them. Before sync ever wrote one (the
 * first start after an upgrade), this install's derived keys, else the newest web build. A
 * pointer another Po install wrote is refused: what the host already publishes stays (an
 * undefined key changes nothing), and a kind it has not published yet takes only this
 * install's own build while its own sync runs, never the other install's.
 */
export async function syncedBuildKeys(input: SyncedBuildKeysInput): Promise<SyncedBuildKeys> {
  const { pointer, published } = input;
  if (input.ownsPointer && pointer !== undefined) return { webKey: pointer.webKey, nativeKey: pointer.nativeKey };
  if (pointer === undefined) {
    const own = await input.ownKeys();
    return { webKey: own.webKey ?? (await input.newestWebKey()), nativeKey: own.nativeKey };
  }
  if (published.web && published.native) return { webKey: undefined, nativeKey: undefined };
  const own = await input.ownKeys();
  return {
    webKey: published.web ? undefined : own.webKey,
    nativeKey: published.native ? undefined : own.nativeKey,
  };
}

export interface SyncCheckpointsInput {
  globalRoot: string;
  homeDirectory: string;
  environment: Record<string, string | undefined>;
  background: BackgroundSync;
  onNotice: (message: string) => void;
}

export interface RootSyncCheck {
  root: string;
  /** How the root is named in a warning, such as `Workspace 'po'`. */
  label: string;
  /** The selectors this host left out because they are not synced. */
  unsynced: readonly string[];
}

export interface RootSyncStatus {
  syncing: boolean;
  /** One line per unsynced selector: why sync could not prepare it, or that it is still syncing. */
  reasons: string[];
}

/**
 * The checkpoints a host runs when it admits a root or opens a session: request a background
 * job when the root changed since the last sync, and warn about what it opened without. Each
 * root's warning is emitted once until it changes.
 */
export function createSyncCheckpoints(input: SyncCheckpointsInput) {
  const fingerprintEnvironment = syncEnvironment(input.environment);
  const warned = new Map<string, string>();
  /** The state each root last requested a sync for: pointer generation, catalogue and selection. */
  const requested = new Map<string, string>();
  /** This host's install, compared with the one that wrote the pointer. */
  const host = async (): Promise<string> => syncHostIdentity(input.globalRoot, fingerprintEnvironment);
  /** The last foreign pointer (install and generation) this host warned about. */
  let warnedTakeover: string | undefined;
  /** Each root's selection fingerprint, kept until `invalidate`: resolving it composes every preset. */
  const fingerprints = new Map<string, string>();
  const fingerprintFor = async (root: string): Promise<string> => {
    let fingerprint = fingerprints.get(root);
    if (fingerprint === undefined) {
      fingerprint = await rootSelectionFingerprint(root, input.homeDirectory, fingerprintEnvironment);
      fingerprints.set(root, fingerprint);
    }
    return fingerprint;
  };
  /**
   * The root's state when it is stale (no pointer, a pointer another Po install wrote, a changed
   * catalogue, or a selection that differs from the pointer's), else undefined.
   *
   * A foreign pointer's state includes its generation, which every sync moves, so each takeover
   * of the shared runtime is one new stale state and gets one resync. That settles: the resync
   * writes this host's own pointer, which is never stale for being foreign.
   */
  const pointers = createRecoveryCache<SyncPointer | undefined>('in-flight');
  const readPointer = () => pointers.get(input.globalRoot, () => readSyncPointer(input.globalRoot));
  const readiness = createRecoveryCache<string | undefined>('in-flight');
  const staleState = async (root: string): Promise<string | undefined> => {
    const pointer = await readPointer();
    const own = pointer === undefined ? undefined : await host();
    const fingerprint = await fingerprintFor(root);
    const key = JSON.stringify([
      root,
      own,
      pointer?.host,
      pointer?.generation,
      pointer?.catalogueHash,
      pointer?.fingerprints?.[root],
      fingerprint,
    ]);
    return readiness.get(key, async () => {
      const catalogueHash = await packageCatalogHash(input.environment);
      if (pointer !== undefined && pointer.host !== own)
        return JSON.stringify(['host', pointer.host ?? null, pointer.generation, catalogueHash, fingerprint]);
      if (pointer?.catalogueHash === catalogueHash && pointer.fingerprints?.[root] === fingerprint) return undefined;
      return JSON.stringify([pointer?.generation ?? null, catalogueHash, fingerprint]);
    });
  };
  const stale = async (root: string): Promise<boolean> => (await staleState(root)) !== undefined;
  const admissions = createRecoveryCache<boolean>('in-flight');
  /**
   * Requests one sync per stale state of a root. A sync that ran and could not change the
   * pointer (it failed) is not requested again until the root, the catalogue or the pointer
   * moves, so a broken root never makes every checkpoint start another full sync.
   */
  const requestIfStale = async (check: RootSyncCheck): Promise<boolean> => {
    return admissions.get(check.root, async () => {
      const state = await staleState(check.root);
      if (state === undefined) return false;
      if (requested.get(check.root) === state) return true;
      if (!(await input.background.request(check.label + ' changed since the last sync'))) return false;
      requested.set(check.root, state);
      return true;
    });
  };
  /** The missing artifacts a sync was requested for, each with the pointer state it was missing under. */
  const requestedMissing = new Set<string>();
  const missingAdmissions = createRecoveryCache<boolean>('in-flight');
  /** Why the last attempt, or failing that the pointer, could not prepare each selector. */
  const failures = async (root: string): Promise<Map<string, string>> => {
    const reports = await Promise.all([readSyncLastAttempt(input.globalRoot), readPointer()]);
    const reasons = new Map<string, string>();
    for (const report of reports)
      for (const entry of report?.roots.find((candidate) => candidate.root === root)?.unsynced ?? [])
        if (!reasons.has(entry.selector)) reasons.set(entry.selector, entry.reason);
    return reasons;
  };
  return {
    stale,
    /** Forgets every root's fingerprint; the caller runs it when a root's selection may have moved. */
    invalidate: (): void => {
      fingerprints.clear();
      pointers.invalidateAll();
      readiness.invalidateAll();
      admissions.invalidateAll();
    },
    /**
     * Whether this host may publish the builds `pointer` names: only when its own Po install wrote
     * it. Every pointer another install writes (each sync moves its generation) is refused, and
     * gets one background sync of the global root and one warning, so this host keeps its previous
     * publication until its own sync replaces the pointer.
     */
    async ownsPointer(pointer: SyncPointer | undefined): Promise<boolean> {
      if (pointer === undefined) return false;
      const own = await host();
      if (pointer.host === own) return true;
      const foreign = pointer.host ?? 'an older Po';
      const resyncing = await requestIfStale({ root: input.globalRoot, label: 'The global scope', unsynced: [] });
      const takeover = JSON.stringify([foreign, pointer.generation]);
      if (warnedTakeover !== takeover) {
        warnedTakeover = takeover;
        input.onNotice(
          `Another Po install (${foreign}) replaced the shared packages; ${resyncing ? `resyncing with this install (${own})` : 'run po sync from this install to resync'}. Use one Po install so they stop replacing each other.`,
        );
      }
      return false;
    },
    /**
     * Requests one sync per missing artifact (such as an MCP app build key) and pointer state,
     * the same limit stale roots get: a sync that ran and still did not produce it is not
     * requested again until the pointer or the catalogue moves.
     */
    async requestMissing(artifact: string, reason: string, artifacts?: readonly DeferredArtifact[]): Promise<boolean> {
      let owner = false;
      const accepted = await missingAdmissions.get(artifact, async () => {
        owner = true;
        const pointer = await readPointer();
        const state = JSON.stringify([
          artifact,
          pointer?.generation ?? null,
          await packageCatalogHash(input.environment),
        ]);
        if (requestedMissing.has(state) || !(await input.background.request(reason, artifacts))) return false;
        requestedMissing.add(state);
        return true;
      });
      return owner && accepted;
    },
    /** Requests a job when `request` allows and the root is stale, then warns about `unsynced`. */
    async check(check: RootSyncCheck, request = true): Promise<RootSyncStatus> {
      if (request) await requestIfStale(check);
      const syncing = input.background.syncing;
      if (check.unsynced.length === 0) {
        warned.delete(check.root);
        return { syncing, reasons: [] };
      }
      const known = await failures(check.root);
      const count = check.unsynced.length;
      const noun = count === 1 ? 'extension' : 'extensions';
      const reasons = check.unsynced.map((selector) => {
        const reason = known.get(selector);
        if (syncing || reason === undefined) return `${selector} is not synced yet`;
        return `Sync could not prepare ${selector}: ${reason}.`;
      });
      const message = syncing
        ? `${check.label} opened without ${String(count)} ${noun} that ${count === 1 ? 'is' : 'are'} still syncing: ${check.unsynced.join(', ')}. ${count === 1 ? 'It loads' : 'They load'} when sync finishes.`
        : check.unsynced.every((selector) => known.has(selector))
          ? reasons.join(' ')
          : `${check.label} opened without ${String(count)} ${noun} that ${count === 1 ? 'is' : 'are'} not synced: ${check.unsynced.join(', ')}. Run po sync to prepare them.`;
      if (warned.get(check.root) !== message) {
        warned.set(check.root, message);
        input.onNotice(message);
      }
      return { syncing, reasons };
    },
  };
}

const DEFAULT_NATIVE_BUILD_COOLDOWN_MS = 15_000;

/**
 * Coalesces deferred native-build requests with a bounded cooldown so a failed or skipped first
 * background sync can be retried on a later native client request without restarting the server.
 */
export function createDeferredNativeBuildRequester(input: {
  background: Pick<BackgroundSync, 'request' | 'syncing'>;
  hasNativePublication: () => boolean;
  /** True when the published native build was carried over from an earlier sync and may be stale. */
  isNativeDeferred?: () => boolean;
  cooldownMs?: number;
  now?: () => number;
}) {
  const cooldownMs = input.cooldownMs ?? DEFAULT_NATIVE_BUILD_COOLDOWN_MS;
  const now = input.now ?? Date.now;
  let inFlight = false;
  let lastRequestAt = -Infinity;
  return {
    onExit() {
      inFlight = false;
    },
    async request(): Promise<boolean> {
      if (input.hasNativePublication() && !(input.isNativeDeferred?.() ?? false)) return false;
      const timestamp = now();
      if (inFlight || timestamp - lastRequestAt < cooldownMs) return false;
      inFlight = true;
      lastRequestAt = timestamp;
      let started = false;
      try {
        started = await input.background.request('a native client connected', ['native']);
        return started;
      } finally {
        if (!started || !input.background.syncing) inFlight = false;
      }
    },
  };
}

const DEFAULT_DEFERRED_ARTIFACTS = Object.keys(DEFER_OPTIONS) as DeferredArtifact[];

export interface StartupSyncRequestOptions {
  globalRoot: string;
  homeDirectory: string;
  environment: Record<string, string | undefined>;
  background: Pick<BackgroundSync, 'request' | 'syncing'> & Partial<Pick<BackgroundSync, 'markStartupChecked'>>;
  isCancelled?: () => boolean;
  skipArtifactBuilds?: boolean;
  repoRoot?: string;
  onDecision?: (decision: SyncCurrentDecision) => void;
  /** Receives the notice that local package sources changed without starting a sync. */
  onNotice?: (message: string) => void;
  /** Test seam. */
  checkNeeded?: (options: SyncCurrentOptions) => Promise<SyncCurrentDecision>;
}

/** Signature parts a local source edit moves on its own: the build stamps, and the web key scanned from sources. */
const LOCAL_SOURCE_PARTS: ReadonlySet<string> = new Set(['local package builds', 'web build status']);
const LOCAL_BUILDS_PART = 'local package builds';
export const LOCAL_SOURCES_CHANGED_NOTICE =
  'Local package sources changed since the last sync; run po sync or reload to rebuild.';

/** Whether only local package sources moved since the last sync, which a startup sync must not rebuild. */
function onlyLocalSourcesChanged(decision: SyncCurrentDecision): boolean {
  const changed = decision.changed;
  return (
    decision.needed &&
    changed !== undefined &&
    changed.includes(LOCAL_BUILDS_PART) &&
    changed.every((part) => LOCAL_SOURCE_PARTS.has(part))
  );
}

/**
 * Checks in-process whether the server's startup `po sync` fallback would do real work before
 * spawning a child process. Fails open to requesting background sync on any probe error, and
 * rechecks cancellation and active sync state after the async probe finishes.
 *
 * Edited local package sources alone start no sync: they rebuild on `po sync` or a reload. When
 * the probe skips a sync, the first real job still checks live scopes for changed fingerprints.
 */
export async function requestStartupSyncIfNeeded(options: StartupSyncRequestOptions): Promise<boolean> {
  if (!autoSyncEnabled(options.environment)) {
    options.onDecision?.({ needed: false, reason: 'auto-sync disabled' });
    return false;
  }
  if (options.isCancelled?.() === true || options.background.syncing) return false;
  const probeOptions = backgroundProbe(options);
  let decision: SyncCurrentDecision;
  try {
    decision = await (options.checkNeeded ?? checkSyncNeeded)(probeOptions);
  } catch (error) {
    decision = { needed: true, reason: `probe failed: ${errorMessage(error)}` };
  }
  if (options.isCancelled?.() === true || options.background.syncing) return false;
  options.onDecision?.(decision);
  if (onlyLocalSourcesChanged(decision)) {
    options.onNotice?.(LOCAL_SOURCES_CHANGED_NOTICE);
    options.background.markStartupChecked?.();
    return false;
  }
  if (!decision.needed) {
    options.background.markStartupChecked?.();
    return false;
  }
  return options.background.request('server start');
}

function backgroundProbe(options: StartupSyncRequestOptions): SyncCurrentOptions {
  return {
    homeDirectory: options.homeDirectory,
    environment: syncEnvironment(options.environment),
    globalRoot: options.globalRoot,
    origin: 'background',
    ...(options.repoRoot === undefined ? {} : { repoRoot: options.repoRoot }),
    ...(options.skipArtifactBuilds === true
      ? { skipArtifactBuilds: true }
      : { deferArtifacts: DEFAULT_DEFERRED_ARTIFACTS }),
  };
}

interface ReloadPreparation extends StartupSyncRequestOptions {
  background: BackgroundSync;
  webIssue: () => Promise<string | undefined>;
  timeoutMs?: number;
}

/** A background fast exit tolerates partial roots. Explicit reload must not load one of them. */
async function packageIssue(options: SyncCurrentOptions, roots: readonly string[]): Promise<string | undefined> {
  const { homeDirectory, environment, globalRoot } = options;
  const pointer = await readSyncPointer(globalRoot);
  for (const root of roots) {
    const report = pointer?.roots.find((entry) => entry.root === root);
    // Named checkouts deliberately omit workspace roots from global sync. Still verify
    // their actual selections, trust and stamps below, without registering them.
    if (!report && (root === globalRoot || environment.PO_CHECKOUT_PACKAGES === undefined))
      return `no sync result for ${root}`;
    if (report?.unsynced.length) return report.unsynced.map((item) => `${item.selector}: ${item.reason}`).join('; ');
    if (report && report.status !== 'ok') return `sync ${report.status} for ${root}`;
    const unresolved = unsyncedSelectors(
      await rootCompositions({ root, homeDirectory, environment, tolerateUnsynced: true }),
    );
    if (unresolved.length) return `unresolved packages: ${unresolved.join(', ')}`;
  }
  const builds = await selectedBuildReadiness(roots, homeDirectory, environment);
  return builds.refused[0] ?? builds.stale[0];
}

/** Read-only drift: whether the synced builds of these roots lag their sources, and why. */
export interface SyncDrift {
  readonly syncNeeded: boolean;
  readonly reason?: string;
}

/**
 * Share the job, not its verdict: each caller must verify its own scope after pickup. The returned preparation also
 * offers the split operations: `probe` reads drift without spawning `po sync`, and `sync` runs one explicit sync and
 * waits for its pickup.
 */
export function createReloadPreparation(options: ReloadPreparation) {
  const background = options.background;
  const probe = backgroundProbe(options);
  let job: Promise<void> | undefined;
  let completed = 0;
  const waitForPickup = async () => {
    await background.idle();
    if (background.pickupFailure) throw new Error(background.pickupFailure);
  };
  const run = async () => {
    // An explicit reload always runs live, even as the rerun of a staged job.
    if (!(await background.request('explicit package reload', undefined, { live: true })))
      throw new Error('background sync could not start');
    await waitForPickup();
  };
  const issue = async (roots: string[]) => {
    const decision = await (options.checkNeeded ?? checkSyncNeeded)(probe);
    if (decision.needed) return decision.reason;
    const packages = await packageIssue(probe, roots);
    return packages ?? (options.skipArtifactBuilds ? undefined : await options.webIssue());
  };
  /** Never spawns anything: a reload reports drift instead of syncing. */
  const probeDrift = async (roots: string[]): Promise<SyncDrift> => {
    const reason = await issue(roots);
    return reason === undefined ? { syncNeeded: false } : { syncNeeded: true, reason };
  };
  /** One explicit sync of the given roots; the caller decides what the staged builds mean for live scopes. */
  const sync = async (): Promise<void> => {
    if (!autoSyncEnabled(options.environment)) throw new Error('automatic sync is disabled on this host; run po sync');
    if (job) await job;
    job = run().finally(() => {
      completed++;
      job = undefined;
    });
    await job;
  };
  const prepare = async (roots: string[], validate: () => void): Promise<void> => {
    let expired = false;
    const check = () => {
      if (expired || options.isCancelled?.()) throw new Error('reload cancelled');
      validate();
    };
    const prepare = async () => {
      const before = completed;
      for (;;) {
        check();
        if (job) await job;
        else if (background.syncing) await waitForPickup();
        check();
        const revision = completed;
        const reason = await issue(roots);
        check();
        if (revision !== completed || job || background.syncing) continue;
        if (!reason) return;
        if (completed !== before) {
          const attempt = await readSyncLastAttempt(probe.globalRoot);
          throw new Error(attempt?.status === 'failed' && attempt.errors.length ? attempt.errors.join('; ') : reason);
        }
        if (!autoSyncEnabled(options.environment)) throw new Error(`automatic sync disabled: ${reason}`);
        job = run().finally(() => {
          completed++;
          job = undefined;
        });
        await job;
      }
    };
    const outcome = await cliHost.run(
      Effect.tryPromise({
        try: () => prepare(),
        catch: (cause) => new ReloadPreparationFailure({ cause }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: options.timeoutMs ?? 300_000,
          orElse: () =>
            Effect.suspend(() => {
              expired = true;
              return Effect.fail(
                new ReloadPreparationTimeoutFailure({ message: 'timed out waiting for sync and pickup' }),
              );
            }),
        }),
        Effect.result,
      ),
    );
    if (Result.isFailure(outcome)) {
      const error =
        outcome.failure._tag === 'ReloadPreparationTimeoutFailure'
          ? new Error(outcome.failure.message)
          : outcome.failure.cause;
      throw new Error(
        `Package reload blocked: ${errorMessage(error)}. Check po sync --check, resolve the issue and run po sync before retrying.`,
        { cause: error },
      );
    }
  };
  operations.set(prepare, { probe: probeDrift, sync });
  return prepare;
}

const operations = new WeakMap<
  (roots: string[], validate: () => void) => Promise<void>,
  { readonly probe: (roots: string[]) => Promise<SyncDrift>; readonly sync: () => Promise<void> }
>();

/**
 * The split operations of one reload preparation: `probe` reads drift without spawning `po sync`; `sync` runs one
 * explicit sync and waits for its pickup. They share the preparation's job, so a sync and a reload never overlap.
 */
export function syncOperations(prepare: (roots: string[], validate: () => void) => Promise<void>) {
  // A preparation built elsewhere (a test double) reports no drift and offers no sync of its own.
  return (
    operations.get(prepare) ?? {
      probe: async (): Promise<SyncDrift> => ({ syncNeeded: false }),
      sync: async (): Promise<void> => {
        throw new Error('This host offers no explicit sync; run po sync.');
      },
    }
  );
}
