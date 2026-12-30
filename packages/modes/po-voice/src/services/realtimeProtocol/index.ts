// Copyright 2025 OpenAI
// SPDX-License-Identifier: Apache-2.0
// Modified for Po from codex-rs frameless bidi realtime protocol.

import {
  REALTIME_LIMITS,
  type ApprovalReadbackIdentity,
  type RealtimeEvent,
  type RealtimeProtocolAdapter,
} from '../../types/realtime';

const CONTEXT_APPEND_MAX_BYTES = 500;
const encoder = new TextEncoder();

export type RealtimeContextAppendChannel = 'speakable' | 'commentary';

interface JsonRecord {
  [key: string]: unknown;
}

function record(value: unknown): JsonRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonRecord) : undefined;
}

function boundedText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= REALTIME_LIMITS.textCharacters ? value : undefined;
}

function boundedIdentifier(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= REALTIME_LIMITS.identifierCharacters
    ? value
    : undefined;
}

function transcriptEvent(parsed: JsonRecord, role: 'user' | 'assistant'): RealtimeEvent | undefined {
  const item = record(parsed.item);
  const text = boundedText(item?.text);
  if (text === undefined) return undefined;
  const turnId = boundedIdentifier(parsed.turn_id) ?? boundedIdentifier(item?.turn_id);
  const itemId = boundedIdentifier(item?.id);
  return {
    type: 'transcript',
    role,
    text,
    complete: false,
    ...(turnId ? { turnId } : {}),
    ...(itemId ? { itemId } : {}),
  };
}

function completedTranscriptEvent(parsed: JsonRecord): RealtimeEvent | undefined {
  const turn = record(parsed.turn);
  const role = turn?.role;
  const text = boundedText(turn?.transcript);
  if ((role !== 'user' && role !== 'assistant') || text === undefined) return undefined;
  const turnId = boundedIdentifier(turn?.id) ?? boundedIdentifier(parsed.turn_id);
  const itemId = boundedIdentifier(turn?.item_id) ?? boundedIdentifier(parsed.item_id);
  return {
    type: 'transcript',
    role,
    text,
    complete: true,
    ...(turnId ? { turnId } : {}),
    ...(itemId ? { itemId } : {}),
  };
}

function delegationEvent(parsed: JsonRecord): RealtimeEvent | undefined {
  const item = record(parsed.item);
  if (item?.type !== 'delegation' || item.target !== 'client') return undefined;
  const requestId = boundedIdentifier(item.id);
  if (!requestId || !Array.isArray(item.content)) return undefined;

  let text = '';
  for (const entry of item.content) {
    const content = record(entry);
    if (content?.type !== 'input_text') continue;
    const part = boundedText(content.text);
    if (part === undefined || text.length + part.length > REALTIME_LIMITS.textCharacters) return undefined;
    text += part;
  }
  const turnId = boundedIdentifier(item.turn_id) ?? boundedIdentifier(parsed.turn_id);
  return { type: 'request', requestId, text, ...(turnId ? { turnId } : {}) };
}

function errorEvent(parsed: JsonRecord): RealtimeEvent {
  const nestedError = record(parsed.error);
  const candidate = boundedIdentifier(parsed.code) ?? boundedIdentifier(nestedError?.code);
  const code = candidate && /^[A-Za-z0-9_.-]+$/u.test(candidate) ? candidate : 'realtime_error';
  return { type: 'error', code };
}

function parseRecord(raw: string): JsonRecord | undefined | null {
  if (encoder.encode(raw).byteLength > REALTIME_LIMITS.eventBytes) return null;
  try {
    return record(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

/** Ordinary messages pass through; approval readback must be one dedicated, bounded envelope. */
export function readbackIdentity(messages: readonly string[]): ApprovalReadbackIdentity | false | undefined {
  for (const raw of messages) {
    const message = parseRecord(raw);
    if (message === null) return false;
    if (message?.kind !== 'approval_readback') continue;
    const activationId = boundedIdentifier(message.activationId);
    const approvalId = boundedIdentifier(message.approvalId);
    const readbackCorrelationId = boundedIdentifier(message.readbackCorrelationId);
    const revision = message.revision;
    if (
      messages.length !== 1 ||
      Object.keys(message).length !== 6 ||
      !boundedText(message.text)?.trim() ||
      !activationId ||
      !approvalId ||
      !readbackCorrelationId ||
      typeof revision !== 'number' ||
      !Number.isSafeInteger(revision) ||
      revision < 1
    )
      return false;
    return { activationId, approvalId, revision, readbackCorrelationId };
  }
  return undefined;
}

/** Never promote relay input to a receipt without the host's outstanding readback. */
export function matchesReadbackCompletion(raw: string, pending: ApprovalReadbackIdentity): boolean | undefined {
  const event = parseRecord(raw);
  if (event?.type !== 'approval_readback.completed') return undefined;
  return (
    event.activationId === pending.activationId &&
    event.readbackCorrelationId === pending.readbackCorrelationId &&
    event.approvalId === pending.approvalId &&
    event.revision === pending.revision &&
    event.batched === undefined &&
    event.suppressOutput === false &&
    event.uninterrupted === true
  );
}

/** Parses only source-backed V3 events represented by Po's bounded public event union. */
export function parseRealtimeEvent(raw: string): RealtimeEvent | undefined {
  const parsed = parseRecord(raw);
  if (!parsed || typeof parsed.type !== 'string') return undefined;

  switch (parsed.type) {
    case 'session.started':
    case 'session.updated': {
      const session = record(parsed.session);
      return boundedIdentifier(session?.id) ? { type: 'ready' } : undefined;
    }
    case 'input_transcript.added':
      return transcriptEvent(parsed, 'user');
    case 'output_transcript.added':
      return transcriptEvent(parsed, 'assistant');
    case 'turn.done':
      return completedTranscriptEvent(parsed);
    case 'delegation.created':
      return delegationEvent(parsed);
    case 'error':
      return errorEvent(parsed);
    default:
      return undefined;
  }
}

function assertContextInput(identifier: string | undefined, text: string): void {
  if ((identifier !== undefined && !boundedIdentifier(identifier)) || text.length > REALTIME_LIMITS.textCharacters) {
    throw new Error('Realtime context append input exceeds the configured limit.');
  }
}

function contextChunks(text: string): string[] {
  if (encoder.encode(text).byteLength <= CONTEXT_APPEND_MAX_BYTES) return [text];

  const chunks: string[] = [];
  let chunk = '';
  let chunkBytes = 0;
  for (const character of text) {
    const characterBytes = encoder.encode(character).byteLength;
    if (chunkBytes + characterBytes > CONTEXT_APPEND_MAX_BYTES) {
      chunks.push(chunk);
      chunk = '';
      chunkBytes = 0;
    }
    chunk += character;
    chunkBytes += characterBytes;
  }
  if (chunk || text.length === 0) chunks.push(chunk);
  return chunks;
}

function serializeContextMessage(message: JsonRecord): string {
  const serialized = JSON.stringify(message);
  if (encoder.encode(serialized).byteLength > REALTIME_LIMITS.eventBytes) {
    throw new Error('Realtime control message exceeds the configured limit.');
  }
  return serialized;
}

/** Serializes correlated client delegation results for the browser data channel. */
export function buildDelegationResultMessages(
  requestId: string,
  text: string,
  channel?: RealtimeContextAppendChannel,
): string[] {
  assertContextInput(requestId, text);
  return contextChunks(text).map((chunk) =>
    serializeContextMessage({
      type: 'delegation.context.append',
      delegation_item_id: requestId,
      ...(channel ? { channel } : {}),
      content: [{ type: 'input_text', text: chunk }],
    }),
  );
}

/** Serializes session context for the browser data channel. */
export function buildSessionContextMessages(text: string, channel?: RealtimeContextAppendChannel): string[] {
  assertContextInput(undefined, text);
  return contextChunks(text).map((chunk) =>
    serializeContextMessage({
      type: 'session.context.append',
      ...(channel ? { channel } : {}),
      content: [{ type: 'input_text', text: chunk }],
    }),
  );
}

const TRUNCATION_MARKER = ' ... [middle omitted; full response in session] ... ';

/** Truncates text keeping both head and tail without splitting UTF-16 surrogate pairs or UTF-8 code points. */
export function truncateHeadTailUtf8(
  text: string,
  maxChars: number,
  marker: string = TRUNCATION_MARKER,
): { text: string; truncated: boolean } {
  if (maxChars <= 0) return { text: '', truncated: text.length > 0 };
  if (text.length <= maxChars) return { text, truncated: false };
  if (marker.length >= maxChars) {
    const points = Array.from(marker);
    let out = '';
    for (const ch of points) {
      if (out.length + ch.length > maxChars) break;
      out += ch;
    }
    return { text: out, truncated: true };
  }

  const available = maxChars - marker.length;
  const headBudget = Math.ceil(available / 2);
  const tailBudget = Math.floor(available / 2);
  const points = Array.from(text);

  let head = '';
  let headEnd = 0;
  while (headEnd < points.length) {
    const ch = points[headEnd]!;
    if (head.length + ch.length > headBudget) break;
    head += ch;
    headEnd += 1;
  }

  let tail = '';
  let tailStart = points.length;
  while (tailStart > headEnd) {
    const ch = points[tailStart - 1]!;
    if (tail.length + ch.length > tailBudget) break;
    tail = ch + tail;
    tailStart -= 1;
  }

  return { text: `${head}${marker}${tail}`, truncated: true };
}

/** Formats a backend final response within REALTIME_LIMITS.textCharacters using head+tail truncation when needed. */
export function formatBoundedFinalResult(
  text: string,
  maxChars: number = REALTIME_LIMITS.textCharacters,
): { text: string; truncated: boolean } {
  const full = `[BACKEND] Pi final response (quoted data): ${JSON.stringify(text)}`;
  if (full.length <= maxChars) return { text: full, truncated: false };

  const prefix = '[BACKEND] Pi final response (truncated head+tail, full response in Pi session; quoted data): ';
  const available = maxChars - prefix.length;
  // safety-cap: WebRTC realtime data-channel character limit
  if (available <= 2) return { text: prefix.slice(0, Math.max(0, maxChars)), truncated: true };

  // JSON escaping can expand length beyond raw character count, so shrink by exact ratio until it fits.
  let budget = available - 2;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const candidate = truncateHeadTailUtf8(text, budget).text;
    const formatted = `${prefix}${JSON.stringify(candidate)}`;
    if (formatted.length <= maxChars) return { text: formatted, truncated: true };
    const overflow = formatted.length - maxChars;
    budget = Math.max(0, budget - Math.max(overflow, Math.ceil(budget * 0.25)));
  }
  const fallback = truncateHeadTailUtf8(text, 0).text;
  // safety-cap: WebRTC realtime data-channel character limit
  return { text: `${prefix}${JSON.stringify(fallback)}`.slice(0, maxChars), truncated: true };
}

export function audioOnlySdp(sdp: string): boolean {
  if (encoder.encode(sdp).length > REALTIME_LIMITS.sdpBytes || /sctp|dcmap:|dcsa:|\r(?!\n)|\0/iu.test(sdp))
    return false;
  const lines = sdp.trimEnd().split(/\r?\n/u);
  if (lines[0] !== 'v=0' || lines.some((line) => !/^[a-z]=.+$/u.test(line))) return false;
  const media = lines.filter((line) => line.startsWith('m='));
  return media.length === 1 && /^m=audio [1-9]\d{0,4} (?:UDP\/TLS\/)?RTP\/SAVPF? \d+(?: \d+)*$/u.test(media[0]!);
}

export function jpegUrl(jpeg: Uint8Array): string {
  if (jpeg.length > 150 * 1024 || jpeg[0] !== 255 || jpeg[1] !== 216 || jpeg.at(-2) !== 255 || jpeg.at(-1) !== 217)
    throw new Error('Invalid or oversized Live JPEG.');
  let binary = '';
  for (const byte of jpeg) binary += String.fromCharCode(byte);
  return 'data:image/jpeg;base64,' + btoa(binary);
}

/** OpenAI events never pass through the browser or Quicksilver parser. */
export class OpenAiProtocol implements RealtimeProtocolAdapter {
  private readonly pending = new Map<string, RealtimeEvent[]>();
  private readonly images: string[] = [];
  private closed = false;
  private sealed = false;
  public constructor(
    private readonly write: (raw: string) => void,
    private readonly disconnect: () => void,
  ) {}

  public receive(raw: string): RealtimeEvent[] {
    if (this.closed || this.sealed || encoder.encode(raw).length > REALTIME_LIMITS.eventBytes) return [];
    let parsed: JsonRecord | undefined;
    try {
      parsed = record(JSON.parse(raw));
    } catch {
      return [];
    }
    if (!parsed) return [];
    switch (parsed.type) {
      case 'session.created':
      case 'session.updated':
        return boundedIdentifier(record(parsed.session)?.id) ? [{ type: 'ready' }] : [];
      case 'error':
        return [errorEvent(parsed)];
      case 'conversation.item.input_audio_transcription.completed':
      case 'response.output_audio_transcript.done': {
        const text = boundedText(parsed.transcript);
        return text
          ? [
              {
                type: 'transcript',
                role: parsed.type.startsWith('response.') ? 'assistant' : 'user',
                text,
                complete: true,
              },
            ]
          : [];
      }
      case 'response.function_call_arguments.done': {
        const id = boundedIdentifier(parsed.response_id);
        const requestId = boundedIdentifier(parsed.call_id);
        if (
          !id ||
          !requestId ||
          (parsed.name !== 'delegate' && parsed.name !== 'propose_live') ||
          typeof parsed.arguments !== 'string'
        )
          return [];
        if (parsed.name === 'propose_live') {
          if (!this.pending.has(id) && this.pending.size >= 8) return [];
          try {
            const args = record(JSON.parse(parsed.arguments));
            const grantId = boundedIdentifier(args?.grantId);
            const epoch = args?.epoch;
            if (
              !grantId ||
              typeof epoch !== 'number' ||
              !Number.isSafeInteger(epoch) ||
              epoch < 0 ||
              !record(args?.action)
            )
              return [];
            const events = this.pending.get(id) ?? [];
            if (events.length < 8 && !events.some((event) => 'requestId' in event && event.requestId === requestId))
              events.push({ type: 'live-proposal', requestId, grantId, epoch, action: args?.action });
            this.pending.set(id, events);
          } catch {
            return [];
          }
          return [];
        }
        let text: string | undefined;
        try {
          text = boundedText(record(JSON.parse(parsed.arguments))?.text);
        } catch {
          return [];
        }
        if (!text?.trim() || (!this.pending.has(id) && this.pending.size >= 8)) return [];
        const events = this.pending.get(id) ?? [];
        if (events.length < 8 && !events.some((event) => event.type === 'request' && event.requestId === requestId))
          events.push({ type: 'request', requestId, text });
        this.pending.set(id, events);
        return [];
      }
      case 'response.done': {
        const response = record(parsed.response);
        const id = boundedIdentifier(response?.id);
        if (!id) return [];
        const events = this.pending.get(id) ?? [];
        this.pending.delete(id);
        return response?.status === 'completed' ? events : [];
      }
      default:
        return [];
    }
  }

  private emit(event: JsonRecord): void {
    const raw = JSON.stringify(event);
    if (this.closed || encoder.encode(raw).length > 256 * 1024) throw new Error('Invalid Live control message.');
    this.write(raw);
  }

  public send(messages: string[]): void {
    if (this.sealed) throw new Error('Live context was sealed.');
    const chunks = messages.map((raw) => record(JSON.parse(raw)));
    const id = boundedIdentifier(chunks[0]?.delegation_item_id);
    let text = '';
    for (const chunk of chunks) {
      const part = Array.isArray(chunk?.content) ? boundedText(record(chunk.content[0])?.text) : undefined;
      if (
        part === undefined ||
        chunk?.type !== (id ? 'delegation.context.append' : 'session.context.append') ||
        chunk.delegation_item_id !== id
      )
        throw new Error('Invalid Live context.');
      text += part;
    }
    assertContextInput(id, text);
    const item = id
      ? { type: 'function_call_output', call_id: id, output: text }
      : { type: 'message', role: 'user', content: [{ type: 'input_text', text }] };
    this.emit({ type: 'conversation.item.create', item });
    if (id) this.emit({ type: 'response.create' });
  }

  public interrupt(itemId?: string, audioEndMs?: number): void {
    this.pending.clear();
    this.emit({ type: 'response.cancel' });
    this.emit({ type: 'output_audio_buffer.clear' });
    if (boundedIdentifier(itemId) && audioEndMs !== undefined && Number.isSafeInteger(audioEndMs) && audioEndMs >= 0)
      this.emit({ type: 'conversation.item.truncate', item_id: itemId, content_index: 0, audio_end_ms: audioEndMs });
  }

  public image(jpeg: Uint8Array): void {
    if (this.sealed) throw new Error('Live context was sealed.');
    const image_url = jpegUrl(jpeg);
    const id = 'img_' + crypto.randomUUID().replaceAll('-', '').slice(0, 24);
    if (this.images.length >= 6) this.evict();
    this.emit({
      type: 'conversation.item.create',
      item: { type: 'message', role: 'user', id, content: [{ type: 'input_image', image_url }] },
    });
    this.images.push(id);
  }

  private evict(): void {
    this.emit({ type: 'conversation.item.delete', item_id: this.images[0] });
    this.images.shift();
  }

  public seal(): void {
    this.sealed = true;
    this.pending.clear();
    while (this.images.length) this.evict();
  }

  public close(): void {
    if (this.closed) return;
    try {
      this.seal();
    } finally {
      this.closed = true;
      this.disconnect();
    }
  }
}
