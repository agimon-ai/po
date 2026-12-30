import { webcrypto } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { hasStrictDecoder, installNativeCrypto } from '../src/adapters/crypto';

vi.mock('react-native-quick-crypto', () => ({ install: vi.fn() }));
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('protocol encoding bootstrap', () => {
  it('keeps a compliant decoder', () => {
    const decoder = globalThis.TextDecoder;
    vi.stubGlobal('crypto', webcrypto);
    installNativeCrypto();
    expect(globalThis.TextDecoder).toBe(decoder);
    expect(hasStrictDecoder()).toBe(true);
  });

  it('replaces a decoder that silently ignores fatal', () => {
    class LenientDecoder extends TextDecoder {
      constructor() {
        super();
      }
    }
    vi.stubGlobal('crypto', webcrypto);
    vi.stubGlobal('TextDecoder', LenientDecoder);
    expect(hasStrictDecoder()).toBe(false);
    installNativeCrypto();
    expect(hasStrictDecoder()).toBe(true);
    for (const bytes of [[0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xe2, 0x82], [0xff]]) {
      expect(() => new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes))).toThrow();
    }
    expect(new TextDecoder().decode(new Uint8Array([0xe2, 0x82, 0xac]))).toBe('€');
  });
});
