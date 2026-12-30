import { Base64Url } from 'effect/encoding';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { sealTailcatRoute, tailcatExchangeKey } from '../../src/builders/server/tailcatRoute';

const VALID_ADDRESS = `tc${'B'.repeat(40)}`;

afterEach(() => {
  vi.restoreAllMocks();
});

function stubHostCrypto(overrides: Partial<typeof cliHost.hostCrypto>, base = cliHost.hostCrypto) {
  vi.spyOn(cliHost, 'hostCrypto', 'get').mockReturnValue({ ...base, ...overrides });
}

describe('tailcatRoute', () => {
  it('seals and opens a valid address with a fresh ephemeral key per seal', () => {
    const exchange = tailcatExchangeKey();
    const first = sealTailcatRoute(exchange.publicKey, VALID_ADDRESS);
    const second = sealTailcatRoute(exchange.publicKey, VALID_ADDRESS);

    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first?.key).not.toBe(second?.key);
    expect(first?.iv).not.toBe(second?.iv);
    expect(exchange.open(first)).toBe(VALID_ADDRESS);
    expect(exchange.open(second)).toBe(VALID_ADDRESS);
  });

  it('returns undefined when sealing to a malformed or off-curve exchange key', () => {
    expect(sealTailcatRoute('short', VALID_ADDRESS)).toBeUndefined();
    expect(sealTailcatRoute(`${'A'.repeat(86)}!`, VALID_ADDRESS)).toBeUndefined();
    // Valid 87-char base64url string, but not a point on prime256v1.
    expect(sealTailcatRoute('A'.repeat(87), VALID_ADDRESS)).toBeUndefined();
  });

  it('returns undefined for malformed, truncated, or unsealed values', () => {
    const exchange = tailcatExchangeKey();
    const valid = sealTailcatRoute(exchange.publicKey, VALID_ADDRESS)!;

    expect(exchange.open(null)).toBeUndefined();
    expect(exchange.open({ key: 123, iv: valid.iv, data: valid.data })).toBeUndefined();
    expect(exchange.open({ key: 'bad-key', iv: valid.iv, data: valid.data })).toBeUndefined();
    expect(exchange.open({ key: valid.key, iv: 123, data: valid.data })).toBeUndefined();
    expect(exchange.open({ key: valid.key, iv: valid.iv, data: 123 })).toBeUndefined();
    // Less than 16 bytes cannot contain an AEAD authentication tag.
    expect(exchange.open({ key: valid.key, iv: valid.iv, data: Base64Url.encode(new Uint8Array(15)) })).toBeUndefined();
    // Invalid base64url triggers decode error caught by open().
    expect(exchange.open({ key: valid.key, iv: valid.iv, data: '***invalid-base64url***' })).toBeUndefined();
  });

  it('rejects answers sealed to another exchange key, tampered ciphertext, or off-curve peer key', () => {
    const first = tailcatExchangeKey();
    const second = tailcatExchangeKey();
    const sealed = sealTailcatRoute(first.publicKey, VALID_ADDRESS)!;

    expect(second.open(sealed)).toBeUndefined();
    expect(first.open({ ...sealed, data: `${sealed.data.slice(0, -2)}AA` })).toBeUndefined();
    expect(first.open({ ...sealed, key: 'A'.repeat(87) })).toBeUndefined();
  });

  it('rejects decrypted plaintext that does not match the tailcat address pattern or UTF-8', () => {
    const exchange = tailcatExchangeKey();
    expect(exchange.open(sealTailcatRoute(exchange.publicKey, 'https://example.com'))).toBeUndefined();
    expect(exchange.open(sealTailcatRoute(exchange.publicKey, 'tcShort'))).toBeUndefined();

    // Inject invalid UTF-8 bytes during encrypt to verify strict decoder rejection on open.
    const realCipher = cliHost.hostCrypto.cipheriv!;
    stubHostCrypto({
      cipheriv: (mode, key, iv, data, aad) =>
        realCipher(mode, key, iv, mode === 'encrypt' ? new Uint8Array([0xff, 0xfe]) : data, aad),
    });
    const invalidUtf8 = sealTailcatRoute(exchange.publicKey, VALID_ADDRESS)!;
    expect(exchange.open(invalidUtf8)).toBeUndefined();
  });

  it('fails closed when required host crypto primitives are unavailable', () => {
    const real = cliHost.hostCrypto;
    const encodedKey = Base64Url.encode(real.ecdh!('prime256v1').publicKey);

    stubHostCrypto({ ecdh: undefined }, real);
    expect(() => tailcatExchangeKey()).toThrow('Tailcat route cryptography is unavailable.');
    expect(() => sealTailcatRoute(encodedKey, VALID_ADDRESS)).toThrow('Tailcat route cryptography is unavailable.');

    stubHostCrypto({ cipheriv: undefined }, real);
    expect(() => tailcatExchangeKey()).toThrow('Tailcat route cryptography is unavailable.');
    expect(() => sealTailcatRoute(encodedKey, VALID_ADDRESS)).toThrow('Tailcat route cryptography is unavailable.');

    // hkdfSync missing throws inside routeKey().
    stubHostCrypto({ hkdfSync: undefined }, real);
    expect(() => sealTailcatRoute(encodedKey, VALID_ADDRESS)).toThrow('HKDF is unavailable.');

    // cipheriv disappearing after tailcatExchangeKey() is caught inside open().
    vi.restoreAllMocks();
    const exchange = tailcatExchangeKey();
    const sealed = sealTailcatRoute(exchange.publicKey, VALID_ADDRESS)!;
    stubHostCrypto({ cipheriv: undefined });
    expect(exchange.open(sealed)).toBeUndefined();
  });
});
