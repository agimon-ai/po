import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';

import { cliHost, fileURLToPath } from '../../bin/hostBootstrap';
/** Exit code for an uncaught exception: software failure, so a supervisor applies crash backoff. */
export const UNCAUGHT_EXIT_CODE = 70;
/** Longest graceful stop (telemetry flush included) before an uncaught exception exits anyway. */
const FATAL_STOP_DEADLINE_MS = 5_000;

const SNAPSHOT_ROOT = /(\S*?)[\\/]node_modules[\\/]\.po-snapshots[\\/]([^\\/\s:)]+)[\\/]/;
const UPM_STORE = /[\\/]node_modules[\\/]\.upm[\\/]/;
const PACKAGE_PATH = /[\\/]node_modules[\\/]((?:@[^\\/\s]+[\\/])?[^\\/\s:)]+)[\\/]/g;

async function packageNameAt(directory: string): Promise<string | undefined> {
  try {
    const manifest = JSON.parse(
      getOrThrow(
        await cliHost.files(directory).readTextFile(cliHost.path.join(directory, 'package.json'), BACKGROUND_CONTEXT),
      ),
    ) as {
      name?: unknown;
    };
    return typeof manifest.name === 'string' ? manifest.name : undefined;
  } catch {
    // Best effort: an unreadable manifest only loses the attribution.
    return undefined;
  }
}

/**
 * Best-effort owner of an error: the Po package whose snapshot or upm store path appears
 * first in its stack. Snapshots carry their `package.json`, so their name is exact; a upm
 * path uses its innermost `node_modules/<name>` segment. Ordinary dependency frames are
 * ignored, so a library on the stack is never blamed for its caller.
 */
export async function attributePackage(error: unknown): Promise<string | undefined> {
  return (await attributePackageSnapshot(error))?.packageName;
}

/** Which package, and which content-addressed snapshot of it, an error's stack runs through. */
export interface PackageAttribution {
  readonly packageName: string;
  /** The `.po-snapshots/<hash>` the frame ran from; absent for a upm store frame. */
  readonly snapshotHash?: string;
}

/**
 * Like `attributePackage`, but also names the snapshot hash, so a late rejection from a retiring generation (an older
 * snapshot of the same package) is never blamed on the generation that replaced it.
 */
export async function attributePackageSnapshot(error: unknown): Promise<PackageAttribution | undefined> {
  const stack = error instanceof Error ? error.stack : undefined;
  if (!stack) return undefined;
  for (const line of stack.split('\n')) {
    const snapshot = SNAPSHOT_ROOT.exec(line);
    if (snapshot) {
      const location = snapshot[1]!.replace(/^\(/, '');
      const root = location.startsWith('file:') ? fileURLToPath(`${location}/`) : location;
      const name = await packageNameAt(cliHost.path.join(root, 'node_modules', '.po-snapshots', snapshot[2]!));
      if (name) return { packageName: name, snapshotHash: snapshot[2]! };
    }
    if (!UPM_STORE.test(line)) continue;
    const names = [...line.matchAll(PACKAGE_PATH)].map((match) => match[1]!);
    const name = names.at(-1);
    if (name && !name.startsWith('.')) return { packageName: name.replace(/\\/g, '/') };
  }
  return undefined;
}

function describe(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

export interface ProcessGuardOptions {
  readonly write: (message: string) => void;
  /** Starts the server's graceful stop, which flushes telemetry and logs. */
  readonly stop: (reason: 'crash') => Promise<unknown>;
  readonly exit: (code: number) => void;
  readonly stopDeadlineMs?: number;
  /**
   * Hears an unhandled rejection attributed to a package snapshot, so the host feeds the generation on probation only
   * when the snapshot matches it, and records health for any other (retiring) generation without blaming the new one.
   */
  readonly onAttributedRejection?: (attribution: PackageAttribution, reason: unknown) => void;
}

/**
 * Keeps one bad extension from taking the server down.
 *
 * An unhandled rejection is logged with its package and the server keeps running: a
 * rejected promise has already unwound and leaves no broken state behind. An uncaught
 * exception may have interrupted any synchronous invariant, so the server stops
 * gracefully (bounded) and exits with `UNCAUGHT_EXIT_CODE`.
 */
export function installProcessGuards(
  options: ProcessGuardOptions,
  target: Pick<typeof process, 'on' | 'off'> = process,
): () => void {
  let fatal = false;
  const onRejection = (reason: unknown): void => {
    void attributePackageSnapshot(reason)
      .catch(() => undefined)
      .then((attribution) => {
        const owner = attribution?.packageName;
        // Attribution is optional; the original failure is still reported if it cannot be read.
        options.write(`[po-server] unhandled rejection${owner ? ` from ${owner}` : ''}: ${describe(reason)}\n`);
        if (attribution !== undefined) options.onAttributedRejection?.(attribution, reason);
      });
  };
  const onException = (error: unknown): void => {
    // Always log the original crash before any optional disk read or shutdown can stall.
    options.write(`[po-server] uncaught exception: ${describe(error)}\n`);
    if (fatal) return;
    fatal = true;
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      options.exit(UNCAUGHT_EXIT_CODE);
    };
    // Not unref'd: a stalled stop must exit 70, not drain to 0 without live handles.
    const deadline = setTimeout(finish, options.stopDeadlineMs ?? FATAL_STOP_DEADLINE_MS);
    void attributePackage(error)
      .catch(() => undefined)
      .then((owner) => {
        // Best effort only: attribution never delays shutdown or writes after it finished.
        if (owner && !finished) options.write(`[po-server] uncaught exception owner: ${owner}\n`);
      });
    void (async () => {
      try {
        await options.stop('crash');
      } catch (stopError) {
        options.write(`[po-server] stop after uncaught exception failed: ${describe(stopError)}\n`);
      } finally {
        finish();
      }
    })();
  };
  target.on('unhandledRejection', onRejection);
  target.on('uncaughtException', onException);
  return () => {
    target.off('unhandledRejection', onRejection);
    target.off('uncaughtException', onException);
  };
}
