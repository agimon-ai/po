import type { PoHeadlessExecutionContext } from '../../schemas/headlessSession';
import type { BoundToolTextOptions, BoundToolTextResult, ToolOutputContext, ToolTextLimits } from './type';

export type {
  BoundToolTextOptions,
  BoundToolTextResult,
  ToolOutputContext,
  ToolTextLimits,
  ToolTextRetain,
} from './type';

const CODEMODE_INVOCATION: { readonly surface: 'codemode' } = Object.freeze({ surface: 'codemode' });

/**
 * Whether this call's text goes straight to the model, so the tool must trim it. False only when the host stamped
 * the call as made from code mode, where `exec` trims the combined result once. Trimming only; never authorization.
 */
export function forModel(context?: ToolOutputContext): boolean {
  return context?.invocation?.surface !== CODEMODE_INVOCATION.surface;
}

/**
 * Stamps a direct tool call made from inside code mode, so the tool skips model-facing trimming and `exec` trims
 * once. Use only at trusted host or namespace boundaries that call `PoHeadlessTool.execute`, never with tool
 * arguments. Controls output trimming only; never use for authorization, permissions, or approval decisions.
 */
export function codemodeToolContext<T extends PoHeadlessExecutionContext>(
  context: T,
): T & { readonly invocation: { readonly surface: 'codemode' } } {
  return { ...context, invocation: CODEMODE_INVOCATION };
}

/** Room kept for the omission marker so the result stays within every limit. */
const MARKER_RESERVE = 96;

/** UTF-8 length of `text` without allocating, counting a lone surrogate as the 3-byte replacement character. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && isLow(text.charCodeAt(index + 1))) {
      bytes += 4;
      index++;
    } else bytes += 3;
  }
  return bytes;
}

const isLow = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;
const isHigh = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;

function lineCount(text: string): number {
  if (text.length === 0) return 0;
  let newlines = 0;
  for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) newlines++;
  return newlines + (text.endsWith('\n') ? 0 : 1);
}

interface Budget {
  chars: number;
  bytes: number;
  lines: number;
}

function fits(limits: ToolTextLimits, chars: number, bytes: number, lines: number): boolean {
  return (
    (limits.maxChars === undefined || chars <= limits.maxChars) &&
    (limits.maxBytes === undefined || bytes <= limits.maxBytes) &&
    (limits.maxLines === undefined || lines <= limits.maxLines)
  );
}

/** Longest prefix of `line` within the char and byte budget, never splitting a surrogate pair. */
function cutPrefix(line: string, budget: Budget): string {
  let end = Math.min(line.length, budget.chars);
  while (end > 0 && utf8Length(line.slice(0, end)) > budget.bytes) end = Math.max(0, end - Math.max(1, end >> 3));
  while (end < line.length && end < budget.chars && utf8Length(line.slice(0, end + 1)) <= budget.bytes) end++;
  if (end > 0 && end < line.length && isHigh(line.charCodeAt(end - 1)) && isLow(line.charCodeAt(end))) end--;
  return line.slice(0, end);
}

/** Longest suffix of `line` within the char and byte budget, never splitting a surrogate pair. */
function cutSuffix(line: string, budget: Budget): string {
  let start = Math.max(0, line.length - budget.chars);
  while (start < line.length && utf8Length(line.slice(start)) > budget.bytes)
    start = Math.min(line.length, start + Math.max(1, (line.length - start) >> 3));
  while (start > 0 && line.length - start < budget.chars && utf8Length(line.slice(start - 1)) <= budget.bytes) start--;
  if (start > 0 && start < line.length && isHigh(line.charCodeAt(start - 1)) && isLow(line.charCodeAt(start))) start++;
  return line.slice(start);
}

/** Whole lines from one end within `budget`; a first line too long on its own is cut on a character boundary. */
function take(
  lines: readonly string[],
  budget: Budget,
  fromEnd: boolean,
  stopAt: number,
): { text: string; count: number } {
  const kept: string[] = [];
  let chars = 0;
  let bytes = 0;
  for (let step = 0; step < stopAt; step++) {
    const line = lines[fromEnd ? lines.length - 1 - step : step] ?? '';
    const lineBytes = utf8Length(line);
    if (kept.length < budget.lines && chars + line.length <= budget.chars && bytes + lineBytes <= budget.bytes) {
      kept.push(line);
      chars += line.length;
      bytes += lineBytes;
      continue;
    }
    if (kept.length === 0 && budget.lines > 0) {
      const room = { chars: budget.chars, bytes: budget.bytes, lines: 1 };
      const part = fromEnd ? cutSuffix(line, room) : cutPrefix(line, room);
      if (part.length > 0) return { text: part, count: 0 };
    }
    break;
  }
  if (fromEnd) kept.reverse();
  return { text: kept.join(''), count: kept.length };
}

/**
 * Bound text for the model synchronously: whole lines from the start, the end, or both, within every limit, with
 * one explicit marker naming the omitted lines and bytes. Text within the limits is returned unchanged.
 */
export function trimToolText(options: Omit<BoundToolTextOptions, 'spill'>): BoundToolTextResult {
  const { text } = options;
  const originalChars = text.length;
  const originalBytes = utf8Length(text);
  const originalLines = lineCount(text);
  const unchanged = {
    text,
    truncated: false,
    originalChars,
    originalBytes,
    originalLines,
    omittedChars: 0,
    omittedBytes: 0,
    omittedLines: 0,
  };
  if (fits(options, originalChars, originalBytes, originalLines)) return unchanged;
  const budget: Budget = {
    chars: Math.max(0, (options.maxChars ?? Number.MAX_SAFE_INTEGER) - MARKER_RESERVE),
    bytes: Math.max(0, (options.maxBytes ?? Number.MAX_SAFE_INTEGER) - MARKER_RESERVE),
    lines: Math.max(0, (options.maxLines ?? Number.MAX_SAFE_INTEGER) - 1),
  };
  const lines = text.split(/(?<=\n)/u);
  const ratio = options.retain === 'head' ? 1 : options.retain === 'tail' ? 0 : clamp(options.headRatio ?? 0.5);
  const headBudget: Budget = {
    chars: Math.floor(budget.chars * ratio),
    bytes: Math.floor(budget.bytes * ratio),
    lines: Math.floor(budget.lines * ratio),
  };
  const head = ratio > 0 ? take(lines, headBudget, false, lines.length) : { text: '', count: 0 };
  const tailBudget: Budget = {
    chars: budget.chars - head.text.length,
    bytes: budget.bytes - utf8Length(head.text),
    lines: budget.lines - lineCount(head.text),
  };
  const tail =
    ratio < 1
      ? take(lines, tailBudget, true, lines.length - head.count - (head.count === 0 && head.text ? 1 : 0))
      : { text: '', count: 0 };
  const omittedChars = originalChars - head.text.length - tail.text.length;
  const omittedBytes = originalBytes - utf8Length(head.text) - utf8Length(tail.text);
  const omittedLines = Math.max(1, originalLines - lineCount(head.text) - lineCount(tail.text));
  const marker = `[... ${omittedLines} line${omittedLines === 1 ? '' : 's'} (${omittedBytes} bytes) omitted ...]`;
  const before = head.text === '' || head.text.endsWith('\n') ? '' : '\n';
  const after = tail.text === '' ? '' : '\n';
  return {
    text: `${head.text}${before}${marker}${after}${tail.text}`,
    truncated: true,
    originalChars,
    originalBytes,
    originalLines,
    omittedChars,
    omittedBytes,
    omittedLines,
  };
}

const clamp = (value: number): number => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0.5);

/**
 * Bound text for the model and, when it was trimmed and a `spill` is injected, persist the full text once.
 * Host-neutral: no Node imports. Code-mode callers skip this and keep only their safety caps.
 */
export async function boundToolText(options: BoundToolTextOptions): Promise<BoundToolTextResult> {
  const { spill, ...limits } = options;
  const result = trimToolText(limits);
  if (!result.truncated || spill === undefined) return result;
  try {
    return { ...result, spillPath: await spill(options.text) };
  } catch {
    return result;
  }
}
