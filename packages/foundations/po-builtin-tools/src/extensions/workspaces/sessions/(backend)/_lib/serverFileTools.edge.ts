import type { PoHeadlessTool, PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import {
  BACKGROUND_CONTEXT,
  fileMutationRunner,
  FileError,
  suggestLookupPaths,
  getOrThrow,
  withAbortSignal,
  type FileSystem,
} from '@agimon-ai/po-core/platform';
import { forModel } from '@agimon-ai/po-core/toolOutput';
import { displayPath, type FileTagCrypto, type ResolveInputPathOptions } from '@agimon-ai/po-hashline/files';
import { formatSize, truncateHead } from '@agimon-ai/po-hashline/truncate';
import { Cause, Effect, Fiber, Path, Result } from 'effect';
import { minimatch } from 'minimatch';

import { FileToolOperationError } from '../../../../../dataTypes/FileToolOperationError';
import {
  EdgeFindParamsSchema,
  EdgeLsParamsSchema,
  EdgeWriteParamsSchema,
  type EdgeFindParams,
  type EdgeLsParams,
  type EdgeWriteParams,
} from '../../../../../schemas/edgeFileTools';
import { executeFileTool } from '../../../../../services/fileTools';
import type { FileSystemResolver, FileToolInvocation } from '../../../../../services/fileTools/type';
export type { FileSystemResolver } from '../../../../../services/fileTools/type';
import { appendWriteHashline, WRITE_HASHLINE_GUIDELINE } from '../../../../../services/fileTools/writeResult';

// Pi's write, find and ls run on the host filesystem (find spawns fd). On the edge they run on the
// session's po/fs instead, with the same parameter names and output shape.

const LS_DEFAULT_LIMIT = 500;
const FIND_DEFAULT_LIMIT = 1000;
const MAX_OUTPUT_BYTES = 50 * 1024;
const CODEMODE_MAX_BYTES = 1 * 1024 * 1024;
const MAX_WALKED_DIRECTORIES = 10_000;
const NODE_MODULES = 'node_modules';
const ABORTED = 'Operation aborted';
const encoder = new TextEncoder();

type IoContext = Parameters<FileSystem['listDir']>[1];

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error(ABORTED);
}

function ioContext(signal: AbortSignal | undefined): IoContext {
  return signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
}

function byteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

function listingResult(
  lines: readonly string[],
  limitNotice: string | undefined,
  maxBytes: number,
): PoHeadlessToolResult {
  const truncation = truncateHead(lines.join('\n'), { maxBytes, maxLines: Number.MAX_SAFE_INTEGER });
  const notices = [limitNotice, truncation.truncated ? `${formatSize(maxBytes)} limit reached` : undefined].filter(
    (notice): notice is string => notice !== undefined,
  );
  return {
    content: [
      {
        type: 'text',
        text: notices.length > 0 ? `${truncation.content}\n\n[${notices.join('. ')}]` : truncation.content,
      },
    ],
    details:
      notices.length > 0
        ? {
            truncated: truncation.truncated,
            limitReached: limitNotice !== undefined,
            ...(truncation.truncated ? { truncation } : {}),
          }
        : undefined,
  };
}

function listDirectory(
  paths: Pick<Path.Path, 'join' | 'dirname' | 'basename'>,
  filesystem: FileSystem,
  path: string,
  root = false,
) {
  return Effect.tryPromise({
    try: (signal) => directoryEntries(paths, filesystem, path, ioContext(signal), root),
    catch: (cause) => new FileToolOperationError({ cause }),
  });
}
async function directoryEntries(
  paths: Pick<Path.Path, 'join' | 'dirname' | 'basename'>,
  filesystem: FileSystem,
  path: string,
  context: IoContext,
  root: boolean,
) {
  const listed = await filesystem.listDir(path, context);
  if (listed.ok) return listed.value;
  if (root && listed.error.code === 'not_found') {
    const hint = await suggestLookupPaths(filesystem, path, 'directory', context, paths);
    throw Object.assign(
      new FileError({ code: 'not_found', message: 'Path not found: ' + path + hint, path, cause: listed.error }),
      {
        lookupHint: hint,
      },
    );
  }
  if (listed.error.code === 'not_found') throw new Error(`Path not found: ${path}`);
  if (listed.error.code === 'not_directory') throw new Error(`Not a directory: ${path}`);
  throw listed.error;
}

export function createServerWriteTool(
  invocation: FileToolInvocation,
  resolveFileSystem?: FileSystemResolver,
  paths?: Path.Path,
  hostCrypto?: FileTagCrypto,
  _hostRuntime?: ResolveInputPathOptions,
): PoHeadlessTool<typeof EdgeWriteParamsSchema> {
  return {
    name: 'write',
    label: 'write',
    description:
      "Write content to a file in the session workspace. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories. Returns the new @file hash and line anchors. Files are limited to 1 MiB.",
    promptSnippet: 'Create or overwrite files',
    promptGuidelines: [WRITE_HASHLINE_GUIDELINE],
    parameters: EdgeWriteParamsSchema,
    execute(_toolCallId, { path, content }: EdgeWriteParams, signal, _onUpdate, execution) {
      return executeFileTool(invocation, 'write', signal, resolveFileSystem, (fs, adapt) => {
        if (!fs) return Effect.fail(new Cause.UnknownError(new Error('The write tool has no session filesystem.')));
        return Effect.flatMap(Path.Path, (pathService) =>
          adapt((operationSignal) => {
            const effectivePaths = paths ?? pathService;
            const target = effectivePaths.resolve(execution.cwd, path);
            const context = ioContext(operationSignal);
            return fileMutationRunner.forKey(target)(async () => {
              if (!hostCrypto) throw new Error('Host Crypto service is unavailable.');
              throwIfAborted(operationSignal);
              getOrThrow(await fs.createDir(effectivePaths.dirname(target), { recursive: true }, context));
              throwIfAborted(operationSignal);
              getOrThrow(await fs.writeFile(target, content, context));
              return appendWriteHashline(
                { content: [{ type: 'text', text: `Successfully wrote ${byteLength(content)} bytes to ${path}` }] },
                displayPath(target, execution.cwd, effectivePaths),
                content,
                hostCrypto,
                { forModel: forModel(execution), maxBytes: CODEMODE_MAX_BYTES },
              );
            });
          }),
        ).pipe(Effect.provide(Path.layer));
      });
    },
  };
}

export function createServerLsTool(
  invocation: FileToolInvocation,
  paths: Pick<Path.Path, 'join' | 'resolve' | 'dirname' | 'basename'>,
  resolveFileSystem?: FileSystemResolver,
): PoHeadlessTool<typeof EdgeLsParamsSchema> {
  return {
    name: 'ls',
    label: 'ls',
    description: `List a directory in the session workspace. Returns entries sorted alphabetically, with '/' suffix for directories. Includes dotfiles. Output is truncated to ${LS_DEFAULT_LIMIT} entries or ${MAX_OUTPUT_BYTES / 1024}KB (whichever is hit first). Files are limited to 1 MiB.`,
    promptSnippet: 'List directory contents',
    parameters: EdgeLsParamsSchema,
    executionMode: 'parallel',
    execute(_toolCallId, { path, limit }: EdgeLsParams, signal, _onUpdate, execution) {
      return executeFileTool(invocation, 'ls', signal, resolveFileSystem, (fs) => {
        if (!fs) return Effect.fail(new Cause.UnknownError(new Error('The ls tool has no session filesystem.')));
        return Effect.gen(function* () {
          const target = paths.resolve(execution.cwd, path || '.');
          const isForModel = forModel(execution);
          const effectiveLimit = limit ?? (isForModel ? LS_DEFAULT_LIMIT : Number.MAX_SAFE_INTEGER);
          const entries = yield* listDirectory(paths, fs, target, true);

          const names = entries
            .map((entry) => (entry.kind === 'directory' ? `${entry.name}/` : entry.name))
            .sort((left, right) => left.toLowerCase().localeCompare(right.toLowerCase()));
          if (names.length === 0) return { content: [{ type: 'text' as const, text: '(empty directory)' }] };
          const limited = names.length > effectiveLimit;
          return listingResult(
            limited ? names.slice(0, effectiveLimit) : names,
            limited ? `${effectiveLimit} entries limit reached. Use limit=${effectiveLimit * 2} for more` : undefined,
            isForModel ? MAX_OUTPUT_BYTES : CODEMODE_MAX_BYTES,
          );
        }).pipe(Effect.provide(Path.layer));
      });
    },
  };
}

/** fd semantics: a bare pattern matches the basename, a pattern with a slash matches the path anywhere below. */
function findMatcher(pattern: string): (path: string) => boolean {
  if (!pattern.includes('/')) return (path) => minimatch(path, pattern, { dot: true, matchBase: true });
  const anchored = pattern.startsWith('/') || pattern.startsWith('**/') || pattern === '**';
  const effective = anchored ? pattern : `**/${pattern}`;
  return (path) => minimatch(path, effective, { dot: true });
}

export function createServerFindTool(
  invocation: FileToolInvocation,
  paths: Pick<Path.Path, 'join' | 'relative' | 'resolve' | 'sep' | 'basename' | 'dirname'>,
  resolveFileSystem?: FileSystemResolver,
): PoHeadlessTool<typeof EdgeFindParamsSchema> {
  return {
    name: 'find',
    label: 'find',
    description: `Search the session workspace for files by glob pattern. Returns matching file paths relative to the search directory. Skips node_modules and dot-directories unless the pattern names them. Output is truncated to ${FIND_DEFAULT_LIMIT} results or ${MAX_OUTPUT_BYTES / 1024}KB (whichever is hit first). Files are limited to 1 MiB.`,
    promptSnippet: 'Find files by glob pattern',
    parameters: EdgeFindParamsSchema,
    executionMode: 'parallel',
    execute(_toolCallId, { pattern, path, limit }: EdgeFindParams, signal, _onUpdate, execution) {
      return executeFileTool(invocation, 'find', signal, resolveFileSystem, (fs) => {
        if (!fs) return Effect.fail(new Cause.UnknownError(new Error('The find tool has no session filesystem.')));
        return Effect.gen(function* () {
          const root = paths.resolve(execution.cwd, path || '.');
          const isForModel = forModel(execution);
          const effectiveLimit = limit ?? (isForModel ? FIND_DEFAULT_LIMIT : Number.MAX_SAFE_INTEGER);
          const matches = findMatcher(pattern);
          const walkNodeModules = pattern.includes(NODE_MODULES);
          const walkDotDirectories = /(?:^|\/)\./u.test(pattern);

          // ponytail: .gitignore is not honoured here, unlike Pi's fd-backed find; the skip rules above stand in for it.
          const results: string[] = [];
          const pending = [root];
          // One foreground read plus three child fibers. Only surface errors when DFS visits the path.
          const prefetched = new Map<
            string,
            Fiber.Fiber<Result.Result<Awaited<ReturnType<typeof directoryEntries>>, FileToolOperationError>>
          >();
          let walked = 0;
          let resultLimitReached = false;
          let walkLimitReached = false;
          while (pending.length > 0 && !resultLimitReached) {
            if (walked + prefetched.size >= MAX_WALKED_DIRECTORIES && !prefetched.has(pending[pending.length - 1])) {
              walkLimitReached = true;
              break;
            }
            const directory = pending.pop() as string;
            walked++;
            const current = prefetched.get(directory);
            prefetched.delete(directory);
            const slots = Math.min(3, MAX_WALKED_DIRECTORIES - walked);
            for (const sibling of pending.slice(-3).reverse()) {
              if (prefetched.size >= slots) break;
              if (prefetched.has(sibling)) continue;
              const read = yield* Effect.forkChild(Effect.result(listDirectory(paths, fs, sibling)), {
                startImmediately: true,
              });
              prefetched.set(sibling, read);
            }
            const cached = current ? yield* Fiber.join(current) : undefined;
            if (cached && Result.isFailure(cached)) return yield* cached.failure;
            const entries = cached ? cached.success : yield* listDirectory(paths, fs, directory, directory === root);
            const subdirectories: string[] = [];
            for (const entry of [...entries].sort((left, right) => left.name.localeCompare(right.name))) {
              const display = paths.relative(root, entry.path);
              const isDirectory = entry.kind === 'directory';
              if (matches(display)) {
                if (results.length >= effectiveLimit) {
                  resultLimitReached = true;
                  break;
                }
                results.push(isDirectory ? `${display}/` : display);
              }
              if (!isDirectory) continue;
              if (entry.name === NODE_MODULES && !walkNodeModules) continue;
              if (entry.name.startsWith('.') && !walkDotDirectories) continue;
              subdirectories.push(entry.path);
            }
            pending.push(...subdirectories.reverse());
          }

          if (results.length === 0)
            return { content: [{ type: 'text' as const, text: 'No files found matching pattern' }] };
          const notices = [
            resultLimitReached ? `${effectiveLimit} results limit reached` : undefined,
            walkLimitReached ? `Stopped after ${MAX_WALKED_DIRECTORIES} directories; narrow the path` : undefined,
          ].filter((notice): notice is string => notice !== undefined);
          return listingResult(
            results,
            notices.length > 0 ? notices.join('. ') : undefined,
            isForModel ? MAX_OUTPUT_BYTES : CODEMODE_MAX_BYTES,
          );
        });
      });
    },
  };
}
