import type { PoHostRuntimeService } from '@agimon-ai/po-contract';
import type { PoHeadlessExecutionContext, PoHeadlessTool, PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import {
  BACKGROUND_CONTEXT,
  suggestLookupPaths,
  FileError,
  FileTooLargeError,
  readBoundedFile,
  type FileSystem,
} from '@agimon-ai/po-core/platform';
import { forModel, utf8Length } from '@agimon-ai/po-core/toolOutput';
import { formatFileHeader, formatTaggedLine, splitLines } from '@agimon-ai/po-hashline';
import {
  computeFileTag,
  decodeUtf8,
  displayPath,
  isWritableFile,
  resolveInputPath,
  type FileTagCrypto,
} from '@agimon-ai/po-hashline/files';
import { Effect, type Path, Result } from 'effect';

import { GrepFailure } from '../../dataTypes/grepErrors';
import { GrepParamsSchema, type GrepParams } from '../../schemas/grepTool';
import { grepError, grepFileInfo, grepIo, runGrepEffect } from '../grepEffect';
import { CODEMODE_MAX_BYTES, defaultGrepOutput } from '../grepHost';
import { ripgrepEffect } from '../ripgrep';

type GrepPaths = Pick<Path.Path, 'dirname' | 'basename' | 'join' | 'resolve' | 'relative' | 'isAbsolute' | 'sep'>;

const MATCH_DELIMITER = /:(\d+):/gu;
const CONTEXT_DELIMITER = /-(\d+)-/gu;
const NO_MATCHES = 'No matches found';

export interface GrepRow {
  readonly path: string;
  readonly line: number;
  readonly match: boolean;
  readonly native?: string;
}

export interface GrepGroup {
  readonly path: string;
  readonly absolutePath: string;
  readonly nativeRows: string[];
  readonly rows: Map<number, boolean>;
}

export interface GrepResult {
  content: Array<{ type: 'text'; text: string }>;
  details?: {
    readonly linesTruncated?: boolean;
    readonly truncation?: GrepTruncation;
    readonly [key: string]: unknown;
  };
}

export interface GrepTruncation {
  readonly content: string;
  readonly truncated: boolean;
  readonly truncatedBy: 'lines' | 'bytes' | null;
  readonly outputLines: number;
}

export interface GrepOutputOperations {
  readonly maxBytes: number;
  formatSize(bytes: number): string;
  truncateHead(content: string, options: { readonly maxLines?: number; readonly maxBytes?: number }): GrepTruncation;
  truncateLine(line: string): { readonly text: string; readonly wasTruncated: boolean };
}
export function createHeadlessGrepTool(
  filesystem: FileSystem | (() => FileSystem),
  paths: GrepPaths,
  hostCrypto: FileTagCrypto,
  hostRuntime?: PoHostRuntimeService,
): PoHeadlessTool<typeof GrepParamsSchema> {
  return {
    name: 'grep',
    label: 'grep',
    description:
      'Search file contents using ripgrep semantics, then add exact-byte file tags and stable line anchors for writable matches. Respects .gitignore.',
    promptSnippet: 'Search file contents and return editable hashline anchors',
    parameters: GrepParamsSchema,
    executionMode: 'parallel',
    execute: async (
      _toolCallId: string,
      params: GrepParams,
      signal: AbortSignal | undefined,
      _onUpdate: ((result: PoHeadlessToolResult) => void) | undefined,
      context: PoHeadlessExecutionContext,
    ) => {
      const session = typeof filesystem === 'function' ? filesystem() : filesystem;
      return runGrepEffect(
        grepEffect(params, context.cwd, session, paths, hostCrypto, grepOutputOperations(context), hostRuntime),
        signal,
      );
    },
  };
}

export function parseGrepRow(value: string): GrepRow[] {
  return grepRowCandidates(value)
    .slice(0, 1)
    .map(({ line, match, path }) => ({ line, match, path }));
}

function defaultWritableFor(filesystem: FileSystem): (path: string) => Promise<boolean> {
  return (path) =>
    isWritableFile(path, (target, mode) =>
      filesystem.access ? filesystem.access(target, mode, BACKGROUND_CONTEXT) : Promise.resolve(true),
    );
}

export async function tagGrepResult(
  nativeResult: GrepResult,
  params: GrepParams,
  cwd: string,
  signal: AbortSignal | undefined,
  filesystem: FileSystem,
  paths: GrepPaths,
  hostCrypto: FileTagCrypto,
  writable: (path: string) => Promise<boolean> = defaultWritableFor(filesystem),
  outputOperations: GrepOutputOperations = defaultGrepOutput,
  hostRuntime?: PoHostRuntimeService,
): Promise<GrepResult> {
  return runGrepEffect(
    tagEffect(nativeResult, params, cwd, filesystem, paths, hostCrypto, writable, outputOperations, hostRuntime),
    signal,
  );
}

const BOUNDED_CODEMODE_MAX_BYTES = 1 * 1024 * 1024;

export function grepOutputOperations(context?: PoHeadlessExecutionContext): GrepOutputOperations {
  if (forModel(context)) return defaultGrepOutput;
  const bounded = context?.caller === 'child' || context?.restrictedTools !== undefined;
  const maxBytes = bounded ? Math.min(CODEMODE_MAX_BYTES, BOUNDED_CODEMODE_MAX_BYTES) : CODEMODE_MAX_BYTES;
  return {
    maxBytes,
    formatSize: defaultGrepOutput.formatSize,
    truncateHead: (content, options) => defaultGrepOutput.truncateHead(content, { ...options, maxBytes }),
    truncateLine: (line) =>
      utf8Length(line) > maxBytes ? defaultGrepOutput.truncateLine(line) : { text: line, wasTruncated: false },
  };
}

export function grepEffect(
  params: GrepParams,
  cwd: string,
  filesystem: FileSystem,
  paths: GrepPaths,
  hostCrypto: FileTagCrypto,
  outputOperations: GrepOutputOperations = defaultGrepOutput,
  hostRuntime?: PoHostRuntimeService,
): Effect.Effect<GrepResult, Error> {
  return Effect.gen(function* () {
    if (params.path) {
      const target = resolveInputPath(params.path, cwd, paths, hostRuntime);
      const info = yield* grepIo((context) => filesystem.fileInfo(target, context));
      if (!info.ok) {
        if (info.error.code !== 'not_found') return yield* Effect.fail(info.error);
        const hint = yield* grepIo((context) => suggestLookupPaths(filesystem, target, 'either', context, paths));
        return yield* Effect.fail(
          Object.assign(
            new FileError({
              code: 'not_found',
              message: 'Path not found: ' + target + hint,
              path: target,
              cause: info.error,
            }),
            {
              lookupHint: hint,
            },
          ),
        );
      }
    }
    const result = yield* ripgrepEffect({
      params,
      cwd,
      filesystem,
      paths,
      signal: undefined,
      ...(hostRuntime === undefined ? {} : { hostRuntime }),
    });
    return yield* tagEffect(
      result,
      params,
      cwd,
      filesystem,
      paths,
      hostCrypto,
      defaultWritableFor(filesystem),
      outputOperations,
      hostRuntime,
    );
  });
}

const tagEffect = Effect.fnUntraced(function* (
  nativeResult: GrepResult,
  params: GrepParams,
  cwd: string,
  filesystem: FileSystem,
  paths: GrepPaths,
  hostCrypto: FileTagCrypto,
  writable: (path: string) => Promise<boolean>,
  outputOperations: GrepOutputOperations,
  hostRuntime?: PoHostRuntimeService,
) {
  const textPart = nativeResult.content.find((part) => part.type === 'text');
  if (!textPart || textPart.text === NO_MATCHES) return nativeResult;

  const noticeIndex = textPart.text.lastIndexOf('\n\n[');
  const rowsText = noticeIndex === -1 ? textPart.text : textPart.text.substring(0, noticeIndex);
  const notice = noticeIndex === -1 ? '' : textPart.text.slice(noticeIndex);
  const searchPath = resolveInputPath(params.path ?? '.', cwd, paths, hostRuntime);
  const searchStats = yield* grepFileInfo(filesystem, searchPath);
  const rows = yield* parseValidatedGrepRows(rowsText, searchPath, searchStats.kind === 'directory', filesystem, paths);
  if (rows.length === 0) return nativeResult;

  const groups = groupGrepRows(rows, searchPath, searchStats.kind === 'directory', cwd, paths);
  const blocks = yield* Effect.forEach(
    groups.values(),
    Effect.fnUntraced(function* (group: GrepGroup) {
      const native = group.nativeRows.join('\n');
      let linesTruncated = false;
      const canEdit = yield* Effect.tryPromise({ try: () => writable(group.absolutePath), catch: grepError });

      if (!canEdit) {
        return { text: native, changed: false, linesTruncated };
      }
      const read = yield* Effect.result(
        grepIo((context) => readBoundedFile(filesystem, group.absolutePath, 8 * 1024 * 1024, context)),
      );
      if (Result.isFailure(read)) {
        const error = read.failure;
        if (error.cause instanceof FileTooLargeError) {
          return {
            text: `${native}\n[${group.path}: anchors omitted (file over 8 MiB)]`,
            changed: true,
            linesTruncated,
          };
        }
        return { text: native, changed: false, linesTruncated };
      }

      const bytes = read.success;
      const lines = splitLines(yield* Effect.try({ try: () => decodeUtf8(bytes, group.path), catch: grepError }));
      const output = [formatFileHeader(group.path, computeFileTag(bytes, hostCrypto))];
      for (const [lineNumber, isMatch] of [...group.rows].sort(([left], [right]) => left - right)) {
        const line = lines[lineNumber - 1];
        if (line === undefined) continue;
        const compact = outputOperations.truncateLine(line);
        if (compact.wasTruncated) linesTruncated = true;
        output.push(formatTaggedLine(compact.text, lineNumber, isMatch ? '>> ' : '   ', line));
      }
      const changed = output.length > 1;
      return { text: changed ? output.join('\n') : native, changed, linesTruncated };
    }),
    { concurrency: 4 },
  );
  if (!blocks.some((block) => block.changed)) return nativeResult;
  const linesTruncated = nativeResult.details?.linesTruncated || blocks.some((block) => block.linesTruncated);
  const truncation = outputOperations.truncateHead(blocks.map((block) => block.text).join('\n'), {
    maxLines: Number.MAX_SAFE_INTEGER,
  });
  const extraNotice = truncation.truncated
    ? `\n\n[${outputOperations.formatSize(outputOperations.maxBytes)} tagged output limit reached]`
    : '';
  const details = {
    ...nativeResult.details,
    ...(truncation.truncated ? { truncation } : {}),
    ...(linesTruncated ? { linesTruncated: true } : {}),
  };
  return {
    ...nativeResult,
    content: [{ type: 'text', text: `${truncation.content}${notice}${extraNotice}` }],
    details: Object.keys(details).length > 0 ? details : undefined,
  } satisfies GrepResult;
});

export function groupGrepRows(
  rows: readonly GrepRow[],
  searchPath: string,
  directory: boolean,
  cwd: string,
  paths: GrepPaths,
): Map<string, GrepGroup> {
  const groups = new Map<string, GrepGroup>();
  for (const row of rows) {
    const absolutePath = directory ? paths.resolve(searchPath, row.path) : searchPath;
    let group = groups.get(absolutePath);
    if (!group) {
      group = { path: displayPath(absolutePath, cwd, paths), absolutePath, nativeRows: [], rows: new Map() };
      groups.set(absolutePath, group);
    }
    if (row.native !== undefined) group.nativeRows.push(row.native);
    group.rows.set(row.line, row.match || group.rows.get(row.line) === true);
  }
  return groups;
}

const parseValidatedGrepRows = Effect.fnUntraced(function* (
  rowsText: string,
  searchPath: string,
  directory: boolean,
  filesystem: FileSystem,
  paths: GrepPaths,
) {
  const rows: GrepRow[] = [];
  // Bound retained candidate strings for large outputs. Cache misses as well as hits across batches.
  const exists = new Map<string, boolean>();
  const values = rowsText.split('\n');
  for (let offset = 0; offset < values.length; offset += 256) {
    const pending = new Set<string>();
    const candidates = values.slice(offset, offset + 256).map((native) =>
      grepRowCandidates(native).map((row) => {
        const path = directory ? paths.resolve(searchPath, row.path) : row.path;
        if (directory && !exists.has(path)) pending.add(path);
        return { path, row: { ...row, native } };
      }),
    );

    yield* Effect.forEach(
      pending,
      Effect.fnUntraced(function* (path: string) {
        const info = yield* Effect.result(grepFileInfo(filesystem, path));
        if (Result.isFailure(info)) {
          // Colons in grep output can produce candidate paths that do not exist.
          const error = info.failure;
          const fileError = error instanceof GrepFailure ? error.cause : error;
          if (
            fileError instanceof FileError &&
            (fileError.code === 'not_found' || fileError.code === 'not_directory')
          ) {
            exists.set(path, false);
            return;
          }
          return yield* Effect.fail(error);
        }
        exists.set(path, info.success.kind === 'file');
      }),
      { concurrency: 4, discard: true },
    );
    for (const choices of candidates) {
      const selected = directory
        ? choices.findLast(({ path }) => exists.get(path))
        : choices.find(({ path }) => path === paths.basename(searchPath) || path === searchPath);
      if (selected) rows.push(selected.row);
    }
  }
  return rows;
});

function grepRowCandidates(value: string): GrepRow[] {
  const candidates: Array<{ readonly index: number; readonly row: GrepRow }> = [];
  for (const match of value.matchAll(MATCH_DELIMITER)) {
    candidates.push({
      index: match.index,
      row: { path: value.slice(0, match.index), line: Number.parseInt(match[1] ?? '', 10), match: true },
    });
  }
  for (const match of value.matchAll(CONTEXT_DELIMITER)) {
    candidates.push({
      index: match.index,
      row: { path: value.slice(0, match.index), line: Number.parseInt(match[1] ?? '', 10), match: false },
    });
  }
  return candidates.sort((left, right) => left.index - right.index).map(({ row }) => row);
}
