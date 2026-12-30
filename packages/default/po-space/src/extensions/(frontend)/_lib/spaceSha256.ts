import { SpaceApiError } from '../../../dataTypes/spaceApiErrors';

const FRONTEND_LOG_RANK = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60, none: 100 } as const;

function emitFrontendWarning(message: string, ...details: unknown[]): void {
  const raw = (globalThis as { __PO_LOG_LEVEL__?: unknown }).__PO_LOG_LEVEL__;
  const token = typeof raw === 'string' ? raw.trim().toLowerCase() : undefined;
  const min =
    token === 'trace' || token === 'all'
      ? 'trace'
      : token === 'debug'
        ? 'debug'
        : token === 'info'
          ? 'info'
          : token === 'warn' || token === 'warning'
            ? 'warn'
            : token === 'error'
              ? 'error'
              : token === 'fatal'
                ? 'fatal'
                : token === 'none' || token === 'silent' || token === 'off'
                  ? 'none'
                  : 'info';
  if (FRONTEND_LOG_RANK.warn < FRONTEND_LOG_RANK[min]) return;
  const sink = (globalThis as { console?: { warn?: (...args: unknown[]) => void; log?: (...args: unknown[]) => void } })
    .console;
  const fn = sink?.warn ?? sink?.log;
  if (typeof fn === 'function') fn.call(sink, message, ...details);
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_RE.test(value);
}

/** Pure-JS FIPS 180-4 SHA-256 fallback for runtimes without WebCrypto `crypto.subtle`. */
export function sha256HexSync(bytes: Uint8Array): string {
  const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000);
  const bitLenLo = (bytes.length * 8) >>> 0;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, bitLenHi, false);
  view.setUint32(paddedLength - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^ ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^ (w[i - 15]! >>> 3);
      const s1 =
        ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^ ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, '0')).join('');
}

/** Exact-byte SHA-256 hex digest using WebCrypto when available, falling back to pure JS. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = new Uint8Array(await subtle.digest('SHA-256', copy));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  return sha256HexSync(bytes);
}

export interface SpaceTextDocument {
  readonly text: string;
  readonly baseSha256: string;
  readonly byteLength: number;
}

/**
 * Reads a text response up to `maxBytes` BEFORE buffering the full payload, verifies strict UTF-8
 * (rejecting binary/null bytes while preserving BOM and CRLF verbatim), and hashes the exact bytes read.
 */
export async function readBoundedSpaceTextResponse(
  response: Response,
  maxBytes: number,
  messages: { tooLarge: string; invalidUtf8: string },
): Promise<SpaceTextDocument> {
  const headerLen = response.headers.get('content-length');
  if (headerLen !== null) {
    const parsed = Number.parseInt(headerLen, 10);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      await response.body
        ?.cancel()
        .catch((err: unknown) => emitFrontendWarning('Space response body cancel failed:', err));
      throw new SpaceApiError({ message: messages.tooLarge, status: 413, code: 'too_large' });
    }
  }

  let bytes: Uint8Array;
  const reader = response.body?.getReader?.();
  if (reader) {
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch((err: unknown) => emitFrontendWarning('Space stream reader cancel failed:', err));
          throw new SpaceApiError({ message: messages.tooLarge, status: 413, code: 'too_large' });
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } else {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) {
      throw new SpaceApiError({ message: messages.tooLarge, status: 413, code: 'too_large' });
    }
    bytes = new Uint8Array(buffer);
  }

  if (bytes.includes(0)) {
    throw new SpaceApiError({ message: messages.invalidUtf8, status: 415, code: 'invalid_utf8' });
  }

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (cause) {
    const error = new SpaceApiError({ message: messages.invalidUtf8, status: 415, code: 'invalid_utf8' });
    Object.defineProperty(error, 'cause', { value: cause, configurable: true, writable: true });
    throw error;
  }

  const baseSha256 = await sha256Hex(bytes);
  return { text, baseSha256, byteLength: bytes.byteLength };
}
