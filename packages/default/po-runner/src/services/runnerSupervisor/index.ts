import {
  BACKGROUND_CONTEXT,
  getOrThrow,
  type PoFileWatchLease,
  type PoFileWatchService,
} from '@agimon-ai/po-core/platform';
import { Effect, Exit, Fiber, FiberMap, Option, Scope } from 'effect';

import { LIVENESS_POLL_MS } from '../../constants/launcher';
import type { RunnerBoundaryFailure } from '../../dataTypes/runnerBoundaryFailure';
import { rethrowRunnerCause, runnerErrorFailure } from '../../models/runnerBoundaryFailure';
import type { IProcessControl } from '../../types/processControl';
import type { ExitResult } from '../../types/spawner';
import { NodeProcessControl, type ProcessControlHost } from '../processControl';
import type { RunnerEffects } from '../runnerEffects';
import { emitRunnerWarning, requireRunnerHostPlatform, type RunnerHostPlatform } from '../runnerPlatform';
/** What a supervisor needs to run one command. */
export interface CommandSpec {
  command: string;
  cwd: string;
  env: Record<string, string>;
  /** Close only this command's mux session after owner loss. */
  ownerLostCleanup?: string[];
}

/** Exit status the supervisor records once its command is gone. */
export type ExitMetadata = ExitResult;

/** Sidecars a supervised run reads and writes beside its log. */
export interface SupervisorPaths {
  spec: string;
  gate: string;
  exit: string;
  logDone: string;
}

/**
 * Settings that make a terminal safe for a caller with no keyboard.
 *
 * Commands run inside an rmux pane, so their stdout is a real tty. Git and
 * friends take that as permission to open a pager, and `less` then waits at
 * `(END)` for a keypress nobody is there to send, so the run hangs until its
 * timeout. The same tty invites credential prompts, which hang the same way.
 * A conventional piped stdout disables both automatically; a pane has to be
 * told. A command that genuinely wants a pager can still ask for one, as in
 * `git -c core.pager=less log`.
 */
export const NO_TERMINAL_INPUT_ENV = {
  GIT_PAGER: 'cat',
  PAGER: 'cat',
  GIT_TERMINAL_PROMPT: '0',
};

const SPEC_MODE = 0o600;
export function supervisorPaths(directory: string, id: string, platform?: RunnerHostPlatform): SupervisorPaths {
  const host = requireRunnerHostPlatform(platform, 'supervisorPaths');
  return {
    spec: host.path.join(directory, `${id}.command.json`),
    gate: host.path.join(directory, `${id}.gate`),
    exit: host.path.join(directory, `${id}.exit.json`),
    logDone: host.path.join(directory, `${id}.log.done`),
  };
}

export async function writeCommandSpec(
  target: string,
  spec: CommandSpec,
  platform?: RunnerHostPlatform,
): Promise<void> {
  const host = requireRunnerHostPlatform(platform, 'writeCommandSpec');
  const payload = `${JSON.stringify(spec)}\n`;
  if (host.fs.writeFileWithOptions) {
    getOrThrow(await host.fs.writeFileWithOptions(target, payload, { mode: SPEC_MODE }, BACKGROUND_CONTEXT));
  } else {
    getOrThrow(await host.fs.writeFile(target, payload, BACKGROUND_CONTEXT));
    if (host.fs.setMode) getOrThrow(await host.fs.setMode(target, SPEC_MODE, BACKGROUND_CONTEXT));
  }
}

export async function readExitMetadata(
  target: string,
  platform?: RunnerHostPlatform,
): Promise<ExitMetadata | undefined> {
  const host = requireRunnerHostPlatform(platform, 'readExitMetadata');
  const read = await host.fs.readTextFile(target, BACKGROUND_CONTEXT);
  if (!read.ok) {
    if (read.error.code !== 'not_found') {
      emitRunnerWarning(host, `Could not read runner exit metadata ${target}: ${read.error.message}`);
    }
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(read.value);
    if (typeof value !== 'object' || value === null) return undefined;
    const metadata = value as Partial<ExitMetadata>;
    const { code, signal } = metadata;
    if (code !== null && !Number.isInteger(code)) return undefined;
    if (signal !== null && typeof signal !== 'string') return undefined;
    return {
      code: code ?? null,
      signal,
      ...(metadata.reason === 'stopped' ? { reason: metadata.reason } : {}),
      ...(metadata.terminationReason === 'owner_lost' ? { terminationReason: metadata.terminationReason } : {}),
      ...(typeof metadata.stopReason === 'string' ? { stopReason: metadata.stopReason } : {}),
    };
  } catch (error) {
    emitRunnerWarning(host, `Could not read runner exit metadata ${target}: ${String(error)}`);
    return undefined;
  }
}

export async function cleanupSupervisorFiles(
  paths: SupervisorPaths,
  options?: { clearSeal: boolean },
  platform?: RunnerHostPlatform,
): Promise<void> {
  const host = requireRunnerHostPlatform(platform, 'cleanupSupervisorFiles');
  const { spec, gate, exit, logDone } = paths;
  for (const target of [spec, gate, exit, ...(options?.clearSeal ? [logDone] : [])]) {
    const removed = await host.fs.remove(target, { force: true }, BACKGROUND_CONTEXT);
    if (!removed.ok && removed.error.code !== 'not_found') {
      emitRunnerWarning(host, removed.error.message);
    }
  }
}

/**
 * Resolves an executable entry point by walking up to the `bin` directory that
 * ships beside this module. Source and published layouts nest services at
 * different depths. Source modules select built subprocess entries so Node can resolve their imports. A hardcoded depth stays silent
 * until the shell tries to exec it.
 */
export async function runtimeEntry(
  name: 'runnerHost' | 'logSink',
  moduleUrl = import.meta.url,
  platform?: RunnerHostPlatform,
): Promise<string> {
  const host = requireRunnerHostPlatform(platform, 'runtimeEntry');
  const modulePath =
    host.hostRuntime.privateSpoolFiles?.fileURLToPath?.(moduleUrl) ?? decodeURIComponent(new URL(moduleUrl).pathname);
  const source = host.path.extname(modulePath) === '.ts';
  const extension = 'mjs';
  let directory = host.path.dirname(modulePath);

  while (true) {
    const entry = source
      ? host.path.join(directory, 'dist', 'bin', `${name}.${extension}`)
      : host.path.join(directory, 'bin', `${name}.${extension}`);
    const resolved = await host.fs.canonicalPath(entry, BACKGROUND_CONTEXT);
    if (resolved.ok) return resolved.value;
    if (resolved.error.code !== 'not_found') {
      throw new Error(resolved.error.message);
    }

    const parent = host.path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }

  throw new Error(`Cannot find bin/${name}.${extension} by walking up from ${modulePath}.`);
}

/**
 * Replaces the shell rather than nesting under it, so the pid handed back is the
 * supervisor's and a group signal reaches it directly.
 */
export async function supervisorCommand(paths: SupervisorPaths, platform?: RunnerHostPlatform): Promise<string> {
  const host = requireRunnerHostPlatform(platform, 'supervisorCommand');
  const execPath = host.hostProcess.execPath;
  if (!execPath) throw new Error('supervisorCommand requires hostProcess.execPath.');
  return `exec ${shellJoin([execPath, await runtimeEntry('runnerHost', undefined, host), paths.spec, paths.gate, paths.exit])}`;
}

export function shellJoin(values: readonly string[]): string {
  return values.map((value) => `'${value.replaceAll("'", `'"'"'`)}'`).join(' ');
}

/** A pending appearance of one supervisor sidecar, watched rather than polled for. */
export interface FileWatch {
  /** Resolves true once the file exists, or false when the slice elapses. */
  appeared(withinMs: number): Promise<boolean>;
  close(): void;
}

/**
 * Reports a supervisor sidecar landing on disk without polling for it.
 *
 * The watch is best effort: a platform or a directory that cannot deliver events
 * leaves every slice to time out, which is exactly the poll the caller already
 * runs as its fallback.
 */
interface DirectoryWatch {
  watcher: PoFileWatchLease | undefined;
  readonly waiters: Map<string, Set<() => void>>;
  references: number;
  closed: boolean;
}

const watchesByOwner = new WeakMap<PoFileWatchService, Map<string, DirectoryWatch>>();

function acquireDirectoryWatch(host: RunnerHostPlatform, directory: string): DirectoryWatch {
  const { fileWatch } = host;
  const watches = (fileWatch && watchesByOwner.get(fileWatch)) ?? new Map<string, DirectoryWatch>();
  if (fileWatch) watchesByOwner.set(fileWatch, watches);
  const existing = watches.get(directory);
  if (existing) {
    existing.references += 1;
    return existing;
  }
  const entry: DirectoryWatch = { watcher: undefined, waiters: new Map(), references: 1, closed: false };
  watches.set(directory, entry);
  try {
    void fileWatch
      ?.watch(
        [{ path: directory, recursive: false }],
        (change) => {
          if (change.kind === 'overflow') {
            for (const listeners of entry.waiters.values()) {
              for (const listener of listeners) listener();
            }
            return;
          }
          if (change.kind === 'paths') {
            for (const changedPath of change.paths) {
              const listeners = entry.waiters.get(host.path.basename(changedPath));
              if (!listeners) continue;
              for (const listener of listeners) listener();
            }
          }
        },
        BACKGROUND_CONTEXT,
      )
      .then(
        (result) => {
          if (!result.ok) return;
          if (entry.closed) {
            void result.value.release();
            return;
          }
          entry.watcher = result.value;
          // A sidecar created during acquisition is already part of the initial snapshot.
          for (const listeners of entry.waiters.values()) {
            for (const listener of listeners) listener();
          }
        },
        () => undefined,
      );
  } catch {
    entry.watcher = undefined;
  }
  return entry;
}

function releaseDirectoryWatch(owner: PoFileWatchService | undefined, directory: string, entry: DirectoryWatch): void {
  entry.references -= 1;
  if (entry.references > 0) return;
  entry.closed = true;
  const active = entry.watcher;
  entry.watcher = undefined;
  if (active) void active.release();
  entry.waiters.clear();
  if (owner) watchesByOwner.get(owner)?.delete(directory);
}

export function watchForFile(filePath: string, platform?: RunnerHostPlatform, effects?: RunnerEffects): FileWatch {
  const host = requireRunnerHostPlatform(platform, 'watchForFile');
  const directory = host.path.dirname(filePath);
  const name = host.path.basename(filePath);
  const entry = acquireDirectoryWatch(host, directory);
  let released = false;
  let found = false;
  let notify: ((appeared: boolean) => void) | undefined;

  const settle = async (): Promise<void> => {
    if (found || released) return;
    const exists = await host.fs.exists(filePath, BACKGROUND_CONTEXT);
    if (!exists.ok) {
      if (exists.error.code !== 'not_found') emitRunnerWarning(host, exists.error.message);
      return;
    }
    if (!exists.value || released) return;
    found = true;
    notify?.(true);
  };
  const probe = (): void => {
    void settle();
  };
  const listeners = entry.waiters.get(name) ?? new Set<() => void>();
  listeners.add(probe);
  entry.waiters.set(name, listeners);

  // The file can land between opening the watcher and the first wait, and that
  // create event has nobody listening for it yet.
  probe();

  return {
    async appeared(withinMs: number): Promise<boolean> {
      if (released) return false;
      if (found) return true;
      if (!effects) throw new Error('watchForFile requires a Runner scope.');
      return await effects.run(
        Effect.callback<boolean>((resume) => {
          if (found || released) return resume(Effect.succeed(found && !released));
          const timer = setTimeout(() => {
            notify = undefined;
            void settle().finally(() => resume(Effect.succeed(found)));
          }, withinMs);
          notify = (appeared) => {
            clearTimeout(timer);
            notify = undefined;
            resume(Effect.succeed(appeared));
          };
          return Effect.sync(() => {
            clearTimeout(timer);
            notify = undefined;
          });
        }),
      );
    },
    close(): void {
      if (released) return;
      released = true;
      notify?.(false);
      listeners.delete(probe);
      if (listeners.size === 0) entry.waiters.delete(name);
      releaseDirectoryWatch(host.fileWatch, directory, entry);
    },
  };
}

/** Deduplicates launch and recovery watches for the same session and runner. */
export function createSupervisorMonitors(effects: import('../runnerEffects').RunnerEffects) {
  const scope = Scope.forkUnsafe(effects.scope);
  const { fibers, run } = effects.runSync(
    Scope.provide(
      Effect.gen(function* () {
        const fibers = yield* FiberMap.make<string, ExitResult | undefined, RunnerBoundaryFailure>();
        return { fibers, run: yield* FiberMap.runtime(fibers)() };
      }),
      scope,
    ),
  );
  return {
    watch(id: string, sessionId: string, monitor: (signal: AbortSignal) => Promise<ExitResult | undefined>) {
      const key = JSON.stringify([sessionId, id]);
      const existing = FiberMap.getUnsafe(fibers, key);
      const fiber = Option.isSome(existing)
        ? existing.value
        : run(
            key,
            Effect.tryPromise({
              try: monitor,
              catch: runnerErrorFailure,
            }),
          );
      return effects.run(Fiber.join(fiber)).catch(rethrowRunnerCause);
    },
    async dispose() {
      await effects.run(Scope.close(scope, Exit.void));
    },
  };
}

/** A live budgeted pane can outlive its session; this fallback owns only its permit, not the registry or SDK. */
export function releasePermitAfterMuxExit(
  pid: number,
  release: () => void,
  host?: ProcessControlHost,
  processControl?: IProcessControl,
): void {
  const control = processControl ?? new NodeProcessControl(host);
  const check = (): void => {
    if (!control.isAlive(pid)) release();
    else setTimeout(check, LIVENESS_POLL_MS).unref();
  };
  check();
}
