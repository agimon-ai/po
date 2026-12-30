import { Bytes } from 'effect';

import { DEFAULT_LINES, READ_CHUNK_BYTES } from '../../constants/logReader';
import { type Excerpt, type LogSummary, type TruncatedOutput } from '../../types/bashResult';
import type { ILogReader, LogQuery, LogSlice } from '../../types/logReader';
import type { RunnerSettings } from '../../types/runnerSettings';
import { boundExcerpt, composeExcerpt, countLines, createErrorScanner, formatSize } from '../bashResult';
import { fileGeneration } from '../logFile';
import { openOutput } from '../logTail';
import { getErrorMaxEntries, getResultMaxBytes, getResultMaxLines, getResultMaxTokens } from '../runnerConfig';
import {
  requireRunnerHostPlatform,
  type RunnerHostPlatform,
  type RunnerLocalFileHandle as PoLocalFileHandle,
} from '../runnerPlatform';

interface IndexedLine {
  readonly index: number;
  readonly text: string;
}

interface ScannedLog {
  readonly text: string;
  readonly lineCount: number;
  readonly totalLines: number;
  readonly completeBytes: number;
  readonly truncated: boolean;
  readonly lineNumbers?: number[];
}

export class LogReader implements ILogReader {
  constructor(private readonly platform?: RunnerHostPlatform) {}

  async read(logPath: string, query: LogQuery = {}, logsDir?: string): Promise<LogSlice> {
    let handle: PoLocalFileHandle | undefined;
    try {
      handle = await openOutput(logPath, logsDir, this.platform);
      const scanned = await scanLog(handle, query);
      if (!handle.statBigInt) throw new Error('LogReader requires handle.statBigInt.');
      const stat = await handle.statBigInt();
      return {
        ...scanned,
        generation: fileGeneration(stat),
        fileSize: Number(stat.size),
        path: logPath,
        exists: true,
      };
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
      return {
        text: '',
        lineCount: 0,
        totalLines: 0,
        fileSize: 0,
        completeBytes: 0,
        path: logPath,
        exists: false,
      };
    } finally {
      if (handle !== undefined) await handle.close();
    }
  }
}

async function scanLog(handle: PoLocalFileHandle, query: LogQuery): Promise<ScannedLog> {
  const limit = Math.max(0, Math.floor(query.lines ?? DEFAULT_LINES));
  const needle = query.grep ? (query.ignoreCase ? query.grep.toLowerCase() : query.grep) : undefined;
  const contextLines = Math.max(0, Math.floor(query.contextLines ?? 0));
  const maxBytes = getResultMaxBytes();
  const marker = '[output truncated] ';
  const retainedBudget = Math.max(0, maxBytes - new TextEncoder().encode(marker).byteLength);
  const buffer = new Uint8Array(READ_CHUNK_BYTES);
  const before: IndexedLine[] = [];
  const output: IndexedLine[] = [];
  let outputBytes = 0;
  let beforeBytes = 0;
  let outputTruncated = false;
  let totalLines = 0;
  let afterThrough = -1;
  let lastEmitted = -1;
  let lastByte: number | undefined;
  let bytesSeen = 0;
  let completeBytes = 0;

  const retain = (line: IndexedLine): void => {
    if (limit === 0) return;
    output.push(line);
    outputBytes += new TextEncoder().encode(line.text).byteLength + 1;
    while (output.length > limit || outputBytes > retainedBudget) {
      if (outputBytes > retainedBudget) outputTruncated = true;
      outputBytes -= new TextEncoder().encode(output.shift()!.text).byteLength + 1;
    }
  };
  const emit = (line: IndexedLine): void => {
    if (line.index <= lastEmitted) return;
    lastEmitted = line.index;
    retain(line);
  };
  const consume = (text: string): void => {
    const line = { index: totalLines, text };
    totalLines += 1;
    if (!needle) {
      retain(line);
      return;
    }

    const haystack = query.ignoreCase ? text.toLowerCase() : text;
    if (haystack.includes(needle)) {
      if (before.length < Math.min(line.index, contextLines)) outputTruncated = true;
      for (const previous of before) emit(previous);
      emit(line);
      afterThrough = Math.max(afterThrough, line.index + contextLines);
    } else if (line.index <= afterThrough) {
      emit(line);
    }
    before.push(line);
    beforeBytes += new TextEncoder().encode(text).byteLength + 1;
    while (before.length > contextLines || beforeBytes > retainedBudget) {
      beforeBytes -= new TextEncoder().encode(before.shift()!.text).byteLength + 1;
    }
  };

  const scanner = createLineScanner(retainedBudget - 1, consume);
  let position = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, position);
    if (bytesRead === 0) break;
    position += bytesRead;
    lastByte = buffer[bytesRead - 1];
    // A newline is a single byte in UTF-8 and never a continuation byte, so the
    // last one in this chunk ends the last complete line seen so far.
    const lastNewline = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
    if (lastNewline >= 0) completeBytes = bytesSeen + lastNewline + 1;
    bytesSeen += bytesRead;
    scanner.push(buffer.subarray(0, bytesRead));
  }
  scanner.end();

  const trailingNewline = lastByte === 0x0a;
  const body = output.map((line) => line.text).join('\n');
  const notice = outputTruncated ? utf8Prefix(marker, maxBytes) : '';
  const text = `${notice}${body}${!needle && trailingNewline && output.length > 0 ? '\n' : ''}`;
  const scanned: ScannedLog = {
    text,
    lineCount: output.length,
    totalLines,
    completeBytes,
    truncated: scanner.truncated || outputTruncated,
  };
  if (!needle) return scanned;
  return { ...scanned, lineNumbers: output.map((line) => line.index + 1) };
}

/**
 * Grep with context, matching the `product-stack logs` semantics so the two
 * surfaces behave the same. Overlapping and adjacent context windows merge.
 */
export function filterLogText(text: string, query: Pick<LogQuery, 'grep' | 'ignoreCase' | 'contextLines'>): string {
  if (!query.grep) return text;
  const lines = text.split('\n');
  const needle = query.ignoreCase ? query.grep.toLowerCase() : query.grep;
  const contextLines = Math.max(0, query.contextLines ?? 0);
  const ranges: Array<{ start: number; end: number }> = [];

  lines.forEach((line, index) => {
    const haystack = query.ignoreCase ? line.toLowerCase() : line;
    if (!haystack.includes(needle)) return;
    ranges.push({
      start: Math.max(0, index - contextLines),
      end: Math.min(lines.length - 1, index + contextLines),
    });
  });

  if (ranges.length === 0) return '';
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end + 1) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged.flatMap((range) => lines.slice(range.start, range.end + 1)).join('\n');
}

/** Reads a bounded head and tail plus exact metadata after the writer has flushed. */
export async function summarizeLog(
  path: string,
  maxLines = getResultMaxLines(),
  maxBytes = getResultMaxBytes(),
  maxTokens = getResultMaxTokens(),
  settings?: RunnerSettings,
  platform?: RunnerHostPlatform,
): Promise<LogSummary> {
  const host = requireRunnerHostPlatform(platform, 'summarizeLog');
  const localFiles = host.hostRuntime.localFiles;
  if (!localFiles) throw new Error('summarizeLog requires hostRuntime.localFiles.');
  let handle: PoLocalFileHandle | undefined;
  try {
    handle = await localFiles.open(path);
    const size = (await handle.stat()).size;
    const readBuffer = new Uint8Array(READ_CHUNK_BYTES);
    // Both ends are captured at the full budget; the line trim decides the split.
    const endLimit = Math.max(1, maxBytes + 1);
    let headBuffer: Uint8Array = new Uint8Array(0);
    let tailBuffer: Uint8Array = new Uint8Array(0);
    let newlineCount = 0;
    let lastByte: number | undefined;
    const scanned = createErrorScanner(getErrorMaxEntries(settings), settings);
    const scanner = createLineScanner(Math.min(maxBytes, getResultMaxBytes(undefined, settings)), (line) =>
      scanned.push(line),
    );
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(readBuffer, 0, readBuffer.byteLength, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      const chunk = readBuffer.subarray(0, bytesRead);
      for (const byte of chunk) if (byte === 0x0a) newlineCount += 1;
      lastByte = chunk.at(-1);
      if (headBuffer.byteLength < endLimit) {
        headBuffer = Bytes.concat([headBuffer, chunk.subarray(0, endLimit - headBuffer.byteLength)]);
      }
      tailBuffer = appendBufferTail(tailBuffer, chunk, endLimit);
      scanner.push(chunk);
    }
    scanner.end();
    const notice = scanner.truncated ? utf8Prefix('[line truncated] ', maxBytes) : '';
    const excerptBytes = Math.max(0, maxBytes - new TextEncoder().encode(notice).byteLength);
    const lines = newlineCount + (size > 0 && lastByte !== 0x0a ? 1 : 0);
    // The tail capture holds the whole file only while the file fits inside one
    // buffer. Past that the start is already gone from it, so the two ends have
    // to be composed instead.
    const excerpt =
      size <= tailBuffer.byteLength
        ? boundExcerpt(utf8Tail(tailBuffer, tailBuffer.byteLength), maxLines, excerptBytes, maxTokens, settings)
        : composeExcerpt(
            new TextDecoder('utf-8', { ignoreBOM: true }).decode(headBuffer),
            utf8Tail(tailBuffer, tailBuffer.byteLength),
            lines,
            maxLines,
            excerptBytes,
            scanned.entries(),
            maxTokens,
            settings,
          );
    return { tail: notice + excerpt.text, bytes: size, lines, tailLines: excerpt.lines };
  } catch {
    return { tail: '', bytes: 0, lines: 0, tailLines: 0 };
  } finally {
    if (handle !== undefined) await handle.close();
  }
}

/**
 * Keeps both ends of an oversized result and points at the file holding the rest.
 *
 * The notice states the file's real size and line count so the model does not
 * guess at offsets when it goes on to read the file, which is the failure this
 * whole policy exists to prevent.
 */
export async function truncateForResult(
  text: string,
  fullOutputPath: string,
  maxBytes = getResultMaxBytes(),
  maxLines = getResultMaxLines(),
  platform?: RunnerHostPlatform,
): Promise<TruncatedOutput> {
  const excerpt = boundExcerpt(text, maxLines, maxBytes);
  if (!excerpt.truncated) return { text, truncated: false, outputLines: excerpt.lines };

  return {
    text: `${excerpt.text}\n${await truncationNotice(excerpt, fullOutputPath, text, platform)}`,
    truncated: true,
    outputLines: excerpt.lines,
  };
}

async function truncationNotice(
  excerpt: Excerpt,
  fullOutputPath: string,
  text: string,
  platform?: RunnerHostPlatform,
): Promise<string> {
  // Counted from the file, never from `text`. What the caller holds in memory
  // is itself capped, so using it here would understate the file by orders of
  // magnitude and send the reader looking past the end of a much longer file.
  const file = await measureFile(fullOutputPath, platform);
  const totalLines = file?.lines ?? countLines(text);
  const fileSize = file?.bytes ?? new TextEncoder().encode(text).byteLength;

  return [
    `[output truncated: showing ${excerpt.lines.toLocaleString('en-US')} of ${totalLines.toLocaleString('en-US')} lines,`,
    `${excerpt.elidedLines.toLocaleString('en-US')} elided from the middle.`,
    `Full output is at ${fullOutputPath} (${formatSize(fileSize)}, ${totalLines.toLocaleString('en-US')} lines).`,
    `Inspect it with po-runner logs, or read the file with an offset near line ${totalLines.toLocaleString('en-US')}.]`,
  ].join(' ');
}

/** Real size and line count of the file the notice points at. */
async function measureFile(
  path: string,
  platform?: RunnerHostPlatform,
): Promise<{ bytes: number; lines: number } | undefined> {
  const localFiles = platform?.hostRuntime.localFiles;
  if (!localFiles) return undefined;
  let handle: PoLocalFileHandle | undefined;
  try {
    handle = await localFiles.open(path);
    const bytes = (await handle.stat()).size;
    const buffer = new Uint8Array(READ_CHUNK_BYTES);
    let newlineCount = 0;
    let lastByte: number | undefined;
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      const chunk = buffer.subarray(0, bytesRead);
      for (const byte of chunk) if (byte === 0x0a) newlineCount += 1;
      lastByte = chunk.at(-1);
    }
    return { bytes, lines: newlineCount + (bytes > 0 && lastByte !== 0x0a ? 1 : 0) };
  } catch {
    return undefined;
  } finally {
    if (handle !== undefined) await handle.close();
  }
}

function utf8Tail(encoded: Uint8Array, maxBytes: number): string {
  let start = Math.max(0, encoded.byteLength - maxBytes);
  while (start < encoded.byteLength && (encoded[start]! & 0xc0) === 0x80) start += 1;
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(encoded.subarray(start));
}

function appendBufferTail(current: Uint8Array, chunk: Uint8Array, limit: number): Uint8Array {
  if (chunk.byteLength >= limit) return new Uint8Array(chunk.subarray(chunk.byteLength - limit));
  const combined = Bytes.concat([current, chunk]);
  return combined.byteLength > limit ? new Uint8Array(combined.subarray(combined.byteLength - limit)) : combined;
}

/** Decodes ordinary lines whole, but never retains an unbounded partial record. */
function createLineScanner(maxBytes: number, consume: (line: string) => void) {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  const marker = '[line truncated]';
  const budget = Math.max(0, maxBytes);
  let pending = '';
  let discarding = false;
  let truncated = false;
  const append = (text: string): void => {
    let start = 0;
    for (;;) {
      const newline = text.indexOf('\n', start);
      const part = text.slice(start, newline < 0 ? undefined : newline);
      if (!discarding) {
        const combined = pending + part;
        if (new TextEncoder().encode(combined).byteLength > budget) {
          // ponytail: grep only matches the retained prefix; use a streaming matcher if full-line search is needed.
          pending =
            utf8Prefix(combined, Math.max(0, budget - new TextEncoder().encode(marker).byteLength)) +
            utf8Prefix(marker, budget);
          discarding = true;
          truncated = true;
        } else {
          pending = combined;
        }
      }
      if (newline < 0) break;
      consume(pending);
      pending = '';
      discarding = false;
      start = newline + 1;
    }
  };
  return {
    get truncated() {
      return truncated;
    },
    push(chunk: Uint8Array): void {
      append(decoder.decode(chunk, { stream: true }));
    },
    end(): void {
      append(decoder.decode());
      if (pending.length > 0 || discarding) consume(pending);
    },
  };
}

function utf8Prefix(text: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(text);
  let end = Math.min(bytes.byteLength, Math.max(0, maxBytes));
  while (end > 0 && end < bytes.byteLength && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(0, end));
}
