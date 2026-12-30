import {
  toPoHeadlessToolResult,
  type PoHeadlessExecutionContext,
  type PoHeadlessTool,
  type PoHeadlessToolResult,
} from '@agimon-ai/po-core/headless';
import {
  BACKGROUND_CONTEXT,
  FileError,
  suggestLookupPaths,
  withAbortSignal,
  type FileSystem,
} from '@agimon-ai/po-core/platform';
import { forModel } from '@agimon-ai/po-core/toolOutput';
import {
  displayPath,
  resolveInputPath,
  type FileTagCrypto,
  type ResolveInputPathOptions,
} from '@agimon-ai/po-hashline/files';
import { formatSize, truncateHead } from '@agimon-ai/po-hashline/truncate';
import {
  createWriteToolDefinition,
  createWriteTool,
  createFindToolDefinition,
  createFindTool,
  createLsToolDefinition,
  createLsTool,
} from '@earendil-works/pi-coding-agent';
import type { Path } from 'effect';
import { minimatch } from 'minimatch';
import type { TSchema } from 'typebox';

import { executeFileTool } from '../../../../../services/fileTools';
import type { FileSystemResolver, FileToolInvocation } from '../../../../../services/fileTools/type';
export type { FileSystemResolver } from '../../../../../services/fileTools/type';
import { appendWriteHashline, WRITE_HASHLINE_GUIDELINE } from '../../../../../services/fileTools/writeResult';

// Preserve the SDK schemas and prompt guidance, but never import terminal renderers
// into Po's native tool declarations. Execution resolves cwd for each call, including
// a child session or a session whose working directory differs from process.cwd().

const CODEMODE_MAX_BYTES = 2 * 1024 * 1024;
const BOUNDED_CODEMODE_MAX_BYTES = 1 * 1024 * 1024;
const MAX_WALKED_DIRECTORIES = 10_000;
const NODE_MODULES = 'node_modules';

function closeSchema<T extends TSchema>(schema: T): T {
  return { ...schema, additionalProperties: false } as T;
}

function codemodeMaxBytes(execution: PoHeadlessExecutionContext): number {
  const bounded = execution.caller === 'child' || execution.restrictedTools !== undefined;
  return bounded ? BOUNDED_CODEMODE_MAX_BYTES : CODEMODE_MAX_BYTES;
}

function codemodeListingResult(
  lines: readonly string[],
  maxBytes: number,
  limitNotice: string | undefined,
): PoHeadlessToolResult {
  const truncation = truncateHead(lines.join('\n'), { maxBytes, maxLines: Number.MAX_SAFE_INTEGER });
  const notices = [limitNotice, truncation.truncated ? `${formatSize(maxBytes)} limit reached` : undefined].filter(
    (notice): notice is string => notice !== undefined,
  );
  const text = notices.length > 0 ? `${truncation.content}\n\n[${notices.join('. ')}]` : truncation.content;
  const details =
    notices.length > 0
      ? {
          ...(truncation.truncated ? { truncation } : {}),
          ...(limitNotice !== undefined ? { limitReached: true } : {}),
        }
      : undefined;
  return { content: [{ type: 'text', text }], details };
}

function findMatcher(pattern: string): (relativePath: string) => boolean {
  if (!pattern.includes('/')) return (relativePath) => minimatch(relativePath, pattern, { dot: true, matchBase: true });
  const anchored = pattern.startsWith('/') || pattern.startsWith('**/') || pattern === '**';
  const effective = anchored ? pattern : `** /${pattern}`.replace(' ', '');
  return (relativePath) => minimatch(relativePath, effective, { dot: true });
}

async function runCodemodeLs(
  paths: Pick<Path.Path, 'sep' | 'resolve' | 'relative' | 'isAbsolute' | 'join' | 'dirname' | 'basename'>,
  fs: FileSystem,
  cwd: string,
  targetPath: string | undefined,
  limit: number | undefined,
  maxBytes: number,
  signal: AbortSignal,
): Promise<PoHeadlessToolResult> {
  if (signal.aborted) throw new Error('Operation aborted');
  const resolved = resolveInputPath(targetPath || '.', cwd, paths);
  const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
  const listed = await fs.listDir(resolved, context);
  if (!listed.ok) throw listed.error;
  if (signal.aborted) throw new Error('Operation aborted');
  const names = listed.value
    .map((entry) => (entry.kind === 'directory' ? `${entry.name}/` : entry.name))
    .sort((left, right) => left.toLowerCase().localeCompare(right.toLowerCase()));
  if (names.length === 0) return { content: [{ type: 'text', text: '(empty directory)' }] };
  const limited = limit !== undefined && names.length > limit;
  return codemodeListingResult(
    limited ? names.slice(0, limit) : names,
    maxBytes,
    limited ? `${limit} entries limit reached. Use limit=${limit * 2} for more` : undefined,
  );
}

async function runCodemodeFind(
  fs: FileSystem,
  paths: Pick<Path.Path, 'sep' | 'resolve' | 'relative' | 'isAbsolute' | 'join' | 'dirname' | 'basename'>,
  cwd: string,
  pattern: string,
  targetPath: string | undefined,
  limit: number | undefined,
  maxBytes: number,
  signal: AbortSignal,
): Promise<PoHeadlessToolResult> {
  if (signal.aborted) throw new Error('Operation aborted');
  const root = resolveInputPath(targetPath || '.', cwd, paths);
  const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
  const matches = findMatcher(pattern);
  const walkNodeModules = pattern.includes(NODE_MODULES);
  const walkDotDirectories = /(?:^|\/)\./u.test(pattern);
  const results: string[] = [];
  const pending = [root];
  let walked = 0;
  let resultLimitReached = false;
  let walkLimitReached = false;

  while (pending.length > 0 && !resultLimitReached) {
    if (signal.aborted) throw new Error('Operation aborted');
    if (walked >= MAX_WALKED_DIRECTORIES) {
      walkLimitReached = true;
      break;
    }
    const directory = pending.pop()!;
    walked++;
    const listed = await fs.listDir(directory, context);
    if (!listed.ok) throw listed.error;
    const sorted = [...listed.value].sort((left, right) => left.name.localeCompare(right.name));
    const subdirectories: string[] = [];
    for (const entry of sorted) {
      const fullPath = paths.join(directory, entry.name);
      const relative = paths.relative(root, fullPath).split(paths.sep).join('/');
      const isDirectory = entry.kind === 'directory';
      if (matches(relative)) {
        if (limit !== undefined && results.length >= limit) {
          resultLimitReached = true;
          break;
        }
        results.push(isDirectory ? `${relative}/` : relative);
      }
      if (!isDirectory) continue;
      if (entry.name === NODE_MODULES && !walkNodeModules) continue;
      if (entry.name.startsWith('.') && !walkDotDirectories) continue;
      subdirectories.push(fullPath);
    }
    pending.push(...subdirectories.reverse());
  }

  if (results.length === 0) return { content: [{ type: 'text', text: 'No files found matching pattern' }] };
  const notices = [
    resultLimitReached ? `${limit} results limit reached` : undefined,
    walkLimitReached ? `Stopped after ${MAX_WALKED_DIRECTORIES} directories; narrow the path` : undefined,
  ].filter((notice): notice is string => notice !== undefined);
  return codemodeListingResult(results, maxBytes, notices.length > 0 ? notices.join('. ') : undefined);
}

export function createServerWriteTool(
  invocation: FileToolInvocation,
  resolveFileSystem?: FileSystemResolver,
  paths?: Path.Path,
  hostCrypto?: FileTagCrypto,
  hostRuntime?: ResolveInputPathOptions,
): PoHeadlessTool<ReturnType<typeof createWriteToolDefinition>['parameters']> {
  const { label, description, parameters, promptSnippet, promptGuidelines } = createWriteToolDefinition('.');
  return {
    name: 'write',
    label,
    description,
    parameters: closeSchema(parameters),
    promptSnippet,
    promptGuidelines: [...(promptGuidelines ?? []), WRITE_HASHLINE_GUIDELINE],
    execute(toolCallId, parameters, signal, onUpdate, execution) {
      return executeFileTool(invocation, 'write', signal, resolveFileSystem, (_fs, adapt) =>
        adapt(async (operationSignal) => {
          const tool = createWriteTool(execution.cwd);
          const result = toPoHeadlessToolResult(
            await tool.execute(
              toolCallId,
              parameters,
              operationSignal,
              onUpdate && ((partial) => onUpdate(toPoHeadlessToolResult(partial))),
            ),
          );
          if (!hostCrypto) throw new Error('Host Crypto service is unavailable.');
          const shown = paths
            ? displayPath(resolveInputPath(parameters.path, execution.cwd, paths, hostRuntime), execution.cwd, paths)
            : parameters.path;
          return appendWriteHashline(result, shown, parameters.content, hostCrypto, {
            forModel: forModel(execution),
            maxBytes: codemodeMaxBytes(execution),
          });
        }),
      );
    },
  };
}

async function checkRoot(
  paths: Pick<Path.Path, 'sep' | 'resolve' | 'relative' | 'isAbsolute' | 'join' | 'dirname' | 'basename'>,
  fs: FileSystem | undefined,
  path: string | undefined,
  cwd: string,
  signal: AbortSignal,
) {
  if (!fs || !path) return;
  const target = resolveInputPath(path, cwd, paths);
  const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
  const info = await fs.fileInfo(target, context);
  if (info.ok) return;
  if (info.error.code !== 'not_found') throw info.error;
  const hint = await suggestLookupPaths(fs, target, 'directory', context, paths);
  throw Object.assign(
    new FileError({ code: 'not_found', message: 'Path not found: ' + target + hint, path: target, cause: info.error }),
    {
      lookupHint: hint,
    },
  );
}

export function createServerFindTool(
  invocation: FileToolInvocation,
  paths: Pick<Path.Path, 'sep' | 'resolve' | 'relative' | 'isAbsolute' | 'join' | 'dirname' | 'basename'>,
  resolveFileSystem?: FileSystemResolver,
): PoHeadlessTool<ReturnType<typeof createFindToolDefinition>['parameters']> {
  const { label, description, parameters, promptSnippet, promptGuidelines } = createFindToolDefinition('.');
  return {
    name: 'find',
    label,
    description,
    parameters: closeSchema(parameters),
    promptSnippet,
    promptGuidelines,
    execute(toolCallId, parameters, signal, onUpdate, execution) {
      return executeFileTool(invocation, 'find', signal, resolveFileSystem, (fs, adapt) =>
        adapt(async (operationSignal) => {
          await checkRoot(paths, fs, parameters.path, execution.cwd, operationSignal);
          if (!forModel(execution)) {
            if (!fs) throw new Error('The find tool has no session filesystem.');
            return runCodemodeFind(
              fs,
              paths,
              execution.cwd,
              parameters.pattern,
              parameters.path,
              parameters.limit,
              codemodeMaxBytes(execution),
              operationSignal,
            );
          }
          const tool = createFindTool(execution.cwd);
          const result = toPoHeadlessToolResult(
            await tool.execute(
              toolCallId,
              parameters,
              operationSignal,
              onUpdate && ((partial) => onUpdate(toPoHeadlessToolResult(partial))),
            ),
          );
          const details =
            result.details && typeof result.details === 'object'
              ? (result.details as Record<string, unknown>)
              : undefined;
          if (details && details['resultLimitReached'] !== undefined && details['truncated'] !== true) {
            return { ...result, details: { ...details, truncated: true } };
          }
          return result;
        }),
      );
    },
  };
}

export function createServerLsTool(
  invocation: FileToolInvocation,
  paths: Pick<Path.Path, 'sep' | 'resolve' | 'relative' | 'isAbsolute' | 'join' | 'dirname' | 'basename'>,
  resolveFileSystem?: FileSystemResolver,
): PoHeadlessTool<ReturnType<typeof createLsToolDefinition>['parameters']> {
  const { label, description, parameters, promptSnippet, promptGuidelines } = createLsToolDefinition('.');
  return {
    name: 'ls',
    label,
    description,
    parameters: closeSchema(parameters),
    promptSnippet,
    promptGuidelines,
    execute(toolCallId, parameters, signal, onUpdate, execution) {
      return executeFileTool(invocation, 'ls', signal, resolveFileSystem, (fs, adapt) =>
        adapt(async (operationSignal) => {
          await checkRoot(paths, fs, parameters.path, execution.cwd, operationSignal);
          if (!forModel(execution)) {
            if (!fs) throw new Error('The ls tool has no session filesystem.');
            return runCodemodeLs(
              paths,
              fs,
              execution.cwd,
              parameters.path,
              parameters.limit,
              codemodeMaxBytes(execution),
              operationSignal,
            );
          }
          const tool = createLsTool(execution.cwd);
          const result = toPoHeadlessToolResult(
            await tool.execute(
              toolCallId,
              parameters,
              operationSignal,
              onUpdate && ((partial) => onUpdate(toPoHeadlessToolResult(partial))),
            ),
          );
          const details =
            result.details && typeof result.details === 'object'
              ? (result.details as Record<string, unknown>)
              : undefined;
          if (details && details['entryLimitReached'] !== undefined && details['truncated'] !== true) {
            return { ...result, details: { ...details, truncated: true } };
          }
          return result;
        }),
      );
    },
  };
}
