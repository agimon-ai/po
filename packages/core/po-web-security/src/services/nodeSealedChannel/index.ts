import { Result } from 'effect';
import { Base64Url } from 'effect/encoding';

import {
  DEFAULT_REPLAY_WINDOW,
  MAX_MESSAGES_PER_KEY,
  NONCE_BYTES,
  NONCE_PREFIX_BYTES,
  SEALED_VERSION,
  type SealedChannelOptions,
  type SealedDirection,
  type SealedEnvelope,
  type SealedFailure,
  createReplayWindow,
  infoFor,
  isSealedEnvelope,
} from '../../types/sealedChannel';
import { resolveWebSecurityCrypto, type WebSecurityCryptoInput, type WebSecurityCryptoService } from '../hostBindings';

const CURVE = 'prime256v1';
const CIPHER = 'aes-256-gcm';
const KEY_BYTES = 32;
const TAG_BYTES = 16;
const HKDF_HASH = 'sha256';
/** Fixed and public: HKDF's salt need not be secret, and a constant keeps both sides in step. */
const HKDF_SALT = new TextEncoder().encode('po/sealed/v1');

export type SealResult = { ok: true; envelope: SealedEnvelope } | { ok: false; failure: SealedFailure };
export type OpenResult = { ok: true; plaintext: Uint8Array } | { ok: false; failure: SealedFailure };

export interface SealedChannel {
  /** Seals one message. Counters advance only on success. */
  seal(plaintext: Uint8Array): SealResult;
  open(envelope: unknown): OpenResult;
}

export interface HostHandshake {
  /** Base64url uncompressed P-256 point, printed in the QR. */
  publicKey: string;
  /** Completes the exchange against the peer's key and yields the channel. */
  accept(peerPublicKey: string, options?: SealedChannelOptions): SealedChannel | undefined;
}

export interface ClientHandshake {
  /** Base64url uncompressed P-256 point sent to the host. */
  publicKey: string;
  /** Completes the exchange against the host's fresh key and yields the channel. */
  accept(hostPublicKey: string, options?: SealedChannelOptions): SealedChannel | undefined;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

function derive(secret: Uint8Array, direction: SealedDirection, webCrypto: WebSecurityCryptoService): Uint8Array {
  return new Uint8Array(
    webCrypto.hkdfSync(HKDF_HASH, secret, HKDF_SALT, new TextEncoder().encode(infoFor(direction)), KEY_BYTES),
  );
}

/**
 * Builds the nonce for one message.
 *
 * A random per-channel prefix plus a monotonic counter, rather than a random
 * nonce per message: 96 bits is small enough that random nonces collide at a
 * rate worth caring about, and a repeated nonce under one AES-GCM key is
 * catastrophic rather than merely weak.
 */
function nonceFor(prefix: Uint8Array, counter: bigint): Uint8Array {
  const nonce = new Uint8Array(NONCE_BYTES);
  nonce.set(prefix);
  new DataView(nonce.buffer).setBigUint64(NONCE_PREFIX_BYTES, counter);
  return nonce;
}

/**
 * One direction's sealing state.
 *
 * Send and receive are separate keys and separate counters, so a message the
 * server sent can never be replayed back at it as though the client had sent it.
 */
function createChannel(
  secret: Uint8Array,
  sendDirection: SealedDirection,
  noncePrefix: Uint8Array,
  webCrypto: WebSecurityCryptoService,
  options?: SealedChannelOptions,
): SealedChannel {
  const sendKey = derive(secret, sendDirection, webCrypto);
  const receiveKey = derive(secret, sendDirection === 'c2s' ? 's2c' : 'c2s', webCrypto);
  let sendCounter = 0n;
  const replay = createReplayWindow(options?.replayWindow ?? DEFAULT_REPLAY_WINDOW);
  return {
    seal(plaintext) {
      if (sendCounter >= BigInt(MAX_MESSAGES_PER_KEY)) return { ok: false, failure: 'exhausted' };
      const nonce = nonceFor(noncePrefix, sendCounter);
      const cipher = webCrypto.createCipheriv(CIPHER, sendKey, nonce);
      const body = concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
      sendCounter += 1n;
      return {
        ok: true,
        envelope: { v: SEALED_VERSION, n: Base64Url.encode(nonce), c: Base64Url.encode(body) },
      };
    },

    open(envelope) {
      // Shape before version: something with no `v` at all is malformed, and
      // calling it a version mismatch would send a reader hunting for a
      // protocol skew that is not there.
      const shape = envelope as { v?: unknown; n?: unknown; c?: unknown } | null | undefined;
      if (typeof shape?.n !== 'string' || typeof shape.c !== 'string') return { ok: false, failure: 'malformed' };
      if (shape.v !== SEALED_VERSION) return { ok: false, failure: 'version' };
      if (!isSealedEnvelope(envelope)) return { ok: false, failure: 'malformed' };
      const nonce = Result.getOrUndefined(Base64Url.decode(envelope.n));
      const body = Result.getOrUndefined(Base64Url.decode(envelope.c));
      if (!nonce || !body || nonce.length !== NONCE_BYTES || body.length < TAG_BYTES)
        return { ok: false, failure: 'malformed' };
      const counter = new DataView(nonce.buffer, nonce.byteOffset, nonce.byteLength).getBigUint64(NONCE_PREFIX_BYTES);
      if (!replay.canAccept(counter)) return { ok: false, failure: 'replay' };
      const decipher = webCrypto.createDecipheriv(CIPHER, receiveKey, nonce);
      decipher.setAuthTag(body.subarray(body.length - TAG_BYTES));
      let plaintext: Uint8Array;
      try {
        plaintext = concat([decipher.update(body.subarray(0, body.length - TAG_BYTES)), decipher.final()]);
      } catch {
        // A failed tag means the message was altered, which is the whole point
        // of having one. Never fall back to the ciphertext.
        return { ok: false, failure: 'auth' };
      }
      // Advanced only after the tag verified, so a forged high counter cannot
      // lock out the messages that follow it.
      if (!replay.commit(counter)) return { ok: false, failure: 'replay' };
      return { ok: true, plaintext };
    },
  };
}

function ecdhPoint(value: string, webCrypto: WebSecurityCryptoService): Uint8Array | undefined {
  if (value.length > 128 || !/^[A-Za-z0-9_-]+$/.test(value)) return undefined;
  const encoded = Result.getOrUndefined(Base64Url.decode(value));
  if (!encoded) return undefined;
  if (
    (encoded.length !== 65 && encoded.length !== 33) ||
    (encoded.length === 65 ? encoded[0] !== 4 : encoded[0] !== 2 && encoded[0] !== 3) ||
    Base64Url.encode(encoded) !== value
  )
    return undefined;
  try {
    const point = webCrypto.convertEcdhKey(encoded, CURVE);
    return point instanceof Uint8Array ? point : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The host half of the handshake.
 *
 * The ephemeral key pair is generated per tunnel and its public half goes in the
 * QR, which is the out-of-band channel that makes this authenticated. A relay
 * that swaps the client's key gets a channel with itself and nothing from the
 * host, because the host only ever derives against the key the client presents
 * and the client only ever derives against the key it read off the screen.
 */
export function createHostHandshake(webSecurityCrypto: WebSecurityCryptoInput): HostHandshake {
  const webCrypto = resolveWebSecurityCrypto(webSecurityCrypto);
  const exchange = webCrypto.createECDH(CURVE);
  exchange.generateKeys();
  const acceptedPeers = new Set<string>();
  return {
    publicKey: Base64Url.encode(exchange.getPublicKey()),
    accept(peerPublicKey, options) {
      const peer = ecdhPoint(peerPublicKey, webCrypto);
      if (peer === undefined || acceptedPeers.has(Base64Url.encode(peer))) return undefined;
      let secret: Uint8Array;
      try {
        secret = exchange.computeSecret(peer);
      } catch {
        return undefined;
      }
      acceptedPeers.add(Base64Url.encode(peer));
      // The prefix is the host's to choose and travels in every nonce, so the
      // client reads it off the wire rather than needing it up front.
      return createChannel(
        secret,
        's2c',
        crypto.getRandomValues(new Uint8Array(NONCE_PREFIX_BYTES)),
        webCrypto,
        options,
      );
    },
  };
}

/** Creates the client half for a single fresh peer handshake. */
export function createClientHandshake(webSecurityCrypto: WebSecurityCryptoInput): ClientHandshake {
  const webCrypto = resolveWebSecurityCrypto(webSecurityCrypto);
  const exchange = webCrypto.createECDH(CURVE);
  exchange.generateKeys();
  let accepted = false;
  return {
    publicKey: Base64Url.encode(exchange.getPublicKey()),
    accept(hostPublicKey, options) {
      if (accepted) return undefined;
      const host = ecdhPoint(hostPublicKey, webCrypto);
      if (host === undefined) return undefined;
      let secret: Uint8Array;
      try {
        secret = exchange.computeSecret(host);
      } catch {
        return undefined;
      }
      accepted = true;
      return createChannel(
        secret,
        'c2s',
        crypto.getRandomValues(new Uint8Array(NONCE_PREFIX_BYTES)),
        webCrypto,
        options,
      );
    },
  };
}
