/**
 * Per-launch tokens for the Chrome extension link.
 *
 * Each extension-mode launch gets 32 random bytes bound to its browserId. They live
 * in memory only, so a server restart invalidates every link. Comparison runs over
 * sha256 digests with `timingSafeEqual`, so neither length nor content leaks timing.
 */

import { Base64Url } from 'effect/encoding';

/** URL fragment key carrying the token on the bootstrap URL. */
export const LINK_TOKEN_FRAGMENT_KEY = 't';
/** Query parameter carrying the token on the WebSocket upgrade. */
export const LINK_TOKEN_QUERY_PARAM = 't';
/** Header carrying the token on extension HTTP requests. */
export const LINK_TOKEN_HEADER = 'x-browse-token';

const TOKEN_BYTES = 32;
const REDACTED = '[redacted]';
const TOKEN_IN_TEXT = /([#?&]t=|x-browse-token["']?\s*[:=]\s*["']?)[A-Za-z0-9_-]+/gi;
const textEncoder = new TextEncoder();

export const DEFAULT_MAX_EXTENSION_LINK_TOKENS = 128;
export const DEFAULT_MAX_EXTENSION_LINK_TOKEN_BYTES = 256 * 1024;

export interface ExtensionLinkTokenCrypto {
  readonly sha256Sync: (data: Uint8Array) => Uint8Array;
  readonly timingSafeEqual: (left: Uint8Array, right: Uint8Array) => boolean;
}

export interface ExtensionLinkTokensOptions {
  /** Maximum active tokens retained before rejecting new admissions. Defaults to 128. */
  maxTokens?: number;
  /** Maximum estimated bytes retained across active tokens before rejecting new admissions. Defaults to 256 KiB. */
  maxBytes?: number;
  /** Host-native synchronous SHA-256 and timing-safe comparison. */
  crypto?: ExtensionLinkTokenCrypto;
}

let boundLinkTokenCrypto: ExtensionLinkTokenCrypto | undefined;

/** Bind default host-native crypto for ExtensionLinkTokens from composition. */
export function bindExtensionLinkTokenCrypto(crypto: ExtensionLinkTokenCrypto | undefined): void {
  boundLinkTokenCrypto = crypto;
}

/** Replace every link token in a string, for anything that may be logged or returned. */
export function redactLinkTokens(text: string): string {
  return text.replace(TOKEN_IN_TEXT, `$1${REDACTED}`);
}

function estimateTokenEntryBytes(browserId: string, token: string, digestBytes: Uint8Array): number {
  return textEncoder.encode(browserId).byteLength + textEncoder.encode(token).byteLength + digestBytes.byteLength;
}

export class ExtensionLinkTokens {
  private readonly tokens = new Map<string, { token: string; digest: Uint8Array; bytes: number }>();
  private totalBytes = 0;
  private readonly maxTokens: number;
  private readonly maxBytes: number;
  private readonly crypto: ExtensionLinkTokenCrypto;

  constructor(options: ExtensionLinkTokensOptions = {}) {
    this.maxTokens = options.maxTokens ?? DEFAULT_MAX_EXTENSION_LINK_TOKENS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_EXTENSION_LINK_TOKEN_BYTES;
    const crypto = options.crypto ?? boundLinkTokenCrypto;
    if (!crypto) {
      throw new Error('ExtensionLinkTokens requires host-native crypto to be provided or bound from composition.');
    }
    this.crypto = crypto;
  }

  private digest(value: string): Uint8Array {
    return this.crypto.sha256Sync(textEncoder.encode(value));
  }

  /** Issue a fresh token for a browser, replacing any earlier one. */
  issue(browserId: string): string {
    const token = Base64Url.encode(globalThis.crypto.getRandomValues(new Uint8Array(TOKEN_BYTES)));
    const tokenDigest = this.digest(token);
    const bytes = estimateTokenEntryBytes(browserId, token, tokenDigest);
    const existing = this.tokens.get(browserId);
    const nextCount = existing ? this.tokens.size : this.tokens.size + 1;
    const nextBytes = this.totalBytes - (existing?.bytes ?? 0) + bytes;

    if (nextCount > this.maxTokens) {
      throw new Error(
        `Extension link token limit reached (${this.maxTokens}); refusing to issue token for "${browserId}"`,
      );
    }
    if (nextBytes > this.maxBytes) {
      throw new Error(
        `Extension link token byte budget exceeded (${this.maxBytes}); refusing to issue token for "${browserId}"`,
      );
    }

    if (existing) {
      this.totalBytes -= existing.bytes;
    }
    this.tokens.set(browserId, { token, digest: tokenDigest, bytes });
    this.totalBytes += bytes;
    return token;
  }

  /** The browser's current token, for a launch that reuses a running browser. */
  current(browserId: string): string | undefined {
    return this.tokens.get(browserId)?.token;
  }

  revoke(browserId: string): void {
    const existing = this.tokens.get(browserId);
    if (!existing) return;
    this.tokens.delete(browserId);
    this.totalBytes -= existing.bytes;
  }

  revokeAll(): void {
    this.tokens.clear();
    this.totalBytes = 0;
  }

  /** Drop tokens whose owner browser is no longer live. Returns how many were removed. */
  prune(isLive: (browserId: string) => boolean): number {
    let removed = 0;
    for (const [browserId, entry] of this.tokens) {
      if (!isLive(browserId)) {
        this.tokens.delete(browserId);
        this.totalBytes -= entry.bytes;
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * The browserId a token belongs to, or undefined. With a browserId, only that
   * browser's token matches. Every candidate is compared, so a miss costs the same
   * as a hit.
   */
  match(token: string | null | undefined, browserId?: string): string | undefined {
    if (!token) return undefined;
    const candidate = this.digest(token);
    if (browserId !== undefined) {
      const expected = this.tokens.get(browserId);
      return expected && this.crypto.timingSafeEqual(expected.digest, candidate) === true ? browserId : undefined;
    }
    let found: string | undefined;
    for (const [id, expected] of this.tokens) {
      if (this.crypto.timingSafeEqual(expected.digest, candidate) === true) found = id;
    }
    return found;
  }

  verify(browserId: string | undefined, token: string | null | undefined): boolean {
    return this.match(token, browserId) !== undefined;
  }
}
