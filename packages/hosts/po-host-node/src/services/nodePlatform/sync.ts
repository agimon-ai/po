import os from 'node:os';
import path from 'node:path';
import { cwd, env } from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Effect, Path } from 'effect';
import { BadArgument } from 'effect/PlatformError';

/** Keep lexical operations and file URL conversion on the same host path dialect. */
export function nodePath(native = path): Path.Path {
  const windows = native.sep === '\\';
  return Path.make({
    ...native,
    fromFileUrl: (url) =>
      Effect.try({
        try: () => fileURLToPath(url, { windows }),
        catch: (cause) => new BadArgument({ module: 'Path', method: 'fromFileUrl', cause }),
      }),
    toFileUrl: (file) =>
      Effect.try({
        try: () => pathToFileURL(file, { windows }),
        catch: (cause) => new BadArgument({ module: 'Path', method: 'toFileUrl', cause }),
      }),
  });
}

/** The Node adapter owns process defaults, before any session is admitted. */
export function nodeDirectories(options: { homeDirectory?: string; temporaryDirectory?: string }) {
  return {
    homeDirectory: options.homeDirectory ?? os.homedir(),
    // Secure session files require POSIX ownership semantics.
    temporaryDirectory:
      process.platform === 'darwin' || process.platform === 'linux'
        ? (options.temporaryDirectory ?? os.tmpdir())
        : undefined,
  };
}

export const nodeCwd = () => cwd();
export const nodeEnvironment = () => env;
