/**
 * Host-neutral output limits for tool results: the head truncation, line truncation and size
 * formatting Pi's coding tools use, for hosts that cannot load Pi (the Worker). Whichever of the
 * line and byte limits is hit first wins, and a line is never returned in part.
 */
const encoder = new TextEncoder();

export const DEFAULT_MAX_LINES = 2000;
export const DEFAULT_MAX_BYTES = 50 * 1024;
/** Longest grep match line shown before it is cut. */
export const GREP_MAX_LINE_LENGTH = 500;

export interface TruncationOptions {
  /** Maximum number of lines (default 2000). */
  readonly maxLines?: number;
  /** Maximum number of UTF-8 bytes (default 50 KiB). */
  readonly maxBytes?: number;
}

export interface TruncationResult {
  /** The kept content. */
  readonly content: string;
  readonly truncated: boolean;
  /** Which limit was hit, or null when nothing was cut. */
  readonly truncatedBy: 'lines' | 'bytes' | null;
  readonly totalLines: number;
  readonly totalBytes: number;
  /** Complete lines kept. */
  readonly outputLines: number;
  readonly outputBytes: number;
  /** Always false for head truncation; kept so the shape matches Pi's. */
  readonly lastLinePartial: boolean;
  /** The first line alone was over the byte limit, so nothing is kept. */
  readonly firstLineExceedsLimit: boolean;
  readonly maxLines: number;
  readonly maxBytes: number;
}

/** A trailing newline ends the last line rather than starting another. */
function splitLinesForCounting(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.split('\n');
  if (content.endsWith('\n')) lines.pop();
  return lines;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** Cut one line to `maxChars` characters and mark it. */
export function truncateLine(
  line: string,
  maxChars: number = GREP_MAX_LINE_LENGTH,
): { readonly text: string; readonly wasTruncated: boolean } {
  if (line.length <= maxChars) return { text: line, wasTruncated: false };
  return { text: `${line.slice(0, maxChars)}... [truncated]`, wasTruncated: true };
}

/** Keep the first lines of `content` that fit both limits. */
export function truncateHead(content: string, options: TruncationOptions = {}): TruncationResult {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const totalBytes = encoder.encode(content).byteLength;
  const lines = splitLinesForCounting(content);
  const totalLines = lines.length;

  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes,
      lastLinePartial: false,
      firstLineExceedsLimit: false,
      maxLines,
      maxBytes,
    };
  }

  const firstLine = lines[0] ?? '';
  if (encoder.encode(firstLine).byteLength > maxBytes) {
    return {
      content: '',
      truncated: true,
      truncatedBy: 'bytes',
      totalLines,
      totalBytes,
      outputLines: 0,
      outputBytes: 0,
      lastLinePartial: false,
      firstLineExceedsLimit: true,
      maxLines,
      maxBytes,
    };
  }

  const kept: string[] = [];
  let keptBytes = 0;
  let truncatedBy: 'lines' | 'bytes' = 'lines';
  for (let index = 0; index < lines.length && index < maxLines; index += 1) {
    const line = lines[index] ?? '';
    // Every line after the first carries the newline that joins it to the previous one.
    const lineBytes = encoder.encode(line).byteLength + (index > 0 ? 1 : 0);
    if (keptBytes + lineBytes > maxBytes) {
      truncatedBy = 'bytes';
      break;
    }
    kept.push(line);
    keptBytes += lineBytes;
  }
  if (kept.length >= maxLines && keptBytes <= maxBytes) truncatedBy = 'lines';

  const output = kept.join('\n');
  return {
    content: output,
    truncated: true,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines: kept.length,
    outputBytes: encoder.encode(output).byteLength,
    lastLinePartial: false,
    firstLineExceedsLimit: false,
    maxLines,
    maxBytes,
  };
}
