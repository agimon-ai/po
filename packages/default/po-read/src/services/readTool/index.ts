import type { PoHeadlessExecutionContext, PoHeadlessTool, PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import {
  BACKGROUND_CONTEXT,
  FileTooLargeError,
  FileError,
  suggestLookupPaths,
  readBoundedFile,
  withAbortSignal,
  type FileSystem,
} from '@agimon-ai/po-core/platform';
import { forModel, trimToolText } from '@agimon-ai/po-core/toolOutput';
import { formatFileHeader, formatTaggedLine, splitLines } from '@agimon-ai/po-hashline';
import {
  computeFileTag,
  decodeUtf8,
  displayPath,
  isWritableFile,
  resolveInputPath,
  type FileTagCrypto,
  type ResolveInputPathOptions,
} from '@agimon-ai/po-hashline/files';
import type { ReadToolDetails } from '@earendil-works/pi-coding-agent';
import { Cause, Context, Effect, Exit, References, Result, Schema } from 'effect';

import { ReadFailed } from '../../dataTypes/readToolErrors';
import { ReadParamsSchema, type ReadParams } from '../../schemas/readTool';
import {
  CODEMODE_MAX_BYTES,
  DEFAULT_MAX_BYTES,
  formatSize,
  readImageLimits,
  resizeOperations,
  truncateHead,
  truncateLine,
} from '../readHost';
import type { ReadHostPaths } from '../readHost/type';
import { applyImageLimits, type ReadContentPart, type ReadTextPart } from '../readImage';

const encoder = new TextEncoder();
const BOUNDED_CODEMODE_MAX_BYTES = 1 * 1024 * 1024;

export interface ReadOutputOptions {
  readonly forModel?: boolean;
  readonly maxBytes?: number;
}

export function readOutputOptions(context?: PoHeadlessExecutionContext): ReadOutputOptions {
  if (forModel(context)) return { forModel: true };
  const bounded = context?.caller === 'child' || context?.restrictedTools !== undefined;
  return {
    forModel: false,
    maxBytes: bounded ? Math.min(CODEMODE_MAX_BYTES, BOUNDED_CODEMODE_MAX_BYTES) : CODEMODE_MAX_BYTES,
  };
}

export interface ReadToolResult {
  content: ReadContentPart[];
  details?: ReadToolDetails;
}

interface ReadTextToolResult {
  content: ReadTextPart[];
  details?: ReadToolDetails;
}

export function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error('Operation aborted');
}

export function isImagePath(filePath: string): string | undefined {
  const extension = filePath.toLowerCase().match(/\.([a-z0-9]+)$/u)?.[1];
  if (!extension) return undefined;
  const mimeTypes: Record<string, string> = {
    avif: 'image/avif',
    gif: 'image/gif',
    jpeg: 'image/jpeg',
    jpg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
  };
  return mimeTypes[extension];
}

// Standalone clients supply the filesystem directly and have no mounted generation.
const standalone = { runExit: Effect.runPromiseExitWith(Context.make(References.MinimumLogLevel, 'Info')) };

export async function executeHeadlessRead(
  params: ReadParams,
  cwd: string,
  signal: AbortSignal | undefined,
  filesystem: FileSystem,
  paths: ReadHostPaths,
  hostCrypto: FileTagCrypto,
  options?: ReadOutputOptions,
  hostRuntime?: ResolveInputPathOptions,
): Promise<ReadToolResult> {
  assertNotAborted(signal);
  const exit = await standalone.runExit(
    Effect.result(readProgram(params, cwd, filesystem, paths, hostCrypto, options, hostRuntime)),
    { signal },
  );
  if (Exit.isFailure(exit)) {
    if (Cause.hasInterruptsOnly(exit.cause)) throw new Error('Operation aborted');
    throw Cause.squash(exit.cause);
  }
  if (Result.isFailure(exit.value)) throw exit.value.failure.cause;
  return exit.value.success;
}

const failed = (cause: unknown) => new ReadFailed({ cause });
const readBytes = Effect.fnUntraced(function* (filesystem: FileSystem, paths: ReadHostPaths, path: string) {
  return yield* Effect.tryPromise({
    try: async (signal) => {
      const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
      try {
        return await readBoundedFile(filesystem, path, 8 * 1024 * 1024, context);
      } catch (error) {
        if (error instanceof FileError && error.code === 'not_found') {
          const hint = await suggestLookupPaths(filesystem, path, 'file', context, paths);
          throw Object.assign(
            new FileError({ code: 'not_found', message: 'Path not found: ' + path + hint, path, cause: error }),
            {
              lookupHint: hint,
            },
          );
        }
        throw error;
      }
    },
    catch: (cause) =>
      failed(
        cause instanceof FileTooLargeError
          ? new Error('File is over 8 MiB, hashline read refuses; use runner log tools for logs.', { cause })
          : cause,
      ),
  });
});

export function readProgram(
  params: ReadParams,
  cwd: string,
  filesystem: FileSystem,
  paths: ReadHostPaths,
  hostCrypto: FileTagCrypto,
  options?: ReadOutputOptions,
  hostRuntime?: ResolveInputPathOptions,
) {
  return Effect.gen(function* () {
    const absolutePath = yield* Effect.try({
      try: () => resolveInputPath(params.path, cwd, paths, hostRuntime),
      catch: failed,
    });
    const bytes = yield* readBytes(filesystem, paths, absolutePath);
    const path = displayPath(absolutePath, cwd, paths);
    const mimeType = isImagePath(absolutePath);
    if (mimeType) {
      const content: ReadContentPart[] = [
        { type: 'text', text: `Read image file ${path} [${mimeType}]` },
        {
          type: 'image',
          data: yield* Schema.encodeEffect(Schema.Uint8ArrayFromBase64)(bytes).pipe(Effect.mapError(failed)),
          mimeType,
        },
      ];
      const limits = yield* Effect.tryPromise({
        try: (signal) =>
          readImageLimits(filesystem, withAbortSignal(signal, BACKGROUND_CONTEXT), paths, hostRuntime?.homeDirectory),
        catch: failed,
      });
      const resized = yield* Effect.tryPromise({
        try: () => applyImageLimits(content, limits, resizeOperations),
        catch: failed,
      });
      return { content: resized };
    }
    const writable = yield* Effect.tryPromise({
      try: (signal) =>
        isWritableFile(absolutePath, (target, mode) =>
          filesystem.access
            ? filesystem.access(target, mode, withAbortSignal(signal, BACKGROUND_CONTEXT))
            : Promise.resolve(true),
        ),
      catch: failed,
    });
    return yield* Effect.try({
      try: (): ReadTextToolResult =>
        writable
          ? createTaggedReadResult(bytes, path, params, hostCrypto, options)
          : createRawReadResult(decodeUtf8(bytes, path), options),
      catch: failed,
    });
  });
}

function createRawReadResult(raw: string, options?: ReadOutputOptions): ReadTextToolResult {
  const isForModel = options?.forModel ?? true;
  const maxBytes = isForModel ? DEFAULT_MAX_BYTES : (options?.maxBytes ?? CODEMODE_MAX_BYTES);
  const trimmed = trimToolText({ text: raw, maxBytes, retain: 'head' });
  return { content: [{ type: 'text', text: trimmed.text }] };
}

export function createTaggedReadResult(
  bytes: Uint8Array,
  path: string,
  params: ReadParams,
  hostCrypto: FileTagCrypto,
  options?: ReadOutputOptions,
): ReadTextToolResult {
  const isForModel = options?.forModel ?? true;
  const maxBytes = isForModel ? DEFAULT_MAX_BYTES : (options?.maxBytes ?? CODEMODE_MAX_BYTES);
  const lines = splitLines(decodeUtf8(bytes, path));
  const startIndex = params.offset === undefined ? 0 : params.offset - 1;
  if (startIndex >= lines.length) {
    throw new Error(`Offset ${params.offset} is beyond end of file (${lines.length} lines total).`);
  }

  const endIndex = params.limit === undefined ? lines.length : Math.min(lines.length, startIndex + params.limit);
  const header = formatFileHeader(path, computeFileTag(bytes, hostCrypto));
  const compactedLines: number[] = [];
  const headerBytes = encoder.encode(header).byteLength;
  const tagged = [header];
  let totalBytes = headerBytes;
  // Include the first overflowing line so the host still decides the truncation reason.
  // Later anchors have a fixed ASCII width (#abc| plus decimal line number).
  for (let index = startIndex; index < endIndex; index++) {
    const line = lines[index]!;
    const lineNumber = index + 1;
    const prefixBytes = String(lineNumber).length + 5;
    let shown = line;
    let size = encoder.encode(line).byteLength + prefixBytes;
    if (size + headerBytes + 1 > maxBytes) {
      shown = truncateLine(line).text;
      size = encoder.encode(shown).byteLength + prefixBytes;
      if (totalBytes <= maxBytes) compactedLines.push(lineNumber);
    }
    if (totalBytes <= maxBytes) tagged.push(formatTaggedLine(shown, lineNumber, '', line));
    totalBytes += 1 + size;
  }
  const head = isForModel
    ? truncateHead(tagged.join('\n'))
    : truncateHead(tagged.join('\n'), { maxBytes, maxLines: Number.MAX_SAFE_INTEGER });
  const truncation = { ...head, totalBytes, totalLines: endIndex - startIndex + 1 };
  let text = truncation.content;
  let details: ReadToolDetails | undefined;

  if (truncation.truncated) {
    const shownLines = Math.max(0, truncation.outputLines - 1);
    const nextOffset = startIndex + shownLines + 1;
    const reason = truncation.truncatedBy === 'bytes' ? `, ${formatSize(maxBytes)} limit` : '';
    text += `\n\n[Showing ${shownLines} anchored lines${reason}. Use offset=${nextOffset} to continue.]`;
    details = { truncation };
  } else {
    const notices: string[] = [];
    if (compactedLines.length > 0) {
      notices.push(`Lines ${compactedLines.join(', ')} shown compactly. Their anchors hash the full original lines`);
    }
    if (endIndex < lines.length) {
      notices.push(`${lines.length - endIndex} more lines in file. Use offset=${endIndex + 1} to continue`);
    }
    if (notices.length > 0) text += `\n\n[${notices.join('. ')}.]`;
  }

  return { content: [{ type: 'text', text }], details };
}

export function isImageRead(content: readonly { readonly type: string; readonly text?: string }[]): boolean {
  return content.some((part) => part.type === 'image' || part.text?.startsWith('Read image file') === true);
}

export function createHeadlessReadTool(
  filesystem: FileSystem | (() => FileSystem),
  paths: ReadHostPaths,
  hostCrypto: FileTagCrypto,
  hostRuntime?: ResolveInputPathOptions,
): PoHeadlessTool<typeof ReadParamsSchema> {
  return {
    name: 'read',
    label: 'read',
    description:
      'Read a writable text file with an exact-byte file tag and stable line anchors. Non-writable files and images return native-compatible content. Files over 8 MiB are refused. Text is truncated to 50.0KB.',
    promptSnippet: 'Read file contents with snapshot-bound line anchors',
    promptGuidelines: [
      'Use read before edit unless a fresh edit or write result already provides the @file hash and required anchors. When hashline metadata is present, preserve the @file hash and anchors such as 5#abc exactly.',
      'Continue large reads with offset until the required anchored lines are visible.',
    ],
    parameters: ReadParamsSchema,
    executionMode: 'parallel',
    execute: async (
      _toolCallId: string,
      params: ReadParams,
      signal: AbortSignal | undefined,
      _onUpdate: ((result: PoHeadlessToolResult) => void) | undefined,
      context: PoHeadlessExecutionContext,
    ) =>
      executeHeadlessRead(
        params,
        context.cwd,
        signal,
        typeof filesystem === 'function' ? filesystem() : filesystem,
        paths,
        hostCrypto,
        readOutputOptions(context),
        hostRuntime,
      ),
  };
}
