import { estimateTokens } from '@agimon-ai/po-agent/tokenEstimate';

import {
  BYTES_PER_KB,
  BYTES_PER_MB,
  ERROR_WINDOW_CHARS,
  MAX_VARIANTS_TRACKED,
  MIN_SHARED_AFFIX,
  PRAGMA_BYTES_CEILING,
  PRAGMA_LINES_CEILING,
  PRAGMA_PATTERN,
  PRAGMA_TOKENS_CEILING,
} from '../../constants/bashResult';
import type {
  BashFailureReason,
  ErrorLineScanner,
  Excerpt,
  LogSummarizer,
  LogSummary,
  ResultBudget,
  SalvagedError,
  ToolResult,
} from '../../types/bashResult';
import type { BashRunResult, CompletedRun } from '../../types/bashRunService';
import type { RunnerRecord } from '../../types/runnerRegistry';
import type { RunnerSettings } from '../../types/runnerSettings';
import { stripAnsi } from '../ansiScrub';
import {
  getErrorBudgetRatio,
  getErrorMaxEntries,
  getErrorMaxVariantsJoined,
  getErrorPatterns,
  getHeadRatio,
  getResultMaxBytes,
  getResultMaxLines,
  getResultMaxTokens,
  getSuccessResultMaxBytes,
  getSuccessResultMaxTokens,
} from '../runnerConfig';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

/** Variants retained per group while scanning; the rest only add to the count. */
/** Below this much shared text, joining reads worse than separate lines. */
/**
 * Severity anywhere in the opening of the line, not only at its start. Real
 * tooling buries it behind a tag or a timestamp: `[widget] build: error TS2322`.
 */
const SEVERITY_TOKEN =
  /(?<![\w\-/=.])(?:errors?|fatal|panic|exception|traceback|assertion|assert|fail(?:ed|ure|ures)?)\b/iu;
/** `0 errors` and `no failures` are the success case wearing the same words. */
const NEGATED_SEVERITY = /\b(?:no|not|without|zero|0)\s+$/iu;

export function textResult(text: string, details: Record<string, unknown> = {}): ToolResult {
  return { content: [{ type: 'text', text }], details };
}

export function errorResult(message: string): ToolResult {
  return textResult(`Error: ${message}`, { error: message });
}

/** Human-readable byte count, matching how pi reports output sizes. */
export function formatSize(bytes: number): string {
  if (bytes < BYTES_PER_KB) return `${bytes} B`;
  if (bytes < BYTES_PER_MB) return `${(bytes / BYTES_PER_KB).toFixed(1)} KB`;
  return `${(bytes / BYTES_PER_MB).toFixed(1)} MB`;
}

function formatCount(value: number): string {
  return value.toLocaleString('en-US');
}

export function countLines(text: string): number {
  if (text.length === 0) return 0;
  return text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length;
}

/** Accumulates grouped error lines while a log streams past, without holding it. */
class ErrorScan {
  private readonly byKey = new Map<string, { variants: string[]; count: number }>();

  constructor(
    private readonly maxEntries = getErrorMaxEntries(),
    private readonly settings?: RunnerSettings,
  ) {}

  push(line: string): void {
    if (!isErrorLine(line, this.settings)) return;
    const trimmed = line.trim();
    const key = normalizeErrorLine(line);
    const existing = this.byKey.get(key);
    if (existing) {
      existing.count += 1;
      // Only a line we have not seen verbatim earns a slot; identical repeats
      // are carried by the count alone.
      if (!existing.variants.includes(trimmed) && existing.variants.length < MAX_VARIANTS_TRACKED) {
        existing.variants.push(trimmed);
      }
      return;
    }
    if (this.byKey.size >= this.maxEntries) return;
    this.byKey.set(key, { variants: [trimmed], count: 1 });
  }

  entries(): SalvagedError[] {
    return [...this.byKey.values()];
  }
}

export function createErrorScanner(maxEntries = getErrorMaxEntries(), settings?: RunnerSettings): ErrorLineScanner {
  return new ErrorScan(maxEntries, settings);
}

/** Codex-style first-line pragma, for the one command that needs a wider result. */

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * Reads `# @po: {"maxResultBytes": 32768}` from the command's first line.
 *
 * The pragma is a shell comment, so it stays harmless if this parse is ever
 * skipped, and it survives verbatim into the log where a wider result can be
 * explained after the fact.
 */
export function parseResultPragma(command: string): ResultBudget {
  const match = PRAGMA_PATTERN.exec(command.split('\n', 1)[0] ?? '');
  if (!match?.[1]) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]);
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};

  const source = parsed as Record<string, unknown>;
  const maxBytes = positiveInteger(source.maxResultBytes);
  const maxLines = positiveInteger(source.maxResultLines);
  const maxTokens = positiveInteger(source.maxResultTokens);
  return {
    ...(maxBytes === undefined ? {} : { maxBytes: Math.min(maxBytes, PRAGMA_BYTES_CEILING) }),
    ...(maxLines === undefined ? {} : { maxLines: Math.min(maxLines, PRAGMA_LINES_CEILING) }),
    ...(maxTokens === undefined ? {} : { maxTokens: Math.min(maxTokens, PRAGMA_TOKENS_CEILING) }),
  };
}

function isErrorLine(line: string, settings?: RunnerSettings): boolean {
  // safety-cap: bound regex scan window at line start
  const opening = line.slice(0, ERROR_WINDOW_CHARS);
  const match = SEVERITY_TOKEN.exec(opening);
  if (match && !NEGATED_SEVERITY.test(opening.slice(0, match.index))) return true;
  // Project patterns extend the built-in matcher; tooling this does not
  // recognise is exactly why they exist, so they are not negation-checked.
  return getErrorPatterns(settings).some((pattern) => matchesCustomPattern(pattern, line));
}

const customPatterns = new Map<string, RegExp | undefined>();

function matchesCustomPattern(pattern: string, line: string): boolean {
  if (!customPatterns.has(pattern)) {
    try {
      customPatterns.set(pattern, new RegExp(pattern, 'iu'));
    } catch {
      customPatterns.set(pattern, undefined);
    }
  }
  return customPatterns.get(pattern)?.test(line) ?? false;
}

/** Masks the parts that differ between repeats of the same underlying failure. */
function normalizeErrorLine(line: string): string {
  return line
    .replace(/0x[0-9a-f]+/giu, '0x#')
    .replace(/\/[^\s:,)]+/gu, '/#')
    .replace(/\d+/gu, '#')
    .trim()
    .toLowerCase();
}

/**
 * Collapses repeats so one failure repeated two hundred times costs one slot.
 * Counting continues past the entry cap so the tallies stay honest.
 */
export function collectErrorLines(
  lines: Iterable<string>,
  maxEntries = getErrorMaxEntries(),
  settings?: RunnerSettings,
): SalvagedError[] {
  const scan = new ErrorScan(maxEntries, settings);
  for (const line of lines) scan.push(line);
  return scan.entries();
}

function commonAffixLengths(values: readonly string[]): { prefix: number; suffix: number } {
  const shortest = values.reduce((min, value) => Math.min(min, value.length), Infinity);
  let prefix = 0;
  while (prefix < shortest && values.every((value) => value[prefix] === values[0]![prefix])) prefix += 1;
  let suffix = 0;
  while (
    suffix < shortest - prefix &&
    values.every((value) => value[value.length - 1 - suffix] === values[0]![values[0]!.length - 1 - suffix])
  ) {
    suffix += 1;
  }
  return { prefix, suffix };
}

/** Back off to a whitespace boundary so the brackets hold whole tokens. */
function retreatToBoundary(value: string, length: number): number {
  const boundary = value.lastIndexOf(' ', Math.max(0, length - 1));
  return boundary >= 0 ? boundary + 1 : 0;
}

function advanceToBoundary(value: string, length: number): number {
  const cut = value.length - length;
  const boundary = value.indexOf(' ', cut);
  return boundary >= 0 ? value.length - boundary : 0;
}

/**
 * One line per distinct failure would be ideal, but repeats of one failure
 * across many files are the common case. Sharing the fixed text and joining
 * only the parts that differ keeps every file name without paying for the
 * message N times.
 */
function renderGroup(group: SalvagedError, settings?: RunnerSettings): string {
  const [first] = group.variants;
  if (first === undefined) return '';
  if (group.variants.length === 1) {
    return group.count > 1 ? `${first} (\u00d7${formatCount(group.count)})` : first;
  }

  const shown = group.variants.slice(0, getErrorMaxVariantsJoined(settings));
  const { prefix, suffix } = commonAffixLengths(shown);
  const head = first.slice(0, retreatToBoundary(first, prefix));
  const tailLength = advanceToBoundary(first, suffix);
  const tail = tailLength > 0 ? first.slice(first.length - tailLength) : '';
  if (head.length + tail.length < MIN_SHARED_AFFIX) return shown.join('\n');

  const middles = shown.map((value) => value.slice(head.length, value.length - tail.length));
  const overflow = group.variants.length - shown.length;
  const joined = overflow > 0 ? `${middles.join('|')}|+${formatCount(overflow)}` : middles.join('|');
  return `${head}[${joined}]${tail}`;
}

function renderSalvaged(errors: readonly SalvagedError[], maxBytes: number, settings?: RunnerSettings): string[] {
  const rendered: string[] = [];
  let used = 0;
  for (const group of errors) {
    const text = renderGroup(group, settings);
    if (text.length === 0) continue;
    const cost = encoder.encode(text).byteLength + 1;
    if (used + cost > maxBytes) break;
    rendered.push(text);
    used += cost;
  }
  return rendered;
}

interface Side {
  readonly text: string;
  readonly count: number;
}

function elisionMarker(elidedLines: number, salvagedCount = 0): string {
  const unit = elidedLines === 1 ? 'line' : 'lines';
  const errors = salvagedCount > 0 ? `, ${formatCount(salvagedCount)} shown below` : '';
  return `\u2026 [${formatCount(elidedLines)} ${unit} elided${errors}] \u2026`;
}

function splitTextLines(text: string): { lines: string[]; trailingNewline: boolean } {
  const trailingNewline = text.endsWith('\n');
  const lines = text.split('\n');
  if (trailingNewline) lines.pop();
  return { lines, trailingNewline };
}

/** Whole lines only: a fragment of a line reads as data that was never there. */
function takeSide(
  lines: readonly string[],
  maxCount: number,
  maxBytes: number,
  fromEnd: boolean,
  maxTokens = Number.POSITIVE_INFINITY,
): Side {
  if (maxBytes <= 0 || maxCount <= 0) return { text: '', count: 0 };
  const ordered = fromEnd ? [...lines].reverse() : [...lines];
  const taken: string[] = [];
  let used = 0;
  let tokens = 0;
  for (const line of ordered) {
    if (taken.length >= maxCount) break;
    const cost = encoder.encode(line).byteLength + (taken.length > 0 ? 1 : 0);
    // Dense output costs far more context than its byte count implies, so the
    // token ceiling stops the side even while bytes remain. The separator is
    // charged too: summing per-line estimates otherwise drifts past the ceiling
    // once the newlines between them are counted.
    const lineTokens = estimateTokens(line) + (taken.length > 0 ? 1 : 0);
    if (used + cost > maxBytes || tokens + lineTokens > maxTokens) break;
    taken.push(line);
    used += cost;
    tokens += lineTokens;
  }
  if (taken.length === 0) return { text: '', count: 0 };
  const restored = fromEnd ? taken.reverse() : taken;
  return { text: restored.join('\n'), count: restored.length };
}

/**
 * Used only when no whole line fits either side, which means the source has no
 * usable line boundary. A clamped fragment beats returning nothing at all.
 */
function clampedFragment(text: string, limitBytes: number): Side {
  const clamped = utf8Tail(encoder.encode(text), limitBytes);
  const newline = clamped.indexOf('\n');
  const whole = newline >= 0 ? clamped.slice(newline + 1) : clamped;
  return { text: whole, count: whole.length > 0 ? 1 : 0 };
}

/** Charged against the budget so the composed excerpt still honours the ceiling. */
function markerReservation(totalLines: number): number {
  return encoder.encode(elisionMarker(totalLines)).byteLength + 2;
}

function assembleSides(
  head: Side,
  tail: Side,
  elidedLines: number,
  trailingNewline: boolean,
  limitBytes: number,
  salvaged: readonly string[] = [],
): Excerpt {
  const opening = elidedLines > 0 ? [elisionMarker(elidedLines, salvaged.length)] : [];
  const closing = elidedLines > 0 && salvaged.length > 0 ? ['\u2026'] : [];
  const parts = [head.text, ...opening, ...salvaged, ...closing, tail.text].filter((part) => part.length > 0);
  const body = parts.join('\n');
  const withNewline = trailingNewline && body.length > 0 ? `${body}\n` : body;
  const encoded = encoder.encode(withNewline);
  // Last resort: the ceiling is a hard promise to the caller.
  const text = encoded.byteLength > limitBytes ? utf8Tail(encoded, limitBytes) : withNewline;
  return { text, lines: head.count + tail.count, truncated: true, elidedLines: Math.max(0, elidedLines) };
}

function budgetFor(
  maxLines: number,
  maxBytes: number,
  totalLines: number,
  maxTokens: number,
  settings?: RunnerSettings,
) {
  const limitLines = Math.max(1, Math.floor(maxLines));
  const usable = Math.max(0, maxBytes - markerReservation(totalLines));
  // The marker is charged against both ceilings; counting it in bytes alone let
  // the composed excerpt drift past the token ceiling.
  const tokens = Math.max(1, Math.floor(maxTokens) - estimateTokens(elisionMarker(totalLines)));
  return {
    limitLines,
    headLines: Math.max(1, Math.floor(limitLines * getHeadRatio(settings))),
    headBytes: Math.max(0, Math.floor(usable * getHeadRatio(settings))),
    headTokens: Math.max(1, Math.floor(tokens * getHeadRatio(settings))),
    usable,
    tokens,
  };
}

/**
 * Bounds text to the budget, keeping a leading excerpt as well as the tail.
 *
 * Failures announce themselves at both ends: a command that could not start
 * says so on line one, and a command that died says so on the last. Keeping
 * only the tail loses the first kind entirely.
 */
export function boundExcerpt(
  text: string,
  maxLines = getResultMaxLines(),
  maxBytes = getResultMaxBytes(),
  maxTokens = getResultMaxTokens(),
  settings?: RunnerSettings,
): Excerpt {
  if (text.length === 0) return { text: '', lines: 0, truncated: false, elidedLines: 0 };
  const { lines, trailingNewline } = splitTextLines(text);
  const totalBytes = encoder.encode(text).byteLength;
  const limitBytes = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : totalBytes;
  const limitLines = Math.max(1, Math.floor(maxLines));
  if (lines.length <= limitLines && totalBytes <= limitBytes && estimateTokens(text) <= maxTokens) {
    return { text, lines: lines.length, truncated: false, elidedLines: 0 };
  }

  const budget = budgetFor(maxLines, limitBytes, lines.length, maxTokens, settings);
  const head = takeSide(lines, budget.headLines, budget.headBytes, false, budget.headTokens);
  const rest = lines.slice(head.count);
  // Reserved only when the region beyond the head actually holds errors, so a
  // clean run still spends the whole remaining budget on its tail.
  const errorBytes = rest.some((line) => isErrorLine(line, settings))
    ? Math.floor(budget.usable * getErrorBudgetRatio(settings))
    : 0;
  const tailBytes = budget.usable - encoder.encode(head.text).byteLength - errorBytes;
  const tailTokens = budget.tokens - estimateTokens(head.text);
  const tail = takeSide(rest, Math.max(1, budget.limitLines - head.count), tailBytes, true, tailTokens);
  if (head.count === 0 && tail.count === 0) {
    const fragment = clampedFragment(text, limitBytes);
    return { text: fragment.text, lines: fragment.count, truncated: true, elidedLines: lines.length - fragment.count };
  }
  const middle = lines.slice(head.count, lines.length - tail.count);
  const salvaged =
    errorBytes > 0
      ? renderSalvaged(collectErrorLines(middle, getErrorMaxEntries(settings), settings), errorBytes, settings)
      : [];
  return assembleSides(head, tail, lines.length - head.count - tail.count, trailingNewline, limitBytes, salvaged);
}

/**
 * Same budget as `boundExcerpt`, for callers that streamed the two ends
 * separately and never held the middle. `totalLines` counts the whole source,
 * so the marker states what was dropped rather than what was captured.
 */
export function composeExcerpt(
  headSource: string,
  tailSource: string,
  totalLines: number,
  maxLines = getResultMaxLines(),
  maxBytes = getResultMaxBytes(),
  errors: readonly SalvagedError[] = [],
  maxTokens = getResultMaxTokens(),
  settings?: RunnerSettings,
): Excerpt {
  const limitBytes = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : Number.MAX_SAFE_INTEGER;
  const budget = budgetFor(maxLines, limitBytes, totalLines, maxTokens, settings);
  const headLines = splitTextLines(headSource).lines;
  const { lines: tailLines, trailingNewline } = splitTextLines(tailSource);
  // The line at each cut is a fragment of a line neither capture saw whole.
  const head = takeSide(headLines.slice(0, -1), budget.headLines, budget.headBytes, false, budget.headTokens);
  const errorBytes = errors.length > 0 ? Math.floor(budget.usable * getErrorBudgetRatio(settings)) : 0;
  const tailBytes = budget.usable - encoder.encode(head.text).byteLength - errorBytes;
  const tailTokens = budget.tokens - estimateTokens(head.text);
  const tail = takeSide(tailLines.slice(1), Math.max(1, budget.limitLines - head.count), tailBytes, true, tailTokens);
  if (head.count === 0 && tail.count === 0) {
    const fragment = clampedFragment(tailSource, limitBytes);
    return {
      text: fragment.text,
      lines: fragment.count,
      truncated: true,
      elidedLines: Math.max(0, totalLines - fragment.count),
    };
  }
  const salvaged = errorBytes > 0 ? renderSalvaged(errors, errorBytes, settings) : [];
  return assembleSides(
    head,
    tail,
    Math.max(0, totalLines - head.count - tail.count),
    trailingNewline,
    limitBytes,
    salvaged,
  );
}

/** Applies Po's line and byte ceilings to text already held in memory. */
export function summarizeText(
  text: string,
  maxLines = getResultMaxLines(),
  maxBytes = getResultMaxBytes(),
): Pick<LogSummary, 'tail' | 'tailLines'> {
  const excerpt = boundExcerpt(text, maxLines, maxBytes);
  return { tail: excerpt.text, tailLines: excerpt.lines };
}

/** Bounds the complete model-facing result after status and recovery text are attached. */
export function boundResultText(
  text: string,
  maxBytes = getResultMaxBytes(),
  settings?: RunnerSettings,
  maxTokens = getResultMaxTokens(),
): string {
  return boundExcerpt(text, getResultMaxLines(settings), maxBytes, maxTokens, settings).text;
}

/**
 * Keeps both ends of an oversized result and points at the file holding the rest.
 *
 * The notice states the file's real size and line count so the model does not
 * guess at offsets when it goes on to read the file, which is the failure this
 * whole policy exists to prevent.
 */

function utf8Tail(encoded: Uint8Array, maxBytes: number): string {
  let start = Math.max(0, encoded.byteLength - maxBytes);
  while (start < encoded.byteLength && (encoded[start]! & 0xc0) === 0x80) start += 1;
  return decoder.decode(encoded.subarray(start));
}

/** `name  pid 1234  up 3m  sleep 60`: one runner per line. */
export function formatRunnerLine(record: RunnerRecord, now = Date.now()): string {
  const mode = record.interactive ? ' interactive' : '';
  return `${record.name}  pid ${record.pid}  up ${formatUptime(record.startedAt, now)}${mode}  ${record.command}`;
}

export function formatUptime(startedAt: string, now: number): string {
  const started = Date.parse(startedAt);
  if (Number.isNaN(started)) return 'unknown';
  const seconds = Math.max(0, Math.floor((now - started) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

const PROMOTION_REASONS: Record<'requested' | 'threshold' | 'interactive', string> = {
  requested: 'Started in the background',
  threshold: 'Over the background threshold',
  interactive: 'Started interactively',
};

/** The telemetry failure kind each reason belongs to; any other reason is `unknown`. */
const FAILURE_KINDS: Partial<Record<BashFailureReason, string>> = {
  nonzero_exit: 'exit_code',
  deadline_exceeded: 'timeout',
  cancelled: 'aborted',
  approval_denied: 'permission',
  invalid_arguments: 'validation',
};
const FAILURE_REASONS = new Set<string>([
  'nonzero_exit',
  'deadline_exceeded',
  'cancelled',
  'approval_denied',
  'invalid_arguments',
  'launch_failed',
  'supervision_failed',
  'result_format_failed',
  'result_policy_failed',
  'stop_failed',
  'signaled',
  'internal_error',
]);

/** The `details.failure` a failed Bash result carries for telemetry. */
export function bashFailure(reason: BashFailureReason): { kind: string; reason: BashFailureReason } {
  return { kind: FAILURE_KINDS[reason] ?? 'unknown', reason };
}

/** An error whose `code` names why it failed, so a catch further up can classify it without reading its message. */
export function bashFailureError(message: string, reason: BashFailureReason): Error {
  return Object.assign(new Error(message), { code: reason });
}

/** The reason a caught error names through its `code`, or `fallback` when it names none. */
export function bashFailureReason(error: unknown, fallback: BashFailureReason): BashFailureReason {
  const code = error instanceof Error ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && FAILURE_REASONS.has(code) ? (code as BashFailureReason) : fallback;
}

function completionFailed(result: CompletedRun, expectedExitCode: number): boolean {
  return (
    result.timedOut === true ||
    result.signal !== null ||
    (result.exitCode !== null && result.exitCode !== 0 && result.exitCode !== expectedExitCode)
  );
}

function completionFailure(result: CompletedRun): { kind: string; reason?: BashFailureReason } {
  if (result.timedOut) return bashFailure('deadline_exceeded');
  if (result.aborted) return bashFailure('cancelled');
  if (typeof result.exitCode === 'number' && Number.isFinite(result.exitCode) && result.exitCode !== 0)
    return bashFailure('nonzero_exit');
  if (result.signal !== null) return bashFailure('signaled');
  return { kind: 'unknown' };
}

function completionStatus(result: CompletedRun): string | undefined {
  if (result.timedOut === true) return 'Timed out: exceeded the requested timeout.';
  if (result.signal !== null) return `Signal: ${result.signal}`;
  if (result.exitCode === null) return 'Exit status unavailable.';
  if (result.exitCode !== 0) return `Exit: ${result.exitCode}`;
  return undefined;
}

const emptyLogSummary: LogSummarizer = () => ({ tail: '', bytes: 0, lines: 0, tailLines: 0 });

export async function formatRunResult(
  result: BashRunResult,
  budget: ResultBudget = {},
  summarizeLog: LogSummarizer = emptyLogSummary,
  settings?: RunnerSettings,
  environment: Record<string, string | undefined> = {},
  throwOnFailure = true,
  expectedExitCode = 0,
): Promise<ToolResult> {
  if (result.kind === 'failed') {
    throw bashFailureError(
      [
        `Could not start runner "${result.name}": ${result.error}`,
        'Next: correct the reported launch or supervision problem. Retry only after changing the command or environment.',
      ].join('\n'),
      result.reason ?? 'launch_failed',
    );
  }

  if (result.kind === 'promoted') {
    const reason = PROMOTION_REASONS[result.reason];
    const body = [
      `${reason}: runner "${result.name}" (${result.id}) is running in the background.`,
      'Its exit is reported here when it finishes; no need to poll.',
      `Streaming log: ${result.logPath}`,
      `Status: po-runner logs ${result.id}`,
    ].join('\n');
    return textResult(body, {
      id: result.id,
      runner: result.name,
      pid: result.pid,
      logPath: result.logPath,
      promoted: true,
      reason: result.reason,
    });
  }

  const succeeded = !completionFailed(result, expectedExitCode);
  const maxLines = budget.maxLines ?? getResultMaxLines(settings);
  const maxBytes =
    budget.maxBytes ??
    (succeeded ? getSuccessResultMaxBytes(environment, settings) : getResultMaxBytes(environment, settings));
  const maxTokens =
    budget.maxTokens ??
    (succeeded ? getSuccessResultMaxTokens(environment, settings) : getResultMaxTokens(environment, settings));
  const log = await summarizeLog(result.logPath, maxLines, maxBytes, maxTokens);
  const useCapturedOutput = !result.rtkOutput && log.tail.length === 0 && result.output.length > 0;
  let tail: string;
  let tailLines: number;
  let outputLines: number;
  let outputBytes: number;
  let truncated: boolean;
  if (result.rtkOutput) {
    const clipped = encoder.encode(result.rtkOutput.output).byteLength < result.rtkOutput.bytes;
    const bounded = clipped
      ? composeExcerpt(
          result.rtkOutput.head,
          result.rtkOutput.output,
          result.rtkOutput.lines,
          maxLines,
          maxBytes,
          [],
          maxTokens,
          settings,
        )
      : boundExcerpt(result.rtkOutput.output, maxLines, maxBytes, maxTokens, settings);
    tail = bounded.text;
    tailLines = bounded.lines;
    outputLines = result.rtkOutput.lines;
    outputBytes = result.rtkOutput.bytes;
    truncated = outputLines > tailLines || outputBytes > encoder.encode(tail).byteLength;
  } else {
    tail = useCapturedOutput ? result.output : log.tail;
    tailLines = useCapturedOutput ? countLines(tail) : log.tailLines;
    outputLines = Math.max(log.lines, tailLines);
    outputBytes = useCapturedOutput ? encoder.encode(tail).byteLength : log.bytes;
    truncated = !useCapturedOutput && (outputLines > tailLines || outputBytes > encoder.encode(tail).byteLength);
  }
  const plainTail = stripAnsi(tail).replace(/\r?\n$/u, '');
  const failed = !succeeded;
  const status = completionStatus(result);
  const textLines: string[] = [];
  if (plainTail.length === 0) {
    textLines.push(status === undefined ? 'Completed with no output.' : 'No output.');
  } else if (truncated) {
    const label = result.rtkOutput ? `RTK ${result.rtkOutput.filter} excerpt` : 'Log excerpt';
    textLines.push(
      `${label} (${tailLines.toLocaleString('en-US')} of ${outputLines.toLocaleString('en-US')} lines):\n${plainTail}`,
    );
  } else {
    textLines.push(plainTail);
  }
  if (status !== undefined) textLines.push(status);
  if (result.rtkWarning) textLines.push(result.rtkWarning);
  if (truncated) {
    const label = result.rtkOutput ? 'Complete raw log' : 'Full log';
    textLines.push(
      `${label}: ${result.logPath} (${formatSize(log.bytes)}, ${log.lines.toLocaleString('en-US')} lines); inspect with po-runner logs ${result.id}`,
    );
  } else if (failed && plainTail.length === 0) {
    textLines.push(
      `Log: ${result.logPath}`,
      'Next: run one read-only diagnostic; retry only after correcting the cause.',
    );
  }
  const text = boundResultText(
    textLines.join('\n'),
    maxBytes,
    settings,
    settings === undefined ? undefined : maxTokens,
  );
  const details = {
    id: result.id,
    runner: result.name,
    exitCode: result.exitCode,
    logPath: result.logPath,
    backend: result.backend,
    fileSize: log.bytes,
    lines: useCapturedOutput ? tailLines : log.lines,
    tail,
    tailLines,
    ...(result.rtkOutput
      ? {
          rtkFilter: result.rtkOutput.filter,
          rtkOutputBytes: result.rtkOutput.bytes,
          rtkOutputLines: result.rtkOutput.lines,
        }
      : {}),
    ...(result.rtkWarning ? { rtkWarning: result.rtkWarning } : {}),
    ...(result.timedOut ? { timedOut: true } : {}),
    ...(typeof result.exitCode === 'number' && Number.isFinite(result.exitCode) ? { exit_code: result.exitCode } : {}),
    ...(result.timedOut || result.aborted || failed ? { failure: completionFailure(result) } : {}),
  };
  if (failed && throwOnFailure) {
    const reason = completionFailure(result).reason;
    throw reason === undefined ? new Error(text) : bashFailureError(text, reason);
  }
  return textResult(text, details);
}
