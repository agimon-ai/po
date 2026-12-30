import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';

import type { ILogFile, LogWriter } from '../../types/logFile';
import type { IRunnerPaths } from '../runnerPaths/type';
import {
  emitRunnerWarning,
  requireRunnerHostPlatform,
  type RunnerHostPlatform,
  type RunnerLocalBigIntStat as PoLocalBigIntStat,
  type RunnerLocalWritableFileHandle as PoLocalWritableFileHandle,
} from '../runnerPlatform';

function warnCleanupFailure(platform: RunnerHostPlatform | undefined, cause: unknown): void {
  emitRunnerWarning(
    platform,
    `Failed to clean up temporary runner log or seal: ${cause instanceof Error ? cause.message : String(cause)}`,
  );
}

/** Raw rollover publishes a fresh inode so readers can detect the new generation. */
export async function openSinkFile(
  target: string,
  mode: 'append' | 'replace',
  platform?: RunnerHostPlatform,
): Promise<PoLocalWritableFileHandle> {
  const host = requireRunnerHostPlatform(platform, 'openSinkFile');
  const localFiles = host.hostRuntime.localFiles;
  if (mode === 'append') {
    if (!localFiles?.openAppend) throw new Error('openSinkFile requires hostRuntime.localFiles.openAppend.');
    return localFiles.openAppend(target);
  }
  if (!localFiles?.openWriteExclusive) {
    throw new Error('openSinkFile requires hostRuntime.localFiles.openWriteExclusive.');
  }
  const temporary = `${target}.${host.hostProcess.pid}.tmp`;
  const descriptor = await localFiles.openWriteExclusive(temporary, 0o600);
  try {
    getOrThrow(await host.fs.renameFile(temporary, target, BACKGROUND_CONTEXT));
    return descriptor;
  } catch (error) {
    await descriptor.close().catch((cause) => warnCleanupFailure(host, cause));
    await host.fs
      .remove(temporary, { force: true }, BACKGROUND_CONTEXT)
      .catch((cause) => warnCleanupFailure(host, cause));
    throw error;
  }
}

export class LogFile implements ILogFile {
  constructor(
    private readonly paths: IRunnerPaths,
    private readonly platform?: RunnerHostPlatform,
  ) {}

  async open(id: string): Promise<LogWriter> {
    const host = requireRunnerHostPlatform(this.platform, 'LogFile');
    const localFiles = host.hostRuntime.localFiles;
    if (!localFiles?.openWriteExclusive) {
      throw new Error('LogFile requires hostRuntime.localFiles.openWriteExclusive.');
    }
    await this.paths.ensureDirectories();
    const logPath = this.paths.logPathFor(id);
    // A reused name starts clean, never mix output from two runs.
    const temporary = `${logPath}.${host.hostProcess.pid}.tmp`;
    const handle = await localFiles.openWriteExclusive(temporary, 0o600);
    let generation: string;
    try {
      generation = fileGeneration(await handle.statBigInt());
      getOrThrow(await host.fs.renameFile(temporary, logPath, BACKGROUND_CONTEXT));
    } catch (error) {
      await handle.close().catch((cause) => warnCleanupFailure(host, cause));
      await host.fs
        .remove(temporary, { force: true }, BACKGROUND_CONTEXT)
        .catch((cause) => warnCleanupFailure(host, cause));
      throw error;
    }
    let written = 0;
    let closing: Promise<void> | undefined;
    let writes = Promise.resolve();

    return {
      path: logPath,
      generation,
      append(text: string): Promise<void> {
        if (closing) return Promise.reject(new Error(`Runner log is closed: ${logPath}`));
        const chunk = new TextEncoder().encode(text);
        // Keep append ordering for callback-only callers; native pipes await each append.
        writes = writes.then(async () => {
          await handle.writeFile(chunk);
          written += chunk.byteLength;
        });
        return writes;
      },
      size(): number {
        return written;
      },
      close(): Promise<void> {
        closing ??= writes.finally(() => handle.close());
        return closing;
      },
    };
  }
}

export interface SealedOutput {
  bytes: number;
  generation?: string;
}

interface LogSeal {
  log: SealedOutput;
  raw?: SealedOutput;
}

export function fileGeneration(stat: Pick<PoLocalBigIntStat, 'dev' | 'ino' | 'birthtimeNs'>): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

/** Published only after all output descriptors have flushed and closed. */
export async function writeLogSeal(target: string, seal: LogSeal, platform?: RunnerHostPlatform): Promise<void> {
  const host = requireRunnerHostPlatform(platform, 'writeLogSeal');
  const localFiles = host.hostRuntime.localFiles;
  const temporary = `${target}.${host.hostProcess.pid}.tmp`;
  if (localFiles?.writeExclusive) {
    await localFiles.writeExclusive(temporary, JSON.stringify(seal), 0o600);
  } else if (host.fs.writeFileWithOptions) {
    getOrThrow(
      await host.fs.writeFileWithOptions(
        temporary,
        JSON.stringify(seal),
        { mode: 0o600, flag: 'wx' },
        BACKGROUND_CONTEXT,
      ),
    );
  } else {
    throw new Error('writeLogSeal requires exclusive file creation.');
  }
  try {
    getOrThrow(await host.fs.renameFile(temporary, target, BACKGROUND_CONTEXT));
  } catch (error) {
    await host.fs
      .remove(temporary, { force: true }, BACKGROUND_CONTEXT)
      .catch((cause) => warnCleanupFailure(host, cause));
    throw error;
  }
}

export async function readLogSeal(
  target: string,
  screen: boolean,
  platform?: RunnerHostPlatform,
): Promise<SealedOutput | undefined> {
  const host = requireRunnerHostPlatform(platform, 'readLogSeal');
  const localFiles = host.hostRuntime.localFiles;
  if (!localFiles?.openNoFollow) return undefined;
  try {
    const descriptor = await localFiles.openNoFollow(target);
    try {
      const stat = await descriptor.stat();
      if (!stat.isFile() || stat.size > 4096) return undefined;
      const buffer = new Uint8Array(4096);
      const { bytesRead } = await descriptor.read(buffer, 0, buffer.length, 0);
      const seal = JSON.parse(
        new TextDecoder('utf-8', { ignoreBOM: true }).decode(buffer.subarray(0, bytesRead)),
      ) as Partial<LogSeal> | null;
      const output = screen ? seal?.raw : seal?.log;
      if (
        output &&
        Number.isSafeInteger(output.bytes) &&
        output.bytes >= 0 &&
        (typeof output.generation === 'string' || output.generation === undefined)
      )
        return output;
    } finally {
      await descriptor.close();
    }
  } catch {
    // An absent, legacy (empty) or unreadable marker cannot certify clean EOF.
  }
  return undefined;
}
