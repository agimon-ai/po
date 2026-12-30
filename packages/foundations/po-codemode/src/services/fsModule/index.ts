import type { PoCodemodeAccess, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoOperationDeclaration } from '@agimon-ai/po-core/operationHook';
import {
  BACKGROUND_CONTEXT,
  normalizeFileTime,
  withAbortSignal,
  type FileError,
  type FileSystem,
  type Result,
} from '@agimon-ai/po-core/platform';
import { Cause, Effect, Exit, type Path } from 'effect';

import {
  combineSignals,
  decodeBytes,
  encodeString,
  FS_CONSTANTS,
  makeCodedError,
  makeTypeError,
  normalizeEncoding,
  normalizePathLike,
  parseModeOption,
  toAbortError,
  toDirent,
  toNodeFsError,
  toStats,
  validateAbortSignal,
  type CanonicalFsEncoding,
} from './codec';
import { scriptPath, toPathModuleLike } from './platform';
import type { PathModuleLike } from './sessionPath';

const WRITE_SUMMARY = 'Imported fs write, as path and byte count. The bytes themselves never reach hooks.';
/** What imported `fs` writes look like to operation hooks. Paths are absolute, resolved against the session's working directory. */
export const FS_OPERATIONS: readonly PoOperationDeclaration[] = [
  { name: 'fs.writeFile', summary: WRITE_SUMMARY, args: '[path: string, bytes: number]' },
  { name: 'fs.appendFile', summary: WRITE_SUMMARY, args: '[path: string, bytes: number]' },
  { name: 'fs.mkdir', summary: 'Imported fs directory creation.', args: '[path: string, recursive: boolean]' },
  { name: 'fs.rm', summary: 'Imported fs removal.', args: '[path: string, recursive: boolean, force: boolean]' },
  {
    name: 'fs.utimes',
    summary: 'Set file timestamps in Unix seconds.',
    args: '[path: string, atime: number, mtime: number]',
  },
  { name: 'fs.unlink', summary: 'Imported fs file removal.', args: '[path: string]' },
  { name: 'fs.rename', summary: 'Imported fs rename.', args: '[from: string, to: string]' },
  { name: 'fs.copyFile', summary: 'Imported fs copy.', args: '[from: string, to: string]' },
];

/** Host-owned effect and output paths of each imported `fs` write, keyed by operation name. */
export const FS_ACCESS: Readonly<Record<string, PoCodemodeAccess>> = {
  'fs.writeFile': { effect: 'write', outputs: [{ key: 0 }] },
  'fs.appendFile': { effect: 'write', outputs: [{ key: 0 }] },
  'fs.mkdir': { effect: 'write', outputs: [{ key: 0, allowRoot: true }] },
  'fs.rm': { effect: 'write', outputs: [{ key: 0 }] },
  'fs.utimes': { effect: 'write', outputs: [{ key: 0 }] },
  'fs.unlink': { effect: 'write', outputs: [{ key: 0 }] },
  'fs.rename': { effect: 'write', outputs: [{ key: 0 }, { key: 1 }] },
  'fs.copyFile': { effect: 'write', outputs: [{ key: 1 }] },
};

/** Canonical manifest of `*Sync` method names exported on `node:fs` (kept in parity with isolate compiler `FS_SYNC_CALLS`). */
export const FS_SYNC_METHOD_NAMES = [
  'readFileSync',
  'writeFileSync',
  'appendFileSync',
  'readdirSync',
  'statSync',
  'lstatSync',
  'mkdirSync',
  'rmSync',
  'utimesSync',
  'unlinkSync',
  'renameSync',
  'copyFileSync',
  'realpathSync',
  'accessSync',
  'existsSync',
] as const;

const ALLOWED_COPY_MASK =
  FS_CONSTANTS.COPYFILE_EXCL | FS_CONSTANTS.COPYFILE_FICLONE | FS_CONSTANTS.COPYFILE_FICLONE_FORCE;
const ALLOWED_ACCESS_MASK = FS_CONSTANTS.R_OK | FS_CONSTANTS.W_OK | FS_CONSTANTS.X_OK;
const TEXT_ENCODER = new TextEncoder();
const COMPARISON_CHUNK = 256 * 1024;

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
  return true;
}

function parseReadOptions(options: unknown): {
  encoding: CanonicalFsEncoding | undefined;
  signal: AbortSignal | undefined;
} {
  if (options === undefined || options === null) return { encoding: undefined, signal: undefined };
  if (typeof options === 'string') return { encoding: normalizeEncoding(options), signal: undefined };
  if (typeof options !== 'object') {
    throw makeTypeError(
      'ERR_INVALID_ARG_TYPE',
      'The "options" argument must be of type string or an instance of Object.',
    );
  }
  const opts = options as Record<string, unknown>;
  const encoding = normalizeEncoding(opts.encoding);
  const signal = validateAbortSignal(opts.signal);
  if (opts.flag !== undefined && opts.flag !== 'r') {
    throw makeCodedError(
      'ENOTSUP',
      `Unsupported readFile flag: ${typeof opts.flag === 'string' ? opts.flag : typeof opts.flag}`,
      { syscall: 'open' },
    );
  }
  return { encoding, signal };
}

function parseWriteOptions(
  defaultFlag: 'w' | 'a',
  options: unknown,
): {
  encoding: CanonicalFsEncoding;
  append: boolean;
  exclusive: boolean;
  mode: number | undefined;
  signal: AbortSignal | undefined;
} {
  if (options === undefined || options === null) {
    return {
      encoding: 'utf8',
      append: defaultFlag === 'a',
      exclusive: false,
      mode: undefined,
      signal: undefined,
    };
  }
  if (typeof options === 'string') {
    return {
      encoding: normalizeEncoding(options) ?? 'utf8',
      append: defaultFlag === 'a',
      exclusive: false,
      mode: undefined,
      signal: undefined,
    };
  }
  if (typeof options !== 'object') {
    throw makeTypeError(
      'ERR_INVALID_ARG_TYPE',
      'The "options" argument must be of type string or an instance of Object.',
    );
  }
  const opts = options as Record<string, unknown>;
  const encoding = normalizeEncoding(opts.encoding) ?? 'utf8';
  if (booleanOption(opts.flush, 'flush')) {
    throw makeCodedError('ENOTSUP', 'The session filesystem does not support flush.', { syscall: 'write' });
  }
  const flag = opts.flag === undefined ? defaultFlag : opts.flag;
  if (typeof flag !== 'string') {
    throw makeTypeError('ERR_INVALID_ARG_TYPE', 'The "options.flag" property must be of type string.');
  }
  let append: boolean;
  let exclusive: boolean;
  switch (flag) {
    case 'w':
      append = false;
      exclusive = false;
      break;
    case 'wx':
    case 'xw':
      append = false;
      exclusive = true;
      break;
    case 'a':
      append = true;
      exclusive = false;
      break;
    case 'ax':
    case 'xa':
      append = true;
      exclusive = true;
      break;
    default:
      throw makeCodedError('ENOTSUP', `Unsupported file flag: ${flag}`, { syscall: 'open' });
  }
  const mode = parseModeOption(opts.mode, 'options.mode');
  const signal = validateAbortSignal(opts.signal);
  return { encoding, append, exclusive, mode, signal };
}

function booleanOption(value: unknown, key: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') {
    throw makeTypeError('ERR_INVALID_ARG_TYPE', `The "options.${key}" property must be a boolean.`);
  }
  return value;
}

function parseReaddirOptions(options: unknown): {
  encoding: CanonicalFsEncoding | 'buffer';
  withFileTypes: boolean;
  recursive: boolean;
} {
  if (options === undefined || options === null) {
    return { encoding: 'utf8', withFileTypes: false, recursive: false };
  }
  if (typeof options === 'string') {
    if (options === 'buffer') return { encoding: 'buffer', withFileTypes: false, recursive: false };
    return { encoding: normalizeEncoding(options) ?? 'utf8', withFileTypes: false, recursive: false };
  }
  if (typeof options !== 'object') {
    throw makeTypeError(
      'ERR_INVALID_ARG_TYPE',
      'The "options" argument must be of type string or an instance of Object.',
    );
  }
  const opts = options as Record<string, unknown>;
  const encoding = opts.encoding === 'buffer' ? 'buffer' : (normalizeEncoding(opts.encoding) ?? 'utf8');
  return {
    encoding,
    withFileTypes: opts.withFileTypes === true,
    recursive: booleanOption(opts.recursive, 'recursive'),
  };
}

function parseMkdirOptions(options: unknown): { recursive: boolean; mode: number | undefined } {
  if (options === undefined || options === null) return { recursive: false, mode: undefined };
  if (typeof options === 'number' || typeof options === 'string') {
    return { recursive: false, mode: parseModeOption(options, 'options') };
  }
  if (typeof options !== 'object') {
    throw makeTypeError('ERR_INVALID_ARG_TYPE', 'The "options" argument must be of type object or integer.');
  }
  const opts = options as Record<string, unknown>;
  return {
    recursive: booleanOption(opts.recursive, 'recursive'),
    mode: parseModeOption(opts.mode, 'options.mode'),
  };
}

function formatEntryName(name: string, encoding: CanonicalFsEncoding | 'buffer'): string | Uint8Array {
  if (encoding === 'buffer') return TEXT_ENCODER.encode(name);
  if (encoding === 'utf8') return name;
  return decodeBytes(TEXT_ENCODER.encode(name), encoding);
}

/**
 * A Node 24-conformant `node:fs` / `node:fs/promises` compatibility adapter for exec scripts,
 * backed by the session's `FileSystem`. Every method is async; the `*Sync` names are awaited
 * at each call site by the isolate script compiler.
 */
export interface FsCommittedReport {
  readonly path: string;
  readonly previousPath?: string;
  readonly action: 'create' | 'update' | 'delete' | 'move' | 'copy';
  readonly producer: string;
  readonly mutationKey: string;
}

export function createFsModule(
  fs: FileSystem,
  cwd: string,
  signal: AbortSignal,
  runExit: <A, E>(program: Effect.Effect<A, E>) => Promise<Exit.Exit<A, E>>,
  run?: Pick<PoCodemodeRun, 'operation' | 'note'>,
  onWrite?: (path: string) => void,
  onCommitted?: (report: FsCommittedReport) => void | Promise<void>,
  path?: Path.Path | PathModuleLike,
): Record<string, unknown> {
  const hostPath = path ? toPathModuleLike(path) : scriptPath;
  const baseContext = withAbortSignal(signal, BACKGROUND_CONTEXT);
  const notedCallbacks = new Set<string>();

  const checkSignal = (effectiveSignal: AbortSignal) => {
    if (effectiveSignal.aborted) throw toAbortError(effectiveSignal);
  };

  const contextFor = (callerSignal?: AbortSignal): { context: typeof baseContext; signal: AbortSignal } => {
    const effective = combineSignals(signal, callerSignal);
    return {
      signal: effective,
      context: callerSignal === undefined ? baseContext : withAbortSignal(effective, BACKGROUND_CONTEXT),
    };
  };

  const unwrap = <T>(
    load: () => Promise<Result<T, FileError | (Error & { code?: string })>>,
    syscall: string,
    targetPath?: string,
    destPath?: string,
    effectiveSignal: AbortSignal = signal,
  ) =>
    Effect.gen(function* () {
      checkSignal(effectiveSignal);
      const result = yield* Effect.promise(load);
      if (result.ok) return result.value;
      return yield* Effect.fail(toNodeFsError(result.error, syscall, targetPath, destPath));
    });

  const method =
    <Args extends unknown[], T, E>(program: (...args: Args) => Effect.Effect<T, E>) =>
    async (...args: Args) => {
      const exit = await runExit(Effect.suspend(() => program(...args)));
      if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
      return exit.value;
    };

  /** Normalize PathLike and resolve relative paths against the session's working directory. */
  const at = (input: unknown): string =>
    normalizePathLike(input, cwd, (base, target) => hostPath.resolve(base, target));

  const reportCommitted = async (name: string, applied: readonly unknown[]) => {
    if (!onCommitted) return;
    if ((name === 'rename' || name === 'copyFile') && at(applied[0]) === at(applied[1])) return;
    let report: FsCommittedReport | undefined;
    switch (name) {
      case 'writeFile':
        report = {
          path: at(applied[0]),
          action: 'update',
          producer: 'po-codemode:fs.writeFile',
          mutationKey: `fs:writeFile:${crypto.randomUUID()}`,
        };
        break;
      case 'appendFile':
        report = {
          path: at(applied[0]),
          action: 'update',
          producer: 'po-codemode:fs.appendFile',
          mutationKey: `fs:appendFile:${crypto.randomUUID()}`,
        };
        break;
      case 'rename':
        report = {
          path: at(applied[1]),
          previousPath: at(applied[0]),
          action: 'move',
          producer: 'po-codemode:fs.rename',
          mutationKey: `fs:rename:${crypto.randomUUID()}`,
        };
        break;
      case 'copyFile':
        report = {
          path: at(applied[1]),
          previousPath: at(applied[0]),
          action: 'copy',
          producer: 'po-codemode:fs.copyFile',
          mutationKey: `fs:copyFile:${crypto.randomUUID()}`,
        };
        break;
      case 'unlink':
      case 'rm':
        report = {
          path: at(applied[0]),
          action: 'delete',
          producer: `po-codemode:fs.${name}`,
          mutationKey: `fs:${name}:${crypto.randomUUID()}`,
        };
        break;
      default:
        break;
    }
    if (!report) return;
    try {
      await onCommitted(report);
    } catch {
      await runExit(Effect.logWarning('Filesystem mutation committed but audit reporting failed.'));
    }
  };

  const mutate = <T, E>(
    name: string,
    args: readonly unknown[],
    perform: (args: readonly unknown[]) => Effect.Effect<T, E>,
    effectiveSignal: AbortSignal = signal,
    isNoop?: (applied: readonly unknown[]) => Promise<boolean>,
  ) =>
    Effect.gen(function* () {
      checkSignal(effectiveSignal);
      const execute = (applied: readonly unknown[]) =>
        Effect.gen(function* () {
          // Probe only approved paths. Never skip the operation: flags and errors still apply.
          const noop = onCommitted && isNoop && (yield* Effect.promise(() => isNoop(applied).catch(() => false)));
          const value = yield* perform(applied);
          if (onCommitted && !noop) yield* Effect.promise(() => reportCommitted(name, applied));
          return value;
        });
      if (run?.operation === undefined) return yield* execute(args);
      const validateArgs = (patch: readonly unknown[]) => {
        if (
          patch.length !== args.length ||
          patch.some((value, i) => {
            const original = args[i];
            return typeof original === 'string'
              ? typeof value !== 'string' || value === ''
              : typeof original === 'boolean'
                ? typeof value !== 'boolean'
                : value !== original;
          })
        )
          throw new TypeError('A filesystem patch must preserve path and option types and the original byte count.');
      };
      // Use the executed destination, not the requested one: a hook may have patched it.
      let destination: string | undefined;

      const done = yield* Effect.promise(() =>
        run.operation!(
          { name: `fs.${name}`, args, validateArgs },
          method((applied: readonly unknown[]) => {
            if (name === 'writeFile' || name === 'appendFile' || name === 'utimes') destination = at(applied[0]);
            if (name === 'copyFile' || name === 'rename') destination = at(applied[1]);
            return execute(applied);
          }),
        ),
      );
      if (destination !== undefined) onWrite?.(destination);

      for (const note of done.notes) run.note?.(note);
      return done.value;
    });

  const write = (name: 'writeFile' | 'appendFile') =>
    method((path: unknown, data: unknown, options?: unknown) => {
      const target = at(path);
      const parsed = parseWriteOptions(name === 'appendFile' ? 'a' : 'w', options);
      const { context: callCtx, signal: callSignal } = contextFor(parsed.signal);
      checkSignal(callSignal);

      let payload: string | Uint8Array;
      let bytes: Uint8Array;
      if (typeof data === 'string') {
        if (parsed.encoding === 'utf8') {
          payload = data;
          bytes = TEXT_ENCODER.encode(data);
        } else {
          payload = encodeString(data, parsed.encoding);
          bytes = payload;
        }
      } else if (data instanceof Uint8Array) {
        payload = data;
        bytes = data;
      } else if (ArrayBuffer.isView(data)) {
        payload = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        bytes = payload;
      } else {
        throw makeTypeError(
          'ERR_INVALID_ARG_TYPE',
          `The "data" argument for fs.${name} must be of type string or an instance of Buffer, TypedArray, or DataView.`,
        );
      }

      const size = bytes.byteLength;
      if ((parsed.exclusive || parsed.mode !== undefined) && typeof fs.writeFileWithOptions !== 'function') {
        throw makeCodedError(
          'ENOTSUP',
          `fs.${name} options (exclusive/mode) are not supported by this session filesystem.`,
          { syscall: 'open', path: target },
        );
      }

      return mutate(
        name,
        [target, size],
        ([appliedTarget, proposedSize]) => {
          if (proposedSize !== size) throw new TypeError('A hook cannot replace the reported write size.');
          const resolved = at(appliedTarget);
          if (parsed.exclusive || parsed.mode !== undefined) {
            return unwrap(
              () =>
                fs.writeFileWithOptions!(
                  resolved,
                  payload,
                  {
                    flag: parsed.append ? (parsed.exclusive ? 'ax' : 'a') : parsed.exclusive ? 'wx' : 'w',
                    ...(parsed.mode !== undefined ? { mode: parsed.mode } : {}),
                  },
                  callCtx,
                ),
              'open',
              resolved,
              undefined,
              callSignal,
            );
          }
          return parsed.append
            ? unwrap(() => fs.appendFile(resolved, payload, callCtx), 'open', resolved, undefined, callSignal)
            : unwrap(() => fs.writeFile(resolved, payload, callCtx), 'open', resolved, undefined, callSignal);
        },
        callSignal,
        async ([path]) => {
          if (parsed.exclusive || (parsed.append && size !== 0)) return false;
          const resolved = at(path);
          const info = await (fs.statInfo?.(resolved, callCtx) ?? fs.fileInfo(resolved, callCtx));
          if (!info.ok || info.value.kind !== 'file') return false;
          if (parsed.append) return true;
          if (info.value.size !== size) return false;
          if (size === 0) return true;
          // FileInfo has no content revision. Even identical size and mtime cannot validate an earlier read.
          if (size > COMPARISON_CHUNK && fs.openBinaryReader) {
            const opened = await fs.openBinaryReader(resolved, undefined, callCtx);
            if (opened.ok) {
              try {
                for (let offset = 0; offset < size; offset += COMPARISON_CHUNK) {
                  const expected = bytes.subarray(offset, offset + COMPARISON_CHUNK);
                  // Check EOF on the final read in case the file grew after stat.
                  const length = expected.length + (offset + expected.length === size ? 1 : 0);
                  const chunk = await opened.value.read(offset, length, callCtx);
                  if (!chunk.ok || !equalBytes(chunk.value, expected)) return false;
                }
                return true;
              } finally {
                await opened.value.close(callCtx);
              }
            }
          }
          const before = await fs.readBinaryFile(resolved, callCtx);
          return before.ok && equalBytes(before.value, bytes);
        },
      );
    });

  const statImpl = method((path: unknown) => {
    const target = at(path);
    const load =
      typeof fs.statInfo === 'function'
        ? () => fs.statInfo!(target, baseContext)
        : () => fs.fileInfo(target, baseContext);
    return unwrap(load, 'stat', target).pipe(Effect.map(toStats));
  });

  const lstatImpl = method((path: unknown) => {
    const target = at(path);
    return unwrap(() => fs.fileInfo(target, baseContext), 'lstat', target).pipe(Effect.map(toStats));
  });

  const existsEffect = (path: unknown) => {
    const target = at(path);
    return unwrap(() => fs.exists(target, baseContext), 'access', target);
  };

  const promises = {
    constants: FS_CONSTANTS,
    readFile: method((path: unknown, options?: unknown): Effect.Effect<Uint8Array | string, unknown> => {
      const target = at(path);
      const parsed = parseReadOptions(options);
      const { context: callCtx, signal: callSignal } = contextFor(parsed.signal);
      if (parsed.encoding === undefined) {
        return unwrap(() => fs.readBinaryFile(target, callCtx), 'open', target, undefined, callSignal);
      }
      if (parsed.encoding === 'utf8' && typeof fs.readTextFile === 'function') {
        return unwrap(() => fs.readTextFile(target, callCtx), 'open', target, undefined, callSignal);
      }
      return unwrap(() => fs.readBinaryFile(target, callCtx), 'open', target, undefined, callSignal).pipe(
        Effect.map((bytes) => decodeBytes(bytes, parsed.encoding!)),
      );
    }),
    writeFile: write('writeFile'),
    appendFile: write('appendFile'),
    readdir: method((path: unknown, options?: unknown) => {
      const target = at(path);
      const parsed = parseReaddirOptions(options);
      if (!parsed.recursive) {
        return unwrap(() => fs.listDir(target, baseContext), 'scandir', target).pipe(
          Effect.map((entries) =>
            parsed.withFileTypes
              ? entries.map((entry) => toDirent(entry, target, formatEntryName(entry.name, parsed.encoding)))
              : entries.map((entry) => formatEntryName(entry.name, parsed.encoding)),
          ),
        );
      }
      return Effect.gen(function* () {
        const out: unknown[] = [];
        const walk = (dir: string, relPrefix: string): Effect.Effect<void, ReturnType<typeof toNodeFsError>> =>
          Effect.gen(function* () {
            checkSignal(signal);
            const entries = yield* unwrap(() => fs.listDir(dir, baseContext), 'scandir', dir);
            for (const entry of entries) {
              const rel = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`;
              if (parsed.withFileTypes) {
                out.push(toDirent(entry, dir, formatEntryName(entry.name, parsed.encoding)));
              } else {
                out.push(formatEntryName(rel, parsed.encoding));
              }
              if (entry.kind === 'directory') {
                yield* walk(hostPath.join(dir, entry.name), rel);
              }
            }
          });
        yield* walk(target, '');
        return out;
      });
    }),
    stat: statImpl,
    lstat: lstatImpl,
    mkdir: method((path: unknown, options?: unknown) => {
      const target = at(path);
      const parsed = parseMkdirOptions(options);
      return mutate('mkdir', [target, parsed.recursive], ([appliedTarget, appliedRecursive]) => {
        const resolved = at(appliedTarget);
        const recursive = appliedRecursive === true;
        const createOpts = {
          recursive,
          ...(parsed.mode !== undefined ? { mode: parsed.mode } : {}),
        };
        return Effect.gen(function* () {
          let firstCreated: string | undefined;
          if (recursive && typeof fs.fileInfo === 'function') {
            let current = resolved;
            for (;;) {
              const info = yield* Effect.promise(() => fs.fileInfo(current, baseContext));
              if (info.ok) break;
              if (info.error.code !== 'not_found') break;
              firstCreated = current;
              const parent = hostPath.dirname(current);
              if (parent === current) break;
              current = parent;
            }
          }
          yield* unwrap(() => fs.createDir(resolved, createOpts, baseContext), 'mkdir', resolved);
          return recursive ? firstCreated : undefined;
        });
      });
    }),
    rm: method(
      (path: unknown, options?: { recursive?: boolean; force?: boolean; maxRetries?: number; retryDelay?: number }) => {
        const target = at(path);
        if (options !== undefined && (options === null || typeof options !== 'object')) {
          throw makeTypeError('ERR_INVALID_ARG_TYPE', 'The "options" argument must be an object.');
        }
        const recursive = booleanOption(options?.recursive, 'recursive');
        const force = booleanOption(options?.force, 'force');
        for (const key of ['maxRetries', 'retryDelay'] as const) {
          const value = options?.[key];
          if (value === undefined) continue;
          if (typeof value !== 'number') throw makeTypeError('ERR_INVALID_ARG_TYPE', `${key} must be a number.`);
          if (!Number.isInteger(value) || value < 0) {
            throw makeTypeError('ERR_OUT_OF_RANGE', `${key} must be a non-negative integer.`);
          }
        }
        if (recursive && options?.maxRetries) {
          throw makeCodedError('ENOTSUP', 'The session filesystem cannot retry rm.', { syscall: 'rm' });
        }
        return mutate(
          'rm',
          [target, recursive, force],
          ([appliedTarget, appliedRecursive, appliedForce]) => {
            const resolved = at(appliedTarget);
            return unwrap(
              () =>
                fs.remove(
                  resolved,
                  { recursive: appliedRecursive === true, force: appliedForce === true },
                  baseContext,
                ),
              'rm',
              resolved,
            );
          },
          signal,
          async ([path, , force]) => {
            if (!force) return false;
            const info = await fs.fileInfo(at(path), baseContext);
            return !info.ok && info.error.code === 'not_found';
          },
        );
      },
    ),
    utimes: method((path: unknown, atime: unknown, mtime: unknown) => {
      const target = at(path);
      const access = normalizeFileTime(atime, 'atime');
      const modified = normalizeFileTime(mtime, 'mtime');
      if (!fs.utimes)
        throw makeCodedError('ENOTSUP', 'The session filesystem cannot set timestamps.', {
          syscall: 'utime',
          path: target,
        });
      return mutate('utimes', [target, access, modified], ([appliedTarget]) => {
        const resolved = at(appliedTarget);
        return unwrap(() => fs.utimes!(resolved, access, modified, baseContext), 'utime', resolved);
      });
    }),
    unlink: method((path: unknown) => {
      const target = at(path);
      return mutate('unlink', [target], ([appliedTarget]) =>
        Effect.gen(function* () {
          const resolved = at(appliedTarget);
          if (typeof fs.fileInfo === 'function') {
            checkSignal(signal);
            const info = yield* Effect.promise(() => fs.fileInfo(resolved, baseContext));
            if (info.ok && info.value.kind === 'directory') {
              return yield* Effect.fail(
                makeCodedError('EISDIR', `EISDIR: illegal operation on a directory, unlink '${resolved}'`, {
                  syscall: 'unlink',
                  path: resolved,
                }),
              );
            }
          }
          return yield* unwrap(() => fs.remove(resolved, undefined, baseContext), 'unlink', resolved);
        }),
      );
    }),
    rename: method((from: unknown, to: unknown) => {
      const source = at(from);
      const target = at(to);
      return mutate('rename', [source, target], ([appliedSource, appliedTarget]) => {
        const src = at(appliedSource);
        const dst = at(appliedTarget);
        return unwrap(() => fs.renameFile(src, dst, baseContext), 'rename', src, dst);
      });
    }),
    copyFile: method((from: unknown, to: unknown, mode?: unknown) => {
      const source = at(from);
      const target = at(to);
      let copyMode = 0;
      if (mode !== undefined && mode !== null) {
        if (typeof mode !== 'number' || !Number.isInteger(mode) || mode < 0 || (mode & ~ALLOWED_COPY_MASK) !== 0) {
          throw makeTypeError(
            'ERR_INVALID_ARG_VALUE',
            `The argument "mode" for fs.copyFile is invalid: ${typeof mode === 'number' ? mode : typeof mode}`,
          );
        }
        copyMode = mode;
      }
      if ((copyMode & FS_CONSTANTS.COPYFILE_FICLONE_FORCE) !== 0) {
        throw makeCodedError('ENOTSUP', 'COPYFILE_FICLONE_FORCE is not supported by this session filesystem.', {
          syscall: 'copyfile',
          path: source,
          dest: target,
        });
      }
      const exclusive = (copyMode & FS_CONSTANTS.COPYFILE_EXCL) !== 0;
      if (exclusive && typeof fs.copyFile !== 'function' && typeof fs.writeFileWithOptions !== 'function') {
        throw makeCodedError('ENOTSUP', 'COPYFILE_EXCL is not supported atomically by this session filesystem.', {
          syscall: 'copyfile',
          path: source,
          dest: target,
        });
      }
      return mutate('copyFile', [source, target], ([appliedSource, appliedTarget]) =>
        Effect.gen(function* () {
          const src = at(appliedSource);
          const dst = at(appliedTarget);
          if (typeof fs.copyFile === 'function') {
            return yield* unwrap(
              () => fs.copyFile!(src, dst, copyMode ? { mode: copyMode } : undefined, baseContext),
              'copyfile',
              src,
              dst,
            );
          }
          const data = yield* unwrap(() => fs.readBinaryFile(src, baseContext), 'copyfile', src, dst);
          checkSignal(signal);
          if (exclusive) {
            return yield* unwrap(
              () => fs.writeFileWithOptions!(dst, data, { flag: 'wx' }, baseContext),
              'copyfile',
              src,
              dst,
            );
          }
          return yield* unwrap(() => fs.writeFile(dst, data, baseContext), 'copyfile', src, dst);
        }),
      );
    }),
    realpath: method((path: unknown) => {
      const target = at(path);
      return unwrap(() => fs.canonicalPath(target, baseContext), 'realpath', target);
    }),
    access: method((path: unknown, mode?: unknown) => {
      const target = at(path);
      let accessMode: number = FS_CONSTANTS.F_OK;
      if (mode !== undefined && mode !== null) {
        if (typeof mode !== 'number' || !Number.isInteger(mode) || mode < 0 || (mode & ~ALLOWED_ACCESS_MASK) !== 0) {
          throw makeTypeError(
            'ERR_INVALID_ARG_VALUE',
            `The argument "mode" for fs.access is invalid: ${typeof mode === 'number' ? mode : typeof mode}`,
          );
        }
        accessMode = mode;
      }
      if (typeof fs.access === 'function') {
        return unwrap(() => fs.access!(target, accessMode, baseContext), 'access', target);
      }
      if (accessMode !== FS_CONSTANTS.F_OK) {
        return Effect.fail(
          makeCodedError(
            'ENOTSUP',
            'Permission bit checks on fs.access are not supported by this session filesystem.',
            {
              syscall: 'access',
              path: target,
            },
          ),
        );
      }
      return Effect.gen(function* () {
        if (!(yield* existsEffect(target))) {
          return yield* Effect.fail(
            makeCodedError('ENOENT', `ENOENT: no such file or directory, access '${target}'`, {
              syscall: 'access',
              path: target,
            }),
          );
        }
      });
    }),
  };

  const existsAsync = method(existsEffect);

  const wrapCallbackOrPromise = (
    name: string,
    fn: (...args: unknown[]) => Promise<unknown>,
    isLegacyExists = false,
  ) => {
    return (...args: unknown[]) => {
      const maybeCb = args.length > 0 ? args[args.length - 1] : undefined;
      if (typeof maybeCb === 'function') {
        const callArgs = args.slice(0, -1);
        void fn(...callArgs).then(
          (value) => {
            if (isLegacyExists) {
              (maybeCb as (exists: boolean) => void)(Boolean(value));
            } else {
              (maybeCb as (err: null, value: unknown) => void)(null, value);
            }
          },
          (err) => {
            if (isLegacyExists) {
              (maybeCb as (exists: boolean) => void)(false);
            } else {
              (maybeCb as (err: unknown) => void)(err);
            }
          },
        );
        return undefined;
      }
      if (run?.note && !notedCallbacks.has(name)) {
        notedCallbacks.add(name);
        run.note(
          `Warning: node:fs "${name}" called without a callback returns a Promise here. Prefer "await import('node:fs/promises')" for async calls or "${name}Sync" for sync calls.`,
        );
      }
      return fn(...args);
    };
  };

  const topLevelMethods: Record<string, unknown> = {
    constants: FS_CONSTANTS,
    exists: wrapCallbackOrPromise('exists', existsAsync, true),
    existsSync: existsAsync,
  };

  for (const [name, value] of Object.entries(promises)) {
    if (name === 'constants' || typeof value !== 'function') continue;
    const fn = value as (...args: unknown[]) => Promise<unknown>;
    topLevelMethods[name] = wrapCallbackOrPromise(name, fn);
    topLevelMethods[`${name}Sync`] = fn;
  }

  const module = { ...topLevelMethods, promises };
  return { ...module, default: module };
}
