import { runAtBoundary } from '@agimon-ai/po-core/childRuntime';
import {
  BACKGROUND_CONTEXT,
  getOrThrow,
  withAbortSignal,
  writeFileAtomic,
  type FileSystem,
} from '@agimon-ai/po-core/platform';
import { Cause, Effect, Exit } from 'effect';

import { checkDesignTargetEffect, readDesignTarget, verifyDesignReportEffect } from '../designCheck';
import type { DesignCheckFileSystem } from '../designCheck/type';
import type { StyleSystemPath } from '../stylePath';
import type { DesignCheckInput, DesignOperationsOptions, DesignVerifyInput } from './type';

const MAX_CHECK_FILE_BYTES = 8 * 1024 * 1024;
const MAX_CHECK_DIRECTORY_ENTRIES = 4096;

export function designRecord(input: unknown, allowed: readonly string[], optional = false): Record<string, unknown> {
  if (input === undefined && optional) return {};
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    throw new Error('Design input must be an object.');
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw new Error(`Unknown design input field '${key}'. Allowed: ${allowed.join(', ')}.`);
  }
  return { ...record };
}

export function designString(record: Record<string, unknown>, field: string, optional = false): string | undefined {
  const value = record[field];
  if (value === undefined && optional) return undefined;
  if (typeof value !== 'string' || value.trim() === '' || value.length > 4096 || value.includes('\0')) {
    throw new Error(`${field} must be a non-empty string of at most 4096 characters.`);
  }
  return value;
}

function contained(root: string, candidate: string, path: StyleSystemPath): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** Admit paths before any renderer or command runs; outputs also inspect their existing ancestors. */
export async function admitDesignPath(
  options: Pick<DesignOperationsOptions, 'fs' | 'files' | 'path' | 'workspaceRoot' | 'cwd'>,
  input: string,
  field: string,
  signal: AbortSignal,
  output = false,
): Promise<string> {
  signal.throwIfAborted();
  const { path } = options;
  const files = options.fs ? createDesignCheckFiles(options.fs, signal) : options.files;
  if (files === undefined) throw new Error('Design operations require an admitted filesystem.');
  const root = await files.realpath(options.workspaceRoot);
  const candidate = path.resolve(options.cwd, input);
  if (!contained(root, candidate, path)) throw new Error(`${field} must remain inside the workspace root.`);
  let existing = candidate;
  while (true) {
    try {
      const canonical = await files.realpath(existing);
      signal.throwIfAborted();
      if (!contained(root, canonical, path)) throw new Error(`${field} must remain inside the workspace root.`);
      if (output && existing === candidate && !(await files.lstat(canonical)).isFile()) {
        throw new Error(`${field} must name a regular output file.`);
      }
      return output ? candidate : canonical;
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      if (!output || (code !== 'not_found' && code !== 'ENOENT')) throw error;
    }
    const parent = path.dirname(existing);
    if (parent === existing) throw new Error(`${field} must remain inside the workspace root.`);
    existing = parent;
  }
}

/** Uses bounded no-follow reads while adapting the public platform filesystem to existing checks. */
export function createDesignCheckFiles(
  fs: FileSystem,
  signal: AbortSignal,
  maxBytes = MAX_CHECK_FILE_BYTES,
  budget = Infinity,
): DesignCheckFileSystem {
  const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
  const describe = (info: { kind: string; size: number; name: string }) => ({
    name: info.name,
    size: info.size,
    isFile: () => info.kind === 'file',
    isDirectory: () => info.kind === 'directory',
    isSymbolicLink: () => info.kind === 'symlink',
  });
  async function readFile(filePath: string, encoding: 'utf8'): Promise<string>;
  async function readFile(filePath: string): Promise<Uint8Array>;
  async function readFile(filePath: string, encoding?: 'utf8'): Promise<string | Uint8Array> {
    const reader = getOrThrow(await fs.openBinaryReader(filePath, { noFollow: true }, context));
    try {
      const info = getOrThrow(await reader.info(context));
      if (!Number.isSafeInteger(info.size) || info.size < 0 || info.size > maxBytes || (budget -= info.size) < 0)
        throw new Error('Design input exceeds the byte limit.');
      const bytes = getOrThrow(await reader.read(0, info.size + 1, context));
      const after = getOrThrow(await reader.info(context));
      if (bytes.length !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs) {
        throw new Error('Design input changed while being read.');
      }
      return encoding === undefined ? bytes : new TextDecoder().decode(bytes);
    } finally {
      await reader.close(BACKGROUND_CONTEXT);
    }
  }
  return {
    realpath: async (filePath) => getOrThrow(await fs.canonicalPath(filePath, context)),
    lstat: async (filePath) => describe(getOrThrow(await fs.fileInfo(filePath, context))),
    readdir: async (filePath) => {
      const reader = getOrThrow(await fs.openDirReader(filePath, context));
      try {
        const { entries, done } = getOrThrow(await reader.next(MAX_CHECK_DIRECTORY_ENTRIES + 1, context));
        if (!done || entries.length > MAX_CHECK_DIRECTORY_ENTRIES)
          throw new Error('Design directory exceeds the entry limit.');
        return entries.map(describe);
      } finally {
        await reader.close(BACKGROUND_CONTEXT);
      }
    },
    readFile,
  };
}

/** Shared operations. The CLI owns printing and exit codes; code mode receives structured results. */
export function createCheckOperations(options: Omit<DesignOperationsOptions, 'previews'>) {
  const run = async <A, E>(program: Effect.Effect<A, E>, signal: AbortSignal): Promise<A> => {
    signal.throwIfAborted();
    const exit = options.invocation
      ? await options.invocation.runExit(program, { signal })
      : await runAtBoundary(Effect.exit(program));
    signal.throwIfAborted();
    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause);
      throw Cause.isUnknownError(error) ? error.cause : error;
    }
    return exit.value;
  };
  const io = <A>(attempt: () => Promise<A>) =>
    Effect.tryPromise({ try: attempt, catch: (cause) => new Cause.UnknownError(cause) });
  const resolve = (input: string, field: string, signal: AbortSignal, output = false) =>
    io(() => admitDesignPath(options, input, field, signal, output));
  const write = Effect.fnUntraced(function* (filePath: string, data: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const admitted = yield* resolve(filePath, 'outputPath', signal, true);
    const { fs, files, path } = options;
    if (fs) yield* io(() => writeFileAtomic(fs, admitted, data, withAbortSignal(signal, BACKGROUND_CONTEXT), path));
    else if (files) yield* io(() => files.writeFile(admitted, data));
    else throw new Error('Design operations require an admitted filesystem.');
  });
  const check = Effect.fn('styleSystem.check')(function* (input: DesignCheckInput, signal: AbortSignal) {
    const record = designRecord(input, ['targetPath', 'reportPath']);
    const targetPath = designString(record, 'targetPath')!;
    const reportPath = designString(record, 'reportPath', true);
    const targetFile = yield* resolve(targetPath, 'targetPath', signal);
    // Reject an unsafe destination before spending time checking source.
    const output = reportPath === undefined ? undefined : yield* resolve(reportPath, 'reportPath', signal, true);
    const files = options.fs ? createDesignCheckFiles(options.fs, signal) : options.files;
    if (files === undefined) throw new Error('Design operations require an admitted filesystem.');
    const target = yield* io(() => readDesignTarget(targetFile, files));
    const report = yield* checkDesignTargetEffect(target, options.workspaceRoot, files, options.path, options.indexes);
    signal.throwIfAborted();
    if (output !== undefined) yield* write(output, `${JSON.stringify(report, null, 2)}\n`, signal);
    return report;
  });
  const verify = Effect.fn('styleSystem.verify')(function* (input: DesignVerifyInput, signal: AbortSignal) {
    const record = designRecord(input, ['reportPath']);
    const reportPath = yield* resolve(designString(record, 'reportPath')!, 'reportPath', signal);
    const files = options.fs ? createDesignCheckFiles(options.fs, signal) : options.files;
    if (files === undefined) throw new Error('Design operations require an admitted filesystem.');
    const result = yield* verifyDesignReportEffect(
      reportPath,
      options.workspaceRoot,
      files,
      options.path,
      options.indexes,
    );
    signal.throwIfAborted();
    return result;
  });
  return {
    run,
    io,
    resolve,
    write,
    check: (input: DesignCheckInput, signal: AbortSignal) => run(check(input, signal), signal),
    verify: (input: DesignVerifyInput, signal: AbortSignal) => run(verify(input, signal), signal),
  };
}
