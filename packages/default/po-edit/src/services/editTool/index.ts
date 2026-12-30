import type { PoHeadlessExecutionContext, PoHeadlessTool, PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import {
  BACKGROUND_CONTEXT,
  FileTooLargeError,
  getOrThrow,
  readBoundedFile,
  withAbortSignal,
  type FileSystem,
} from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { forModel } from '@agimon-ai/po-core/toolOutput';
import {
  applyHashlineEdits,
  formatFileHeader,
  formatTaggedLine,
  normalizeFileTag,
  normalizeToLf,
  splitLines,
  stripBom,
  type PreparedHashlineEdit,
} from '@agimon-ai/po-hashline';
import {
  computeFileTag,
  decodeUtf8,
  displayPath,
  resolveInputPath,
  type FilePaths,
  type FileTagCrypto,
  type ResolveInputPathOptions,
} from '@agimon-ai/po-hashline/files';
import { DEFAULT_MAX_BYTES, truncateHead, truncateLine, type TruncationResult } from '@agimon-ai/po-hashline/truncate';
import type { EditToolDetails, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Cause, Context, Effect, Exit, References } from 'effect';

import { EditFailed, EditMissing, EditRejected } from '../../dataTypes/editToolErrors';
import { EditParamsSchema, type EditParams } from '../../schemas/editTool';
import { generateDiffString, generateUnifiedPatch, withFileMutationQueue } from '../editHost';

const encoder = new TextEncoder();
const CODEMODE_MAX_BYTES = 2 * 1024 * 1024;
const BOUNDED_CODEMODE_MAX_BYTES = 1 * 1024 * 1024;

export interface EditOutputOptions {
  readonly forModel?: boolean;
  readonly maxBytes?: number;
}

export function editOutputOptions(context?: PoHeadlessExecutionContext): EditOutputOptions {
  if (forModel(context)) return { forModel: true };
  const bounded = context?.caller === 'child' || context?.restrictedTools !== undefined;
  return {
    forModel: false,
    maxBytes: bounded ? BOUNDED_CODEMODE_MAX_BYTES : CODEMODE_MAX_BYTES,
  };
}

const EDIT_DESCRIPTION =
  'Edit one file using its exact snapshot hash and inclusive anchors such as 5#abc from read, grep, edit, or write. Each from and to value must contain one anchor, not a pasted block. All ranges refer to the original snapshot. Empty or omitted content deletes a range. Files over 8 MiB are refused. Returns the new @file hash and anchors around the changed lines.';

export const EDIT_PROMPT_GUIDELINES: readonly string[] = [
  'Copy path, hash, and anchors from the latest read, grep, edit, or write result. edit and write return the new @file hash and anchors for changed lines; after an edit, earlier anchors stay valid above the first changed line, or everywhere outside edited ranges when line counts did not change.',
  'Pass one anchor such as 5#abc in each from and to value. Do not paste tagged lines or multiline blocks.',
  'Put multiple disjoint changes to one file in one edit call. All anchors must describe the original snapshot.',
  'Omit content or pass an empty string to delete an inclusive range. Merge overlapping ranges before calling edit.',
];

export interface CommittedEditReport {
  readonly path: string;
  readonly toolCallId?: string;
  readonly revisionRef?: string;
}

export type EditCommittedCallback = (report: CommittedEditReport) => void | Promise<void>;

export interface EditHostCapabilities {
  readonly paths: FilePaths;
  readonly hostCrypto: FileTagCrypto;
  readonly hostRuntime?: ResolveInputPathOptions;
}

export function createHashlineEditTool(
  filesystem: FileSystem | (() => FileSystem),
  host: EditHostCapabilities,
  onCommitted?: EditCommittedCallback,
): ToolDefinition<typeof EditParamsSchema> {
  return {
    name: 'edit',
    label: 'edit',
    description: EDIT_DESCRIPTION,
    promptSnippet: 'Edit files with snapshot-bound hashline ranges',
    promptGuidelines: [...EDIT_PROMPT_GUIDELINES],
    parameters: EditParamsSchema,
    executionMode: 'parallel',
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      return executeHashlineEdit(
        params as EditParams,
        ctx.cwd,
        signal,
        typeof filesystem === 'function' ? filesystem() : filesystem,
        host,
        { toolCallId, onCommitted },
      );
    },
  };
}

export function createHeadlessEditTool(
  filesystem: FileSystem | (() => FileSystem),
  host: EditHostCapabilities,
  onCommitted?: EditCommittedCallback,
): PoHeadlessTool<typeof EditParamsSchema> {
  return {
    name: 'edit',
    label: 'edit',
    description: EDIT_DESCRIPTION,
    promptSnippet: 'Edit files with snapshot-bound hashline ranges',
    promptGuidelines: [...EDIT_PROMPT_GUIDELINES],
    parameters: EditParamsSchema,
    executionMode: 'parallel',
    execute: (
      toolCallId: string,
      params: EditParams,
      signal: AbortSignal | undefined,
      _onUpdate: ((result: PoHeadlessToolResult) => void) | undefined,
      context: PoHeadlessExecutionContext,
    ): Promise<PoHeadlessToolResult> =>
      executeHashlineEdit(
        params,
        context.cwd,
        signal,
        typeof filesystem === 'function' ? filesystem() : filesystem,
        host,
        {
          toolCallId,
          onCommitted,
          output: editOutputOptions(context),
        },
      ).catch(editErrorResult),
  };
}

export function editErrorResult(error: unknown): PoHeadlessToolResult {
  if (error instanceof EditFailed) return editErrorResult(error.cause);
  return {
    content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
    details: { failure: editFailure(error) },
    isError: true,
  };
}

// Keep the entire transaction in the host queue. An interrupted caller must still
// observe a write that crossed the final abort guard, never retry it.
export function editProgram(
  params: EditParams,
  cwd: string,
  filesystem: FileSystem,
  host: EditHostCapabilities,
  invocation: PoInvocation['Service'],
  signal?: AbortSignal,
  admitted?: (pending: ReturnType<typeof executeHashlineEdit>) => void,
  commitOptions?: {
    readonly toolCallId?: string;
    readonly onCommitted?: EditCommittedCallback;
    readonly output?: EditOutputOptions;
  },
) {
  return Effect.tryPromise({
    try: (operationSignal) => {
      const pending = queuedEdit(
        invocation,
        params,
        cwd,
        signal ? AbortSignal.any([signal, operationSignal]) : operationSignal,
        filesystem,
        host,
        commitOptions,
      );
      admitted?.(pending);
      return pending;
    },
    catch: (cause) =>
      cause instanceof EditRejected || cause instanceof EditMissing ? cause : new EditFailed({ cause }),
  });
}

export function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error('Operation aborted');
}

// Compatibility fallback for untyped upstream failures.
const EDIT_FAILURE_REASONS: readonly (readonly [RegExp, string])[] = [
  [/^Stale file hash/u, 'stale_hash'],
  [/^Stale line anchor/u, 'stale_anchor'],
  [/^Invalid (line anchor|tagged line number)/u, 'invalid_anchor'],
  [/^Invalid edit range|is outside the current file/u, 'invalid_range'],
  [/^Overlapping edit ranges/u, 'overlapping_ranges'],
  [/changed while the edit was being prepared/u, 'file_changed'],
  [/over 8 MiB/u, 'too_large'],
  [/not valid UTF-8/u, 'not_utf8'],
  [/line endings/u, 'line_endings'],
];

/** A fixed category for telemetry; the message itself stays in the result text only. */
export function editFailure(error: unknown): { kind: string; reason: string } {
  if (error instanceof EditRejected) return { kind: 'validation', reason: error.reason };
  if (error instanceof EditMissing) return { kind: 'not_found', reason: error.code };
  const message = error instanceof Error ? error.message : String(error);
  if (message === 'Operation aborted') return { kind: 'aborted', reason: 'aborted' };
  const reason = EDIT_FAILURE_REASONS.find(([pattern]) => pattern.test(message))?.[1];
  if (reason) return { kind: 'validation', reason };
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (code === 'ENOENT') return { kind: 'not_found', reason: 'ENOENT' };
  if (code === 'EACCES' || code === 'EPERM') return { kind: 'permission', reason: code };
  return { kind: 'unknown', reason: error instanceof Error ? error.constructor.name : 'NonError' };
}

type EditResult = {
  content: [{ type: 'text'; text: string }];
  details: EditToolDetails & { readonly truncation?: TruncationResult };
};

export async function executeHashlineEdit(
  params: EditParams,
  cwd: string,
  signal: AbortSignal | undefined,
  filesystem: FileSystem,
  host: EditHostCapabilities,
  commitOptions?: {
    readonly toolCallId?: string;
    readonly onCommitted?: EditCommittedCallback;
    readonly output?: EditOutputOptions;
  },
): Promise<EditResult> {
  return queuedEdit(
    { runExit: Effect.runPromiseExitWith(Context.make(References.MinimumLogLevel, 'Info')) },
    params,
    cwd,
    signal,
    filesystem,
    host,
    commitOptions,
  );
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

async function queuedEdit(
  invocation: PoInvocation['Service'],
  params: EditParams,
  cwd: string,
  signal: AbortSignal | undefined,
  filesystem: FileSystem,
  host: EditHostCapabilities,
  commitOptions?: {
    readonly toolCallId?: string;
    readonly onCommitted?: EditCommittedCallback;
    readonly output?: EditOutputOptions;
  },
): Promise<EditResult> {
  const absolutePath = resolveInputPath(params.path, cwd, host.paths, host.hostRuntime);
  const context = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
  const readSnapshot = Effect.tryPromise({
    try: () => readBoundedFile(filesystem, absolutePath, 8 * 1024 * 1024, context),
    catch: (cause) =>
      cause instanceof FileTooLargeError
        ? new EditRejected({
            reason: 'too_large',
            message: 'File is over 8 MiB, hashline edit refuses; use runner log tools for logs.',
            cause,
          })
        : new EditFailed({ cause }),
  });
  const expectedHash = normalizeFileTag(params.hash);
  const transaction = Effect.gen(function* () {
    assertNotAborted(signal);
    // The bounded reader already checks metadata on the opened handle. Pin the first
    // snapshot in case an adapter reuses its buffer for the revalidation read.
    const beforeBytes = new Uint8Array(yield* readSnapshot);
    assertNotAborted(signal);

    const actualHash = computeFileTag(beforeBytes, host.hostCrypto);
    if (actualHash !== expectedHash) {
      return yield* Effect.fail(
        new EditRejected({
          reason: 'stale_hash',
          message: `Stale file hash ${expectedHash}. Current hash is ${actualHash}. Re-read the file and retry.`,
        }),
      );
    }

    const hasBom = beforeBytes[0] === 0xef && beforeBytes[1] === 0xbb && beforeBytes[2] === 0xbf;
    const decoded = decodeUtf8(beforeBytes, params.path);
    const withoutBom = stripBom(decoded);
    const before = normalizeToLf(withoutBom);
    const applied = applyHashlineEdits(before, params.edits);
    const editedText = restoreOriginalLineEndings(withoutBom, applied.edits);
    if (normalizeToLf(editedText) !== applied.content) {
      return yield* Effect.fail(
        new EditRejected({
          reason: 'line_endings',
          message: 'Could not preserve the file line endings safely. The file was not changed.',
        }),
      );
    }
    const diff = generateDiffString(before, applied.content);
    const patch = generateUnifiedPatch(displayPath(absolutePath, cwd, host.paths), before, applied.content);
    const details: EditToolDetails = { diff: diff.diff, patch, firstChangedLine: diff.firstChangedLine };

    assertNotAborted(signal);
    const currentBytes = yield* readSnapshot;
    if (!sameBytes(currentBytes, beforeBytes)) {
      return yield* Effect.fail(
        new EditRejected({
          reason: 'file_changed',
          message: 'The file changed while the edit was being prepared. Re-read it and retry.',
        }),
      );
    }
    assertNotAborted(signal);

    const header = (bytes: Uint8Array): string =>
      formatFileHeader(displayPath(absolutePath, cwd, host.paths), computeFileTag(bytes, host.hostCrypto));
    if (applied.content === before) {
      const text = `No changes needed in ${params.path}.\n${header(beforeBytes)}\n[Earlier anchors are still valid.]`;
      return { content: [{ type: 'text', text }], details } satisfies EditResult;
    }

    const output = encoder.encode(`${hasBom ? '\ufeff' : ''}${editedText}`);
    yield* Effect.tryPromise({
      try: async () => getOrThrow(await filesystem.writeFile(absolutePath, output, BACKGROUND_CONTEXT)),
      catch: (cause) => new EditFailed({ cause }),
    });
    const outputTag = computeFileTag(output, host.hostCrypto);
    if (commitOptions?.onCommitted) {
      yield* Effect.tryPromise({
        try: async () => {
          await commitOptions.onCommitted!({
            path: absolutePath,
            ...(commitOptions.toolCallId ? { toolCallId: commitOptions.toolCallId } : {}),
            revisionRef: outputTag,
          });
        },
        catch: () => undefined,
      }).pipe(Effect.catch(() => Effect.void));
    }

    const count = applied.edits.length;
    const noun = count === 1 ? 'range' : 'ranges';
    const summary = `Edited ${params.path} (${count} ${noun}).`;
    const formatted = formatEditResult(
      summary,
      header(output),
      applied.edits,
      splitLines(before).length,
      splitLines(applied.content),
      commitOptions?.output,
    );
    const resultDetails = formatted.truncation ? { ...details, truncation: formatted.truncation } : details;
    return { content: [{ type: 'text', text: formatted.text }], details: resultDetails } satisfies EditResult;
  });
  return withFileMutationQueue(filesystem, absolutePath, async () => {
    // The outer admission signal cancels preparation. Hold the queue through reader
    // cleanup and retain the exact outcome even if retirement races a committed write.
    let settled: Exit.Exit<EditResult, EditFailed | EditRejected> | undefined;
    const exit = await invocation.runExit(
      Effect.uninterruptible(
        Effect.map(Effect.exit(transaction), (result) => {
          settled = result;
        }),
      ),
    );
    if (!settled) {
      if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) throw Cause.squash(exit.cause);
      throw new Error('Operation aborted');
    }
    if (Exit.isSuccess(settled)) return settled.value;
    const failure = Cause.squash(settled.cause);
    throw failure instanceof EditFailed ? failure.cause : failure;
  }).catch((cause: unknown) => {
    if (
      cause &&
      typeof cause === 'object' &&
      'code' in cause &&
      (cause.code === 'ENOENT' || cause.code === 'not_found')
    ) {
      throw new EditMissing({
        message: cause instanceof Error ? cause.message : `File not found: ${params.path}`,
        code: 'ENOENT',
        cause,
      });
    }
    throw cause;
  });
}

/** Anchored post-edit windows (changed lines plus one context line each side) so the next edit needs no read. */
function formatEditResult(
  summary: string,
  fileHeader: string,
  edits: readonly PreparedHashlineEdit[],
  beforeLineCount: number,
  lines: readonly string[],
  output?: EditOutputOptions,
): { readonly text: string; readonly truncation?: TruncationResult } {
  const isForModel = output?.forModel ?? true;
  const maxBytes = isForModel ? DEFAULT_MAX_BYTES : (output?.maxBytes ?? CODEMODE_MAX_BYTES);
  const windows: { start: number; end: number; wasStart: number; wasEnd: number }[] = [];
  let delta = 0;
  let sameShape = true;
  for (const edit of edits) {
    const added = replacementLines(edit.content).length;
    const removed = edit.to.line - edit.from.line + 1;
    if (added !== removed) sameShape = false;
    const first = edit.from.line + delta;
    const start = Math.max(1, first - 1);
    const end = Math.min(lines.length, first + added);
    const wasStart = Math.max(1, edit.from.line - 1);
    const wasEnd = Math.min(beforeLineCount, edit.to.line + 1);
    delta += added - removed;
    const last = windows.at(-1);
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
      last.wasEnd = wasEnd;
    } else {
      windows.push({ start, end, wasStart, wasEnd });
    }
  }

  const headerBytes = encoder.encode(fileHeader).byteLength + 1;
  const body = windows.flatMap((window) => [
    `[lines ${window.start}-${window.end}, was ${window.wasStart}-${window.wasEnd}]`,
    ...lines.slice(window.start - 1, window.end).map((line, index) => {
      const lineNumber = window.start + index;
      const full = formatTaggedLine(line, lineNumber);
      if (encoder.encode(full).byteLength <= maxBytes - headerBytes) return full;
      return formatTaggedLine(truncateLine(line).text, lineNumber, '', line);
    }),
  ]);
  const truncation = isForModel
    ? truncateHead([fileHeader, ...body].join('\n'))
    : truncateHead([fileHeader, ...body].join('\n'), { maxBytes, maxLines: Number.MAX_SAFE_INTEGER });
  const firstLine = edits[0]?.from.line ?? 1;
  const notices = [
    ...(truncation.truncated ? ['[More changed lines omitted. Use read for remaining anchors.]'] : []),
    sameShape
      ? '[Earlier anchors outside the edited ranges are still valid.]'
      : `[Earlier anchors stay valid above line ${firstLine}; re-read for other lines.]`,
  ];
  return {
    text: [summary, truncation.content, ...notices].join('\n'),
    ...(truncation.truncated ? { truncation } : {}),
  };
}

interface LineToken {
  readonly text: string;
  readonly ending: '\r\n' | '\n' | '\r' | '';
}

function restoreOriginalLineEndings(original: string, edits: readonly PreparedHashlineEdit[]): string {
  const tokens = tokenizeLines(original);
  const defaultEnding = tokens.find((token) => token.ending !== '')?.ending ?? '\n';
  for (const edit of [...edits].reverse()) {
    const start = edit.from.line - 1;
    const count = edit.to.line - edit.from.line + 1;
    const removed = tokens.slice(start, start + count);
    const inheritedEnding = removed.at(-1)?.ending ?? '';
    const internalEnding = removed.find((token) => token.ending !== '')?.ending ?? defaultEnding;
    const lines = replacementLines(edit.content);
    if (lines.length === 0 && removed.at(-1)?.ending === '' && start > 0) {
      const previous = tokens[start - 1];
      if (previous) tokens[start - 1] = { ...previous, ending: '' };
    }
    const replacements = lines.map<LineToken>((text, index) => ({
      text,
      ending: index === lines.length - 1 ? inheritedEnding : internalEnding,
    }));
    tokens.splice(start, count, ...replacements);
  }
  return tokens.map((token) => `${token.text}${token.ending}`).join('');
}

function tokenizeLines(content: string): LineToken[] {
  const tokens: LineToken[] = [];
  let start = 0;
  for (let index = 0; index < content.length; index += 1) {
    const character = content[index];
    if (character !== '\r' && character !== '\n') continue;
    const ending = character === '\r' && content[index + 1] === '\n' ? '\r\n' : character;
    tokens.push({ text: content.slice(start, index), ending });
    if (ending === '\r\n') index += 1;
    start = index + 1;
  }
  tokens.push({ text: content.slice(start), ending: '' });
  return tokens;
}

function replacementLines(content: string | null): string[] {
  if (content === null || content === '') return [];
  const normalized = normalizeToLf(content);
  const trimmed = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  return trimmed === '' ? [] : trimmed.split('\n');
}
