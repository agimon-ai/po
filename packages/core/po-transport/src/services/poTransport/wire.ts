import { Cause, Exit, Result, Schema } from 'effect';

import { WireDecodeError } from '../../dataTypes/transportErrors';

/**
 * Po wire protocol v2: one JSON array per link message, tagged by its first element.
 *
 * Client to server: `['h', version, capabilities?]` hello, `['H', hold, contract, fingerprint, params, resume?]` hold,
 * `['R', hold]` release, `['c', call, hold, method, args]` call, `['x', call]` abort, `['a', hold]` ack, `['p']` ping, `['P']` pong.
 *
 * Server to client: `['h', version, capabilities?]` hello, `['b', hold, state]` bound, `['s', hold, ops]` state delta,
 * `['v', hold, state]` state snapshot, `['f', hold, code, message, reason?]` hold failed or ended,
 * `['r', call, result]` result, `['e', call, code, message, reason?]` call error, `['p']`, `['P']`.
 */
export const WIRE_VERSION = 2;
/** The protocol version a Chord 1.8 peer greets with. */
export const CHORD_WIRE_VERSION = 4;
/** Unacknowledged state frames per hold before later changes fold into one. */
export const WINDOW = 2;
/** A delta with more operations than this is sent as a snapshot instead. */
export const SNAPSHOT_OPS = 10_000;
/** Calls one connection may have running before the link is closed. */
export const INBOUND_LIMIT = 1024;
/** The largest state frame sent. Po hosts refuse a bigger socket message by closing the whole link. */
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const PING_INTERVAL_MS = 15_000;
export const PING_TIMEOUT_MS = 30_000;
/** Default TTL for retained disconnected resume baselines. */
export const RESUME_TTL_MS = 60_000;
/** Maximum disconnected connections retained for delta resume per host. */
export const RESUME_MAX_DISCONNECTED = 64;
/** Maximum recent state snapshots retained per hold. */
export const RESUME_MAX_SNAPSHOTS_PER_HOLD = 3;
/** Default byte budget across all retained disconnected resume baselines. */
export const RESUME_MAX_BYTES = 16 * 1024 * 1024;

export interface ResumeHint {
  readonly token: string;
  readonly hold: number;
  readonly rev: number;
  readonly conn?: string;
}

export type Frame = readonly [string, ...unknown[]];

export function parseServerResumeToken(capabilities: unknown): string | undefined {
  if (typeof capabilities !== 'object' || capabilities === null) return undefined;
  const token = (capabilities as { resume?: unknown }).resume;
  return typeof token === 'string' && token.length > 0 ? token : undefined;
}

export function parseServerResumeConnection(capabilities: unknown): string | undefined {
  if (typeof capabilities !== 'object' || capabilities === null) return undefined;
  const conn = (capabilities as { conn?: unknown }).conn;
  return typeof conn === 'string' && conn.length > 0 ? conn : undefined;
}

export function clientRequestsResume(capabilities: unknown): boolean {
  if (typeof capabilities !== 'object' || capabilities === null) return false;
  return (capabilities as { resume?: unknown }).resume === 1;
}

export function parseResumeHint(raw: unknown): ResumeHint | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const candidate = raw as { token?: unknown; hold?: unknown; rev?: unknown; conn?: unknown };
  if (
    typeof candidate.token !== 'string' ||
    candidate.token.length === 0 ||
    typeof candidate.hold !== 'number' ||
    !Number.isInteger(candidate.hold) ||
    candidate.hold < 0 ||
    typeof candidate.rev !== 'number' ||
    !Number.isInteger(candidate.rev) ||
    candidate.rev <= 0 ||
    (candidate.conn !== undefined && (typeof candidate.conn !== 'string' || candidate.conn.length === 0))
  )
    return undefined;
  return candidate.conn !== undefined
    ? { token: candidate.token, hold: candidate.hold, rev: candidate.rev, conn: candidate.conn }
    : { token: candidate.token, hold: candidate.hold, rev: candidate.rev };
}
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const UnknownJsonString = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeResult(UnknownJsonString);
export const encodeJsonString = (value: unknown): string => Result.getOrThrow(encodeJson(value));
const decodeJsonString = Schema.decodeUnknownExit(UnknownJsonString);

export function encodeFrame(frame: Frame): Uint8Array {
  return encoder.encode(encodeJsonString(frame));
}

export function decodeFrame(message: Uint8Array): Frame | WireDecodeError {
  const exit = decodeJsonString(decoder.decode(message));
  if (Exit.isFailure(exit)) {
    return WireDecodeError.make({ message: `Malformed Po wire message: ${Cause.pretty(exit.cause)}` });
  }
  const parsed = exit.value;
  if (!Array.isArray(parsed) || typeof parsed[0] !== 'string')
    return WireDecodeError.make({ message: 'A Po wire message must be a tagged JSON array.' });
  return parsed as unknown as Frame;
}
