import type { PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import { formatFileHeader, formatTaggedLine, splitLines } from '@agimon-ai/po-hashline';
import { computeFileTag, type FileTagCrypto } from '@agimon-ai/po-hashline/files';
import { DEFAULT_MAX_BYTES, formatSize, truncateHead, truncateLine } from '@agimon-ai/po-hashline/truncate';

export const WRITE_HASHLINE_GUIDELINE =
  'write returns the new @file hash and line anchors; reuse them directly for follow-up edits.';

const DEFAULT_CODEMODE_MAX_BYTES = 2 * 1024 * 1024;

export interface WriteOutputOptions {
  readonly forModel?: boolean;
  readonly maxBytes?: number;
}

/** Append the written file's hashline tag and anchors, the way read shows them, so edit can follow without a read. */
export function appendWriteHashline(
  result: PoHeadlessToolResult,
  displayFilePath: string,
  content: string,
  hostCrypto: FileTagCrypto,
  options?: WriteOutputOptions,
): PoHeadlessToolResult {
  if (result.isError) return result;
  const isForModel = options?.forModel ?? true;
  const maxBytes = isForModel ? DEFAULT_MAX_BYTES : (options?.maxBytes ?? DEFAULT_CODEMODE_MAX_BYTES);
  const encoder = new TextEncoder();
  const header = formatFileHeader(displayFilePath, computeFileTag(encoder.encode(content), hostCrypto));
  const headerBytes = encoder.encode(header).length + 1;
  const tagged = splitLines(content).map((line, index) => {
    const full = formatTaggedLine(line, index + 1);
    if (encoder.encode(full).length <= maxBytes - headerBytes) return full;
    return formatTaggedLine(truncateLine(line).text, index + 1, '', line);
  });
  const truncation = isForModel
    ? truncateHead([header, ...tagged].join('\n'))
    : truncateHead([header, ...tagged].join('\n'), { maxBytes, maxLines: Number.MAX_SAFE_INTEGER });
  let text = truncation.content;
  if (truncation.truncated) {
    const shownLines = Math.max(0, truncation.outputLines - 1);
    const reason = truncation.truncatedBy === 'bytes' ? `, ${formatSize(maxBytes)} limit` : '';
    text += `\n\n[Showing ${shownLines} anchored lines${reason}. Use read with offset=${shownLines + 1} to continue.]`;
  }
  const existingDetails =
    result.details !== null && typeof result.details === 'object'
      ? (result.details as Record<string, unknown>)
      : undefined;
  const details = truncation.truncated ? { ...existingDetails, truncation } : result.details;
  const last = result.content.at(-1);
  if (last?.type !== 'text') return { ...result, content: [...result.content, { type: 'text', text }], details };
  return {
    ...result,
    content: [...result.content.slice(0, -1), { ...last, text: `${last.text}\n${text}` }],
    details,
  };
}
