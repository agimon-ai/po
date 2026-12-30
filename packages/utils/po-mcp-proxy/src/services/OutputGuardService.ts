/**
 * OutputGuardService
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Single responsibility: bound model-facing MCP tool output
 *
 * CODING STANDARDS:
 * - Never throw from the guard; a spill failure degrades to an inline notice
 * - Keep the guard pure with respect to the caller's result object (return a copy)
 *
 * AVOID:
 * - Truncating image blocks (they are delivered as native image content, not text)
 * - Reordering or dropping non-text content blocks
 */

import type { CallToolResult } from '@modelcontextprotocol/client';

import { type ProxyHostService, requireProxyHost } from '../host';

/** Default cap on the combined text of a single tool result. */
export const DEFAULT_OUTPUT_MAX_BYTES = 50 * 1024;

/** Default cap on the number of text lines in a single tool result. */
export const DEFAULT_OUTPUT_MAX_LINES = 2000;

/** Default cap on the serialized size of `structuredContent`. */
export const DEFAULT_STRUCTURED_MAX_BYTES = 16 * 1024;

const CONTENT_SUMMARY_LIMIT = 20;
const KEY_PREVIEW_LIMIT = 20;
const KEY_PREVIEW_SAFETY_CHARS = 120;

/** Environment kill switch; set to 0/false/no/off to disable the guard entirely. */
export const OUTPUT_GUARD_ENV_VAR = 'MCP_OUTPUT_GUARD';

export interface OutputGuardOptions {
  /** Defaults to true unless the env kill switch says otherwise. */
  enabled?: boolean;
  maxBytes?: number;
  maxLines?: number;
  structuredMaxBytes?: number;
  /** Injected filesystem/path host service for spilling oversized payloads. */
  host?: ProxyHostService;
}

/** Reported on `_meta['agiflowai/outputGuard']` when a result was truncated. */
export interface OutputGuardReport {
  truncated: true;
  originalBytes: number;
  returnedBytes: number;
  originalLines: number;
  returnedLines: number;
  imageBlocksPassedThrough?: number;
  fullOutputPath?: string;
  writeError?: string;
}

type Recordish = Record<string, unknown>;

/**
 * Translate the `proxy.outputGuard` config block into guard options.
 *
 * `false` disables the guard, an object tunes the caps, and anything absent falls
 * back to the defaults (still subject to the env kill switch).
 * @param configured - Value of `proxy.outputGuard` from the resolved configuration
 * @returns Options ready to construct an {@link OutputGuardService}
 */
export function resolveOutputGuardOptions(
  configured?: boolean | { maxBytes?: number; maxLines?: number; structuredMaxBytes?: number },
  host?: ProxyHostService,
): OutputGuardOptions {
  const tuning = typeof configured === 'object' && configured !== null ? configured : undefined;
  return {
    enabled: envKillSwitch(OUTPUT_GUARD_ENV_VAR, requireProxyHost(host).process.env) ?? configured !== false,
    maxBytes: tuning?.maxBytes,
    maxLines: tuning?.maxLines,
    structuredMaxBytes: tuning?.structuredMaxBytes,
    host,
  };
}

interface ContentBlockLike {
  type?: unknown;
  text?: unknown;
  data?: unknown;
  mimeType?: unknown;
}

/**
 * Bounds the size of MCP tool results before they reach the calling agent.
 *
 * A single chatty or hostile downstream server can otherwise return megabytes of
 * text and evict the caller's entire context window. Oversized text is truncated
 * to a head preview and the full payload is spilled to an owner-only temp file so
 * nothing is lost; the notice tells the agent where to read the rest.
 */
export class OutputGuardService {
  private readonly enabled: boolean;
  private readonly maxBytes: number;
  private readonly maxLines: number;
  private readonly structuredMaxBytes: number;
  private readonly host?: ProxyHostService;
  private spillDirPromise?: Promise<string>;

  constructor(options: OutputGuardOptions = {}) {
    this.enabled =
      options.enabled ??
      (options.host ? envKillSwitch(OUTPUT_GUARD_ENV_VAR, options.host.process.env) : undefined) ??
      true;
    this.maxBytes = positiveInt(options.maxBytes) ?? DEFAULT_OUTPUT_MAX_BYTES;
    this.maxLines = positiveInt(options.maxLines) ?? DEFAULT_OUTPUT_MAX_LINES;
    this.structuredMaxBytes = positiveInt(options.structuredMaxBytes) ?? DEFAULT_STRUCTURED_MAX_BYTES;
    this.host = options.host;
  }

  private getSpillDir(): Promise<string> {
    const host = requireProxyHost(this.host);
    this.spillDirPromise ??= host.fs.mkdtemp(host.path.join(host.temporaryDirectory(), 'mcp-proxy-output-'));
    return this.spillDirPromise;
  }

  private async saveArtifact(kind: string, text: string): Promise<{ path?: string; error?: string }> {
    try {
      const host = requireProxyHost(this.host);
      const dir = await this.getSpillDir();
      const suffix = Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
      const filePath = host.path.join(dir, `${kind}-${suffix}.txt`);
      await host.fs.writeFile(filePath, text, { encoding: 'utf8', mode: 0o600 });
      return { path: filePath };
    } catch (error) {
      // A failed creation must not poison every later spill attempt.
      this.spillDirPromise = undefined;
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Apply the size caps to a tool result.
   * @param result - Result returned by a downstream MCP server
   * @returns The original result when within limits, otherwise a bounded copy
   */
  async guard(result: CallToolResult): Promise<CallToolResult> {
    if (!this.enabled) {
      return result;
    }

    const guarded = await this.guardContent(result);
    return await this.guardStructuredContent(guarded);
  }

  private async guardContent(result: CallToolResult): Promise<CallToolResult> {
    const content = Array.isArray(result.content) ? (result.content as ContentBlockLike[]) : [];
    const textBlocks = content.filter((block) => block.type === 'text');
    const nonTextBlocks = content.filter((block) => block.type !== 'text');

    const combinedText = textBlocks.map((block) => (typeof block.text === 'string' ? block.text : '')).join('\n');
    const stats = textStats(combinedText);

    if (stats.bytes <= this.maxBytes && stats.lines <= this.maxLines) {
      return result;
    }

    const { path: fullOutputPath, error: writeError } = await this.saveArtifact('output', combinedText);
    const notice = formatTruncationNotice(stats, fullOutputPath, writeError);
    const budget = reserveBudget(this.maxBytes, this.maxLines, notice);
    const preview = truncateHead(combinedText, budget.maxBytes, budget.maxLines);
    const finalText = `${preview}\n\n${notice}`;
    const finalStats = textStats(finalText);

    const imageBlocks = nonTextBlocks.filter((block) => block.type === 'image').length;
    const report: OutputGuardReport = {
      truncated: true,
      originalBytes: stats.bytes,
      returnedBytes: finalStats.bytes,
      originalLines: stats.lines,
      returnedLines: finalStats.lines,
      ...(imageBlocks > 0 ? { imageBlocksPassedThrough: imageBlocks } : {}),
      ...(fullOutputPath ? { fullOutputPath } : {}),
      ...(writeError ? { writeError } : {}),
    };

    return {
      ...result,
      // Non-text blocks (images, resource links) pass through untouched; only the
      // text is collapsed into a single preview block.
      content: [{ type: 'text', text: finalText }, ...nonTextBlocks] as CallToolResult['content'],
      _meta: { ...result._meta, 'agiflowai/outputGuard': report },
    };
  }

  private async guardStructuredContent(result: CallToolResult): Promise<CallToolResult> {
    if (result.structuredContent === undefined) {
      return result;
    }

    const raw = safeStringify(result.structuredContent);
    const rawBytes = byteLength(raw);
    if (rawBytes <= this.structuredMaxBytes) {
      return result;
    }

    const { path: fullResultPath, error: resultWriteError } = await this.saveArtifact('structured-content', raw);

    return {
      ...result,
      structuredContent: {
        omitted: true,
        reason:
          'structuredContent exceeded the size limit and was replaced with this summary to keep the caller context bounded.',
        rawBytes,
        summary: summarizeValue(result.structuredContent),
        ...(fullResultPath ? { fullResultPath } : {}),
        ...(resultWriteError ? { resultWriteError } : {}),
      },
    };
  }
}

function reserveBudget(maxBytes: number, maxLines: number, notice: string): { maxBytes: number; maxLines: number } {
  const noticeStats = textStats(`\n\n${notice}`);
  return {
    maxBytes: Math.max(0, maxBytes - noticeStats.bytes),
    maxLines: Math.max(0, maxLines - noticeStats.lines),
  };
}

/**
 * Keep the leading portion of the text within both a byte and a line budget.
 * @param text - Full text to trim
 * @param maxBytes - Maximum UTF-8 bytes to keep
 * @param maxLines - Maximum lines to keep
 * @returns The retained head of the text
 */
function truncateHead(text: string, maxBytes: number, maxLines: number): string {
  const lines = text.split('\n');
  const output: string[] = [];
  let bytes = 0;

  for (const line of lines) {
    if (output.length >= maxLines) break;
    const separatorBytes = output.length > 0 ? 1 : 0;
    const lineBytes = byteLength(line);
    if (bytes + separatorBytes + lineBytes > maxBytes) {
      const remaining = maxBytes - bytes - separatorBytes;
      if (remaining > 0) {
        output.push(truncateStringToBytes(line, remaining));
      }
      break;
    }
    output.push(line);
    bytes += separatorBytes + lineBytes;
  }

  return output.join('\n');
}

/**
 * Trim a string to a byte budget without splitting a multi-byte character.
 * @param value - String to trim
 * @param maxBytes - Maximum UTF-8 bytes
 * @returns The trimmed string
 */
function truncateStringToBytes(value: string, maxBytes: number): string {
  const buffer = encoder.encode(value);
  if (buffer.byteLength <= maxBytes) return value;
  let end = Math.max(0, maxBytes);
  // Walk back off any UTF-8 continuation byte so the slice stays valid.
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(buffer.subarray(0, end));
}

function formatTruncationNotice(
  stats: { bytes: number; lines: number },
  fullOutputPath: string | undefined,
  writeError: string | undefined,
): string {
  const base = `[MCP tool output truncated: original ${stats.lines.toLocaleString()} lines / ${formatSize(stats.bytes)}.`;
  if (fullOutputPath) {
    return `${base} Full text saved to: ${fullOutputPath}]`;
  }
  return `${base} Full output could not be saved: ${writeError ?? 'unknown error'}]`;
}

function summarizeValue(value: unknown): Recordish {
  const record = asRecord(value);
  if (!record) {
    return { type: value === null ? 'null' : typeof value, omitted: true };
  }
  const keys = Object.keys(record);
  return {
    type: Array.isArray(value) ? 'array' : 'object',
    keyCount: Array.isArray(value) ? value.length : keys.length,
    keysPreview: keys.slice(0, KEY_PREVIEW_LIMIT).map(truncateKey),
    ...(Array.isArray(value) && value.length > CONTENT_SUMMARY_LIMIT
      ? { itemsOmitted: value.length - CONTENT_SUMMARY_LIMIT }
      : {}),
    omitted: true,
  };
}

function truncateKey(key: string): string {
  return key.length <= KEY_PREVIEW_SAFETY_CHARS ? key : `${key.slice(0, KEY_PREVIEW_SAFETY_CHARS - 1)}…`;
}

function asRecord(value: unknown): Recordish | undefined {
  return typeof value === 'object' && value !== null ? (value as Recordish) : undefined;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

function textStats(text: string): { bytes: number; lines: number } {
  return { bytes: byteLength(text), lines: text.length === 0 ? 0 : text.split('\n').length };
}

const encoder = new TextEncoder();

function byteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const integer = Math.floor(value);
  return integer > 0 ? integer : undefined;
}

function envKillSwitch(name: string, env: Readonly<Record<string, string | undefined>>): boolean | undefined {
  const value = env[name]?.trim().toLowerCase();
  if (!value) return undefined;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  return undefined;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}
