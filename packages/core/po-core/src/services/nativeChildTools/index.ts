import { getOrThrow, type FileSystem } from '@agimon-ai/po-agent/env';
import type { PoProcessSpawner } from '@agimon-ai/po-contract';
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from '@agimon-ai/po-contract/context';
import {
  createBashTool,
  createEditTool,
  createFindTool,
  createGrepTool,
  createLsTool,
  createReadTool,
  createWriteTool,
  detectSupportedImageMimeTypeFromFile,
  DEFAULT_MAX_BYTES,
  formatSize,
  truncateLine,
  type GrepToolDetails,
} from '@earendil-works/pi-coding-agent';

export { NATIVE_TOOL_EFFECTS } from './effects';

import { Effect, type Path } from 'effect';

import type { PoBoundaryFailure } from '../../dataTypes/effectBoundaryErrors';
import { FileTooLargeError } from '../../dataTypes/platformFileErrors';
import { poBoundaryFailure, runPoBoundaryPromise } from '../../schemas/effectBoundary';
import { readBoundedFile, recordBoundedRead, recordRipgrepOutput } from '../platformFiles';
import { forModel, trimToolText, utf8Length } from '../toolOutput';

/** Names only. Execution always uses the bounded factories below. */
export const NATIVE_TOOL_FACTORIES = {
  read: createReadTool,
  bash: createBashTool,
  edit: createEditTool,
  write: createWriteTool,
  grep: createGrepTool,
  find: createFindTool,
  ls: createLsTool,
};

export interface NativeToolFactoryOptions {
  fs?: FileSystem;
  path?: Pick<Path.Path, 'relative' | 'basename'>;
  /** Starts ripgrep for the native grep tool. */
  spawn?: PoProcessSpawner;
  context?: Context;
  onRead?: (bytes: number, family?: 'read' | 'edit' | 'grep', refused?: boolean) => void;
}

export function createNativeToolFactories(options: NativeToolFactoryOptions): typeof NATIVE_TOOL_FACTORIES {
  const context = options.context ?? BACKGROUND_CONTEXT;
  const fs = () => {
    if (!options.fs) throw new Error('Native tools require the host filesystem.');
    return options.fs;
  };
  const read = async (filePath: string, maxBytes: number, family: 'read' | 'edit' | 'grep', readContext = context) => {
    let data: Uint8Array;
    try {
      data = await readBoundedFile(fs(), filePath, maxBytes, readContext);
    } catch (error) {
      if (error instanceof FileTooLargeError) {
        recordBoundedRead(0, family, true);
        options.onRead?.(0, family, true);
      }
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    }
    recordBoundedRead(data.length, family);
    options.onRead?.(data.length, family, false);
    return data;
  };
  // Pi's read and edit operations require a real Buffer, including its encoding-aware toString.
  const readForPi = async (filePath: string, family: 'read' | 'edit') =>
    Buffer.from(await read(filePath, 8 * 1024 * 1024, family));
  const access = async (filePath: string) => {
    getOrThrow(await fs().fileInfo(filePath, context));
  };
  return {
    ...NATIVE_TOOL_FACTORIES,
    read: (cwd: string) =>
      createReadTool(cwd, {
        operations: {
          access,
          readFile: (filePath) => readForPi(filePath, 'read'),
          detectImageMimeType: detectSupportedImageMimeTypeFromFile,
        },
      }),
    edit: (cwd: string) =>
      createEditTool(cwd, {
        operations: {
          access,
          readFile: (filePath) => readForPi(filePath, 'edit'),
          writeFile: async (filePath, content) => {
            getOrThrow(await fs().writeFile(filePath, content, context));
          },
        },
      }),
    grep: (cwd: string) => {
      const tool = createGrepTool(cwd);
      return {
        ...tool,
        async execute(
          ...args: [
            ...Parameters<typeof tool.execute>,
            executionContext?: { cwd?: string; invocation?: { readonly surface: 'codemode' } },
          ]
        ) {
          const readContext = args[2] ? withAbortSignal(args[2], context) : context;
          let remaining = 4 * 1024 * 1024;
          const omitted = new Set<string>();
          const [, params, signal, , executionContext] = args;
          const checkAbort = () => {
            if (signal?.aborted) throw new Error('Operation aborted');
          };
          checkAbort();
          // Pi does not export these helpers. Resolve beside its public entry to retain
          // its rg download policy and path semantics without duplicating either.
          const piEntry = new URL(import.meta.resolve('@earendil-works/pi-coding-agent'));
          const { ensureTool } = (await import(new URL('./utils/tools-manager.js', piEntry).href)) as {
            ensureTool: (tool: 'rg') => Promise<string | undefined>;
          };
          const { resolveToCwd } = (await import(new URL('./core/tools/path-utils.js', piEntry).href)) as {
            resolveToCwd: (input: string, cwd: string) => string;
          };
          const rgPath = await ensureTool('rg');
          checkAbort();
          if (!rgPath) throw new Error('ripgrep (rg) is not available and could not be downloaded');
          const searchPath = resolveToCwd(params.path || '.', executionContext?.cwd || cwd);
          let isDirectory: boolean;
          try {
            const info = getOrThrow(await fs().fileInfo(searchPath, readContext));
            // Pi uses stat, not lstat. Follow a root symlink for classification,
            // but retain the requested alias for rg and relative output paths.
            const target =
              info.kind === 'symlink' ? getOrThrow(await fs().canonicalPath(searchPath, readContext)) : searchPath;
            isDirectory =
              (info.kind === 'symlink' ? getOrThrow(await fs().fileInfo(target, readContext)) : info).kind ===
              'directory';
          } catch {
            checkAbort();
            throw new Error(`Path not found: ${searchPath}`);
          }
          checkAbort();
          const contextValue = params.context && params.context > 0 ? params.context : 0;
          const effectiveLimit = Math.max(1, params.limit ?? 100);
          const argv = ['--json', '--line-number', '--color=never', '--hidden'];
          if (params.ignoreCase) argv.push('--ignore-case');
          if (params.literal) argv.push('--fixed-strings');
          if (params.glob) argv.push('--glob', params.glob);
          argv.push('--', params.pattern, searchPath);
          if (!options.spawn) throw new Error('Native grep requires the host process spawner.');
          const collected = await collectNativeGrep(options.spawn, rgPath, argv, effectiveLimit, signal);
          checkAbort();
          const path = options.path;
          if (!path) throw new Error('Native grep requires the host Path service.');
          const formatPath = (filePath: string) => {
            if (isDirectory) {
              const relative = path.relative(searchPath, filePath);
              if (relative && !relative.startsWith('..')) return relative.replace(/\\/g, '/');
            }
            return path.basename(filePath);
          };
          const fileCache = new Map<string, string[]>();
          const outputLines: string[] = [];
          let linesTruncated = contextValue === 0 && collected.linesTruncated;
          const preview = (text: string) => {
            const truncated = truncateLine(text);
            linesTruncated ||= truncated.wasTruncated;
            return truncated.text;
          };
          for (const match of collected.matches) {
            checkAbort();
            const relativePath = formatPath(match.filePath);
            if (contextValue === 0 && match.lineText !== undefined) {
              outputLines.push(`${relativePath}:${match.lineNumber}: ${match.lineText}`);
              continue;
            }
            let lines = fileCache.get(match.filePath);
            if (!lines) {
              try {
                const data = await read(match.filePath, Math.min(1024 * 1024, remaining), 'grep', readContext);
                remaining -= data.length;
                lines = new TextDecoder('utf-8', { ignoreBOM: true })
                  .decode(data)
                  .replace(/\r\n/g, '\n')
                  .replace(/\r/g, '\n')
                  .split('\n');
              } catch (error) {
                checkAbort();
                if (error instanceof FileTooLargeError) omitted.add(match.filePath);
                // Pi reports unreadable context inline, without failing the search.
                lines = [];
              }
              fileCache.set(match.filePath, lines);
            }
            checkAbort();
            if (!lines.length) {
              outputLines.push(`${relativePath}:${match.lineNumber}: (unable to read file)`);
              continue;
            }
            const start = Math.max(1, match.lineNumber - contextValue);
            const end = Math.min(lines.length, match.lineNumber + contextValue);
            for (let current = start; current <= end; current++) {
              const text = preview((lines[current - 1] ?? '').replace(/\r/g, ''));
              outputLines.push(
                current === match.lineNumber
                  ? `${relativePath}:${current}: ${text}`
                  : `${relativePath}-${current}- ${text}`,
              );
            }
          }
          const rawOutput = outputLines.join('\n');
          const trimmed = forModel(executionContext)
            ? trimToolText({ text: rawOutput, maxBytes: DEFAULT_MAX_BYTES, retain: 'head' })
            : undefined;
          let output =
            collected.matchCount === 0
              ? collected.truncated
                ? 'No complete matches collected'
                : 'No matches found'
              : (trimmed?.text ?? rawOutput);
          const details: GrepToolDetails = {};
          const notices: string[] = [];
          if (collected.matchLimitReached) {
            notices.push(
              `${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`,
            );
            details.matchLimitReached = effectiveLimit;
          }
          if (trimmed?.truncated) {
            notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
            details.truncation = {
              content: trimmed.text,
              truncated: true,
              truncatedBy: 'bytes',
              totalLines: trimmed.originalLines,
              totalBytes: trimmed.originalBytes,
              outputLines: Math.max(0, trimmed.originalLines - trimmed.omittedLines),
              outputBytes: utf8Length(trimmed.text),
              lastLinePartial: false,
              firstLineExceedsLimit: trimmed.omittedLines >= trimmed.originalLines,
              maxLines: Number.MAX_SAFE_INTEGER,
              maxBytes: DEFAULT_MAX_BYTES,
            };
          }
          if (linesTruncated) {
            notices.push('Some lines truncated to 500 chars. Use read tool to see full lines');
            details.linesTruncated = true;
          }
          if (collected.truncated)
            notices.push(
              'ripgrep raw output truncated at 8 MiB stdout or 64 KiB stderr; incomplete matching lines omitted. Narrow the path or refine pattern',
            );
          if (notices.length) output += `\n\n[${notices.join('. ')}]`;
          const result = {
            content: [{ type: 'text' as const, text: output }],
            details: Object.keys(details).length ? details : undefined,
          };
          if (omitted.size)
            result.content.push({
              type: 'text',
              text: `context omitted for ${omitted.size} files over 1 MiB or the 4 MiB call budget; narrow the path or search without context`,
            });
          return result;
        },
      };
    },
  };
}

const GREP_STDOUT_CAP = 8 * 1024 * 1024;
const GREP_STDERR_CAP = 64 * 1024;

interface NativeGrepMatch {
  filePath: string;
  lineNumber: number;
  lineText?: string;
}

/** Bound raw process buffers before decoding, JSON parsing, or retaining match previews. */
function collectNativeGrep(
  spawn: PoProcessSpawner,
  executable: string,
  argv: string[],
  limit: number,
  signal?: AbortSignal,
) {
  return runPoBoundaryPromise(
    Effect.callback<
      {
        matches: NativeGrepMatch[];
        matchCount: number;
        matchLimitReached: boolean;
        linesTruncated: boolean;
        truncated: boolean;
      },
      PoBoundaryFailure
    >((resume) => {
      if (signal?.aborted) {
        resume(Effect.fail(poBoundaryFailure(new Error('Operation aborted'))));
        return;
      }
      const child = spawn(executable, argv);
      const matches: NativeGrepMatch[] = [];
      const stdoutDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
      const stderrDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
      let pending = '';
      let stderr = '';
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let matchCount = 0;
      let matchLimitReached = false;
      let linesTruncated = false;
      let truncated = false;
      let stderrCapped = false;
      let aborted = false;
      let settled = false;
      const abort = () => {
        aborted = true;
        child.kill();
      };
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', abort);
        if (error) resume(Effect.fail(poBoundaryFailure(error)));
        else resume(Effect.succeed({ matches, matchCount, matchLimitReached, linesTruncated, truncated }));
      };
      const parseLine = (line: string) => {
        if (matchCount >= limit) return;
        let event: {
          type?: string;
          data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string } };
        };
        try {
          event = JSON.parse(line);
        } catch {
          // As in Pi, malformed rg events are ignored, never displayed as matches.
          return;
        }
        if (event?.type !== 'match') return;
        matchCount++;
        const filePath = event.data?.path?.text;
        const lineNumber = event.data?.line_number;
        const rawText = event.data?.lines?.text;
        const preview =
          rawText === undefined
            ? undefined
            : truncateLine(rawText.replace(/\r\n/g, '\n').replace(/\r/g, '').replace(/\n$/, ''));
        linesTruncated ||= preview?.wasTruncated ?? false;
        if (filePath && typeof lineNumber === 'number') matches.push({ filePath, lineNumber, lineText: preview?.text });
        if (matchCount >= limit) {
          matchLimitReached = true;
          child.kill();
        }
      };
      child.stdout.on('data', (chunk) => {
        if (settled || aborted || truncated || matchLimitReached) return;
        const retained = Math.min(chunk.length, GREP_STDOUT_CAP - stdoutBytes);
        stdoutBytes += retained;
        const capped = stdoutBytes >= GREP_STDOUT_CAP;
        recordRipgrepOutput(retained, capped);
        // Stream incomplete lines so UTF-8 sequences may span process chunks.
        const data = chunk.subarray(0, retained);
        let offset = 0;
        for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, offset)) {
          parseLine(pending + stdoutDecoder.decode(data.subarray(offset, end)));
          pending = '';
          offset = end + 1;
          if (matchLimitReached) break;
        }
        if (!matchLimitReached && offset < data.length)
          pending += stdoutDecoder.decode(data.subarray(offset), { stream: true });
        if (capped) {
          truncated = true;
          pending = ''; // Never parse an incomplete giant JSON line.
          child.kill();
        }
      });
      child.stderr.on('data', (chunk) => {
        if (settled || aborted || truncated || matchLimitReached) return;
        const retained = Math.min(chunk.length, GREP_STDERR_CAP - stderrBytes);
        if (retained) stderr += stderrDecoder.decode(chunk.subarray(0, retained), { stream: true });
        stderrBytes += retained;
        const capped = stderrBytes >= GREP_STDERR_CAP;
        recordRipgrepOutput(retained, capped);
        if (capped) {
          truncated = true;
          stderrCapped = true;
          pending = '';
          child.kill();
        }
      });
      child.once('error', (error: Error) => finish(new Error(`Failed to run ripgrep: ${error.message}`)));
      child.once('close', (code: number | null) => {
        if (aborted || signal?.aborted) {
          finish(new Error('Operation aborted'));
          return;
        }
        if (stderrCapped) {
          finish(
            new Error(
              `${(stderr + stderrDecoder.decode()).trim()}\n\n[ripgrep stderr truncated at 64 KiB; refine pattern or narrow the path]`,
            ),
          );
          return;
        }
        if (!truncated && !matchLimitReached && code !== 0 && code !== 1) {
          finish(new Error((stderr + stderrDecoder.decode()).trim() || `ripgrep exited with code ${code}`));
          return;
        }
        if (!truncated && !matchLimitReached) parseLine(pending + stdoutDecoder.decode());
        finish();
      });
      signal?.addEventListener('abort', abort, { once: true });
      // Covers aborts during spawn/listener installation too.
      if (signal?.aborted) abort();
      return Effect.sync(() => {
        signal?.removeEventListener('abort', abort);
        if (!settled) {
          settled = true;
          child.kill();
        }
      });
    }),
  );
}
