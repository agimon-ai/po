import { spawn } from 'node:child_process';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { Effect } from 'effect';

import type { SparoFileSystem } from '../services/fileSystem.js';
import { hasCode } from '../services/fileSystem.js';
import type { CommandOptions, CommandResult, ICommandRunner } from '../types/index.js';

/** Node bindings are CLI-only. Library consumers inject their host capabilities. */
export const nodeFileSystem: SparoFileSystem = {
  absolutePath: async (value, signal) => {
    signal.throwIfAborted();
    return path.resolve(value);
  },
  joinPath: async (parts, signal) => {
    signal.throwIfAborted();
    return path.join(...parts);
  },
  readTextFile: (file, signal) => readFile(file, { encoding: 'utf8', signal }),
  writeFile: (file, content, signal) => writeFile(file, content, { signal }),
  exists: async (file, signal) => {
    signal.throwIfAborted();
    try {
      await access(file);
      return true;
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return false;
      throw error;
    }
  },
  createDir: async (file, recursive, signal) => {
    signal.throwIfAborted();
    await mkdir(file, { recursive });
  },
  remove: async (file, signal) => {
    signal.throwIfAborted();
    await rm(file, { recursive: true, force: true });
  },
};

export class CommandRunner implements ICommandRunner {
  /** Omitted only by the standalone CLI, where Node inherits the invoking shell's environment. */
  constructor(private readonly environment?: Record<string, string>) {}

  run(command: string, args: readonly string[], options: CommandOptions): Promise<CommandResult> {
    options.signal?.throwIfAborted();
    return Effect.runPromise(
      Effect.callback<CommandResult, Error>((resume) => {
        const child = spawn(command, args, {
          cwd: options.cwd,
          env: this.environment,
          signal: options.signal,
          stdio: options.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
        });
        const stdoutDecoder = new TextDecoder('utf-8');
        const stderrDecoder = new TextDecoder('utf-8');
        let stdout = '';
        let stderr = '';
        const onStdout = (chunk: Uint8Array) => {
          stdout += stdoutDecoder.decode(chunk, { stream: true });
        };
        const onStderr = (chunk: Uint8Array) => {
          stderr += stderrDecoder.decode(chunk, { stream: true });
        };
        // Wait for close on abort so cleanup cannot race a still-running installer.
        let failure: Error | undefined;
        const onError = (error: Error) => {
          failure = error;
        };
        const onClose = (code: number | null) => {
          stdout += stdoutDecoder.decode();
          stderr += stderrDecoder.decode();
          if (failure) resume(Effect.fail(failure));
          else resume(Effect.succeed({ exitCode: code ?? 1, stdout, stderr }));
        };
        child.stdout?.on('data', onStdout);
        child.stderr?.on('data', onStderr);
        child.on('error', onError);
        child.on('close', onClose);
        return Effect.sync(() => {
          child.stdout?.off('data', onStdout);
          child.stderr?.off('data', onStderr);
          child.off('error', onError);
          child.off('close', onClose);
        });
      }),
    );
  }
}
