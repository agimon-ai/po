import type { SessionPeer } from '@agimon-ai/po-network';

const PATH = '/peer-media';
const ROUTE = '/api/plugins/voice' + PATH;
const HEADER = 'x-po-voice-media-';
const SESSION_MS = 60_000;
const PEER_REQUEST_MS = 7_000;
const PEER_LONG_POLL_REQUEST_MS = 10_000;
// Match po-network peerTransport/config (not part of its public API).
const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const encoder = new TextEncoder();
const HEX_32 = /^[a-f0-9]{64}$/;

export interface MediaSessionWire {
  id: string;
  key: string;
  expiresAt: number;
}

export interface MediaSession {
  mediaSessionId: string;
  key: string;
  expiresAt: number;
  highestSeq: number;
  seenMask: bigint;
  nextSeq: number;
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function decode(hexString: string) {
  return Uint8Array.from({ length: 32 }, (_, i) => Number.parseInt(hexString.slice(i * 2, i * 2 + 2), 16));
}

function session(mediaSessionId: string, key: string): MediaSession {
  return { mediaSessionId, key, expiresAt: Date.now() + SESSION_MS, highestSeq: 0, seenMask: 0n, nextSeq: 1 };
}

export function createMediaSession(): MediaSession {
  return session(crypto.randomUUID(), hex(crypto.getRandomValues(new Uint8Array(32))));
}

export function mediaSessionWire({ mediaSessionId, key, expiresAt }: MediaSession): MediaSessionWire {
  return { id: mediaSessionId, key, expiresAt };
}

export function parseMediaSession(input: unknown): MediaSession | undefined {
  if (!input || typeof input !== 'object') return;
  const { id, key, expiresAt } = input as Partial<MediaSessionWire>;
  if (
    typeof id !== 'string' ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) ||
    typeof key !== 'string' ||
    !HEX_32.test(key) ||
    typeof expiresAt !== 'number' ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= 0
  )
    return;
  // The issuer enforces its own deadline. Do not assume synchronized clocks.
  return session(id, key);
}

async function signingInput(session: MediaSession, seq: number, ts: number, body: string) {
  const key = await crypto.subtle.importKey('raw', decode(session.key), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(body));
  const data = encoder.encode(['POST', PATH, session.mediaSessionId, seq, ts, hex(new Uint8Array(digest))].join('\n'));
  return { key, data };
}

export async function mediaSessionFetch(
  peer: SessionPeer,
  session: MediaSession,
  payload: string,
  longPoll = false,
  fetchImpl?: typeof globalThis.fetch,
): Promise<Response> {
  const ts = Date.now();
  if (ts >= session.expiresAt || !Number.isSafeInteger(session.nextSeq)) return new Response(null, { status: 403 });
  const seq = session.nextSeq++;
  const { key, data } = await signingInput(session, seq, ts, payload);
  const signature = await crypto.subtle.sign('HMAC', key, data);
  const response = await (fetchImpl ?? globalThis.fetch)(new URL(ROUTE, peer.url), {
    method: 'POST',
    body: payload,
    redirect: 'error',
    signal: AbortSignal.timeout(longPoll ? PEER_LONG_POLL_REQUEST_MS : PEER_REQUEST_MS),
    headers: {
      'content-type': 'application/json',
      [HEADER + 'session']: session.mediaSessionId,
      [HEADER + 'seq']: String(seq),
      [HEADER + 'ts']: String(ts),
      [HEADER + 'sig']: hex(new Uint8Array(signature)),
    },
  });
  if (response.status !== 404) return response;
  await response.body?.cancel();
  return Response.json({ error: 'paired_media_transport_unsupported' }, { status: 403 });
}

// Commit synchronously after authentication so concurrent duplicates cannot both pass.
function admit(session: MediaSession, seq: number) {
  const delta = seq - session.highestSeq;
  if (delta <= -64) return false;
  if (delta > 0) {
    session.seenMask = delta >= 64 ? 0n : BigInt.asUintN(64, session.seenMask << BigInt(delta));
    session.highestSeq = seq;
  }
  const bit = 1n << BigInt(Math.max(0, -delta));
  if (session.seenMask & bit) return false;
  session.seenMask |= bit;
  return true;
}

export async function verifyMediaSession(request: Request, body: string, session: MediaSession): Promise<boolean> {
  const { pathname, search } = new URL(request.url);
  const headers = request.headers;
  const seq = Number(headers.get(HEADER + 'seq'));
  const ts = Number(headers.get(HEADER + 'ts'));
  const signature = headers.get(HEADER + 'sig');
  if (
    request.method !== 'POST' ||
    (pathname !== PATH && pathname !== ROUTE) ||
    search ||
    headers.get(HEADER + 'session') !== session.mediaSessionId ||
    !Number.isSafeInteger(seq) ||
    seq < 1 ||
    String(seq) !== headers.get(HEADER + 'seq') ||
    !Number.isSafeInteger(ts) ||
    String(ts) !== headers.get(HEADER + 'ts') ||
    Math.abs(Date.now() - ts) > MAX_CLOCK_SKEW_MS ||
    !signature ||
    !HEX_32.test(signature)
  )
    return false;
  const { key, data } = await signingInput(session, seq, ts, body);
  return (
    (await crypto.subtle.verify('HMAC', key, decode(signature), data)) &&
    Date.now() < session.expiresAt &&
    admit(session, seq)
  );
}
