import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';

import {
  EMPTY_SESSION_GRACE_MS,
  LOG_DIR_NAME,
  LOG_EXTENSION,
  RAW_SUFFIX,
  ROTATED_SUFFIX,
  STATE_DIR_NAME,
  STATE_EXTENSION,
  STORE_DIR_NAME,
} from '../../constants/runnerPaths';
import { PO_SESSION_TEMP_DIR_ENV } from '../../constants/session';
import { getMaxCompletedRunners } from '../runnerConfig';
import type { RunnerEffects } from '../runnerEffects';
import { emitRunnerWarning, requireRunnerHostPlatform, runExecFile, type RunnerHostPlatform } from '../runnerPlatform';
import { inheritedSessionId } from '../session';
import type { IRunnerPaths, LogSweepResult } from './type';

const IGNORED_EMPTY_DIR_REMOVE_CODES = new Set(['ENOENT', 'not_found', 'ENOTEMPTY', 'EEXIST', 'EBUSY']);

async function removeEmptyStoreDirectoryIfSupported(storeDirectory: string, host: RunnerHostPlatform): Promise<void> {
  const artifactFiles = host.hostRuntime.artifactFiles ?? host.fs.artifactFiles;
  if (!artifactFiles?.rmdir) return;
  try {
    await artifactFiles.rmdir(storeDirectory);
  } catch (error) {
    const code = (error as { code?: string } | undefined)?.code;
    if (code !== undefined && IGNORED_EMPTY_DIR_REMOVE_CODES.has(code)) return;
    throw error;
  }
}

// Asynchronous: the server hosts every session, and a git call blocks its event loop for tens of ms.
async function git(
  args: string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  host: RunnerHostPlatform,
  effects?: RunnerEffects,
): Promise<string | undefined> {
  const spawnExtended = host.hostRuntime.spawnExtendedProcess;
  if (!spawnExtended) return undefined;
  try {
    const result = await runExecFile(spawnExtended, 'git', args, { cwd, env, effects });
    if (result.returnCode !== 0) return undefined;
    const trimmed = result.stdout.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch (error) {
    emitRunnerWarning(
      host,
      `Git command failed while resolving runner paths (${error instanceof Error ? error.name : 'unknown'}).`,
    );
    return undefined;
  }
}

async function realPath(target: string, host: RunnerHostPlatform): Promise<string> {
  const resolved = await host.fs.canonicalPath(target, BACKGROUND_CONTEXT);
  return resolved.ok ? resolved.value : target;
}

async function statMtimeMs(target: string, host: RunnerHostPlatform): Promise<number> {
  const info = host.fs.statInfo
    ? await host.fs.statInfo(target, BACKGROUND_CONTEXT)
    : await host.fs.fileInfo(target, BACKGROUND_CONTEXT);
  return getOrThrow(info).mtimeMs;
}

/**
 * Newest mtime anywhere one level inside the session, falling back to the
 * directory itself. A session still being written to therefore always looks
 * recent, whatever state its individual records are in.
 */
async function newestEntryTimeAsync(directory: string, host: RunnerHostPlatform): Promise<number> {
  let newest = await statMtimeMs(directory, host);
  for (const entry of getOrThrow(await host.fs.listDir(directory, BACKGROUND_CONTEXT))) {
    newest = Math.max(newest, await statMtimeMs(entry.path, host));
    if (entry.kind !== 'directory') continue;
    for (const child of getOrThrow(await host.fs.listDir(entry.path, BACKGROUND_CONTEXT))) {
      newest = Math.max(newest, await statMtimeMs(child.path, host));
    }
  }
  return newest;
}

/**
 * Whether any run in this session names a pi process that is still running.
 *
 * One live record is enough: records are only ever written by their owner, so a
 * live host pid means the session is still in use however old its files look.
 */
async function ownerAliveAsync(stateDirectory: string, host: RunnerHostPlatform): Promise<boolean> {
  const listed = await host.fs.listDir(stateDirectory, BACKGROUND_CONTEXT);
  if (!listed.ok) return false;

  for (const entry of listed.value) {
    if (!entry.name.endsWith(STATE_EXTENSION)) continue;
    const read = await host.fs.readTextFile(entry.path, BACKGROUND_CONTEXT);
    if (!read.ok) continue;
    try {
      const value: unknown = JSON.parse(read.value);
      const hostPid = (value as { hostPid?: unknown }).hostPid;
      if (typeof hostPid !== 'number') continue;
      if (host.hostProcess.isProcessAlive?.(hostPid)) return true;
    } catch (error) {
      // An unreadable record and a dead pid mean the same thing here: no claim.
      emitRunnerWarning(
        host,
        `Ignoring unreadable runner state record (${error instanceof Error ? error.name : 'unknown'}).`,
      );
    }
  }
  return false;
}

function completedAt(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as { state?: unknown; exit?: { finishedAt?: unknown } };
  if (record.state !== 'completed' || typeof record.exit?.finishedAt !== 'string') return undefined;
  const timestamp = Date.parse(record.exit.finishedAt);
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

interface CompletedRecord {
  readonly id: string;
  readonly statePath: string;
  readonly finishedAt: number;
}

/**
 * Completed records a sweep may delete: everything past the TTL, and everything
 * beyond the newest `keep`.
 */
function expiredCompletedRecords(
  records: readonly CompletedRecord[],
  ttlMs: number,
  now: number,
  keep: number,
): CompletedRecord[] {
  return [...records]
    .sort((left, right) => right.finishedAt - left.finishedAt)
    .filter((record, index) => index >= keep || now - record.finishedAt > ttlMs);
}

/**
 * Whether the directory holds no files at all, only empty subdirectories.
 */
async function isEmptySessionAsync(directory: string, host: RunnerHostPlatform): Promise<boolean> {
  for (const entry of getOrThrow(await host.fs.listDir(directory, BACKGROUND_CONTEXT))) {
    if (entry.kind !== 'directory') return false;
    if (getOrThrow(await host.fs.listDir(entry.path, BACKGROUND_CONTEXT)).length > 0) return false;
  }
  return true;
}

/**
 * The root this session's runner state lives under: `<PO_SESSION_TEMP_DIR>/po-runner/<session id>/{runs,logs}`. A reader in
 * another process, such as the cockpit hub, resolves the same root from its
 * own environment. There is no durable or global temporary directory fallback.
 */
export function resolveRunnerStoreDirectory(
  env: Readonly<Record<string, string | undefined>>,
  platform?: RunnerHostPlatform,
): string {
  const host = requireRunnerHostPlatform(platform, 'resolveRunnerStoreDirectory');
  const temporaryDirectory = env[PO_SESSION_TEMP_DIR_ENV];
  if (!temporaryDirectory || !host.path.isAbsolute(temporaryDirectory)) {
    throw new Error('A host-admitted PO_SESSION_TEMP_DIR is required for po-runner storage');
  }
  return host.path.join(temporaryDirectory, STORE_DIR_NAME);
}

/** Temporary metadata directory for one session. Used by APIs and history reads, not live transport. */
export function runnerStateDirFor(storeDir: string, sessionId: string, platform?: RunnerHostPlatform): string {
  const host = requireRunnerHostPlatform(platform, 'runnerStateDirFor');
  return host.path.join(storeDir, sessionId, STATE_DIR_NAME);
}

/** Runner storage inside the host-admitted session temporary directory. */
export class RunnerPaths implements IRunnerPaths {
  private adoptedSessionId: string | undefined;
  private repository: Promise<string> | undefined;

  constructor(
    private readonly cwd?: string,
    private readonly env: Readonly<Record<string, string | undefined>> = {},
    private readonly platform?: RunnerHostPlatform,
    private readonly effects?: RunnerEffects,
  ) {}

  private host(): RunnerHostPlatform {
    return requireRunnerHostPlatform(this.platform, 'RunnerPaths');
  }

  repositoryPath(): Promise<string> {
    const host = this.host();
    const cwd = this.cwd ?? host.hostProcess.cwd();
    this.repository ??= git(['rev-parse', '--show-toplevel'], cwd, this.env, host, this.effects).then((root) =>
      realPath(root ?? cwd, host),
    );
    return this.repository;
  }

  setSessionId(sessionId: string): void {
    const trimmed = sessionId.trim();
    if (!trimmed) throw new Error('po-runner session id cannot be blank');
    if (!/^[a-zA-Z0-9_-]+$/u.test(trimmed)) throw new Error('Invalid runner session identity');
    this.adoptedSessionId = trimmed;
  }

  logDirectory(sessionId?: string): string {
    return this.host().path.join(this.sessionDirectory(sessionId), LOG_DIR_NAME);
  }

  stateDirectory(sessionId?: string): string {
    return this.host().path.join(this.sessionDirectory(sessionId), STATE_DIR_NAME);
  }

  logPathFor(id: string, sessionId?: string): string {
    return this.host().path.join(this.logDirectory(sessionId), `${id}${LOG_EXTENSION}`);
  }

  rotatedLogPathFor(id: string, sessionId?: string): string {
    return `${this.logPathFor(id, sessionId)}${ROTATED_SUFFIX}`;
  }

  rawLogPathFor(id: string, sessionId?: string): string {
    return `${this.logPathFor(id, sessionId)}${RAW_SUFFIX}`;
  }

  statePathFor(id: string, sessionId?: string): string {
    return this.host().path.join(this.stateDirectory(sessionId), `${id}${STATE_EXTENSION}`);
  }

  async ensureDirectories(sessionId?: string): Promise<void> {
    const host = this.host();
    // Owner-only, as po-core requires of the session temp tree; a wider parent it created would make session removal refuse it.
    getOrThrow(
      await host.fs.createDir(this.logDirectory(sessionId), { recursive: true, mode: 0o700 }, BACKGROUND_CONTEXT),
    );
    getOrThrow(
      await host.fs.createDir(this.stateDirectory(sessionId), { recursive: true, mode: 0o700 }, BACKGROUND_CONTEXT),
    );
  }

  async sweepHistory(
    ttlMs: number,
    now: number = Date.now(),
    live: ReadonlySet<string> = this.liveSessions(),
  ): Promise<LogSweepResult> {
    const host = this.host();
    const result: LogSweepResult = { removed: [], errors: [] };
    const root = this.storeDirectory();
    const listed = await host.fs.listDir(root, BACKGROUND_CONTEXT);
    if (!listed.ok) {
      if (listed.error.code === 'not_found') return result;
      result.errors.push(`Could not read runner history directory ${root}: ${listed.error.message}`);
      return result;
    }

    for (const entry of listed.value) {
      if (live.has(entry.name)) {
        await this.sweepActiveSessionAsync(entry.name, ttlMs, now, result);
        continue;
      }
      await this.sweepSessionDirectoryAsync(entry.path, ttlMs, now, result);
    }
    return result;
  }

  sweepHistoryAsync(ttlMs: number, now?: number, live?: ReadonlySet<string>): Promise<LogSweepResult> {
    return this.sweepHistory(ttlMs, now, live);
  }

  /** The live session, if one is known, so a sweep never deletes underneath itself. */
  private liveSessions(): ReadonlySet<string> {
    try {
      return new Set([this.sessionId()]);
    } catch {
      // A CLI invocation outside a session still sweeps; it just has nothing to spare.
      return new Set();
    }
  }

  private async sweepActiveSessionAsync(
    sessionId: string,
    ttlMs: number,
    now: number,
    result: LogSweepResult,
  ): Promise<void> {
    await this.sweepStateDirectoryAsync(this.stateDirectory(sessionId), sessionId, ttlMs, now, result);
  }

  /** Removes a session's whole directory once its newest entry is past the TTL. */
  private async sweepSessionDirectoryAsync(
    directory: string,
    ttlMs: number,
    now: number,
    result: LogSweepResult,
  ): Promise<void> {
    const host = this.host();
    try {
      const newest = await newestEntryTimeAsync(directory, host);
      if (now - newest > EMPTY_SESSION_GRACE_MS && (await isEmptySessionAsync(directory, host))) {
        getOrThrow(await host.fs.remove(directory, { recursive: true, force: true }, BACKGROUND_CONTEXT));
        result.removed.push(directory);
        return;
      }
      if (now - newest <= ttlMs) return;
      if (await ownerAliveAsync(host.path.join(directory, STATE_DIR_NAME), host)) return;
      getOrThrow(await host.fs.remove(directory, { recursive: true, force: true }, BACKGROUND_CONTEXT));
      result.removed.push(directory);
    } catch (error) {
      if ((error as { code?: string }).code !== 'not_found' && (error as { code?: string }).code !== 'ENOENT') {
        result.errors.push(`Could not sweep runner session ${directory}: ${String(error)}`);
      }
    }
  }

  private sessionId(explicit?: string): string {
    const sessionId = explicit?.trim() || this.adoptedSessionId || inheritedSessionId(this.env);
    if (!sessionId) throw new Error('PO_SESSION_ID is required for po-runner storage');
    if (!/^[a-zA-Z0-9_-]+$/u.test(sessionId)) throw new Error('Invalid runner session identity');
    return sessionId;
  }

  storeDirectory(): string {
    return resolveRunnerStoreDirectory(this.env, this.platform);
  }

  /** Delete only this session's runner subtree, never its other temporary output. */
  async removeSessionFiles(sessionId?: string, generation?: string): Promise<void> {
    const host = this.host();
    const localFiles = host.hostRuntime.localFiles;
    if (!localFiles?.detachOwnedDirectorySync) {
      throw new Error('RunnerPaths.removeSessionFiles requires hostRuntime.localFiles.detachOwnedDirectorySync.');
    }
    const directory = this.sessionDirectory(sessionId);
    if (generation !== undefined && !/^[a-zA-Z0-9_-]+$/u.test(generation)) {
      throw new Error('Invalid runner cleanup generation');
    }
    const ownerFile = host.path.join(directory, STATE_DIR_NAME, '.owner');
    const detached = localFiles.detachOwnedDirectorySync(this.storeDirectory(), directory, ownerFile, generation);
    if (detached === undefined) return;
    getOrThrow(await host.fs.remove(detached, { recursive: true, force: true }, BACKGROUND_CONTEXT));
    await removeEmptyStoreDirectoryIfSupported(this.storeDirectory(), host);
  }

  private sessionDirectory(sessionId?: string): string {
    return this.host().path.join(this.storeDirectory(), this.sessionId(sessionId));
  }

  private async sweepStateDirectoryAsync(
    directory: string,
    sessionId: string,
    ttlMs: number,
    now: number,
    result: LogSweepResult,
  ): Promise<void> {
    const host = this.host();
    const listed = await host.fs.listDir(directory, BACKGROUND_CONTEXT);
    if (!listed.ok) {
      if (listed.error.code !== 'not_found') {
        result.errors.push(`Could not read runner state directory ${directory}: ${listed.error.message}`);
      }
      return;
    }

    const completed: CompletedRecord[] = [];
    for (const entry of listed.value) {
      if (!entry.name.endsWith(STATE_EXTENSION)) continue;
      const statePath = entry.path;
      const read = await host.fs.readTextFile(statePath, BACKGROUND_CONTEXT);
      if (!read.ok) {
        result.errors.push(`Could not sweep runner metadata ${statePath}: ${read.error.message}`);
        continue;
      }
      try {
        const value: unknown = JSON.parse(read.value);
        const finishedAt = completedAt(value);
        if (finishedAt === undefined) continue;
        completed.push({ id: entry.name.slice(0, -STATE_EXTENSION.length), statePath, finishedAt });
      } catch (error) {
        result.errors.push(`Could not sweep runner metadata ${statePath}: ${String(error)}`);
      }
    }

    for (const record of expiredCompletedRecords(completed, ttlMs, now, getMaxCompletedRunners(this.env))) {
      await this.removeHistoryFilesAsync(sessionId, record.id, record.statePath, result);
    }
  }

  private async removeHistoryFilesAsync(
    sessionId: string,
    id: string,
    statePath: string,
    result: LogSweepResult,
  ): Promise<void> {
    const host = this.host();
    const candidates = [
      statePath,
      `${statePath}.stop`,
      host.path.join(host.path.dirname(statePath), `${id}.log.done`),
      this.logPathFor(id, sessionId),
      this.rotatedLogPathFor(id, sessionId),
      this.rawLogPathFor(id, sessionId),
    ];
    for (const candidate of candidates) {
      const removed = await host.fs.remove(candidate, { recursive: false }, BACKGROUND_CONTEXT);
      if (removed.ok) {
        result.removed.push(candidate);
      } else if (removed.error.code !== 'not_found') {
        result.errors.push(`Could not remove runner history ${candidate}: ${removed.error.message}`);
      }
    }
  }
}
