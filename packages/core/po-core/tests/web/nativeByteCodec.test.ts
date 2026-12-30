import { afterEach, describe, expect, it } from 'vitest';

import { bindNativeByteCodec, decodeBase64, encodeBase64 } from '../../src/web/services/nativeByteCodec';

const bind = () =>
  bindNativeByteCodec({
    encode: (bytes, urlSafe) => Buffer.from(bytes).toString(urlSafe ? 'base64url' : 'base64'),
    decode: (text) => new Uint8Array(Buffer.from(text, 'base64')),
  });
afterEach(() => bindNativeByteCodec(undefined));

describe('shell-bound byte codec', () => {
  it('refuses an unbound shell', () => {
    expect(() => encodeBase64(new Uint8Array())).toThrow('has not been bound');
    expect(() => decodeBase64('')).toThrow('has not been bound');
  });
  it('preserves empty bytes, tails, all bytes, view offsets and UTF-8', () => {
    bind();
    const all = Uint8Array.from({ length: 256 }, (_, index) => index);
    for (const bytes of [
      new Uint8Array(),
      all,
      all.subarray(1, 2),
      all.subarray(1, 3),
      all.subarray(17, 252),
      new TextEncoder().encode('café 你好'),
    ]) {
      expect(encodeBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'));
      expect(decodeBase64(encodeBase64(bytes))).toEqual(bytes);
    }
  });
  it('supports explicit Base64URL without loosening standard sealed response validation', () => {
    bind();
    const bytes = new Uint8Array([251, 255]);
    expect(encodeBase64(bytes, true)).toBe('-_8');
    expect(decodeBase64('-_8', true)).toEqual(bytes);
    expect(() => decodeBase64('-_8')).toThrow('Invalid Base64');
  });
  it('matches atob acceptance for padding, ASCII whitespace and malformed input', () => {
    bind();
    for (const text of [
      '',
      'Zg',
      'Zg==',
      'Zm8',
      'Zm8=',
      ' Z\tg\n==\r',
      'AA=A',
      'A',
      'A===',
      'Zm8==',
      '====',
      'Zg=!',
      'Zg\v==',
      '💚',
    ]) {
      try {
        const expected = Uint8Array.from(atob(text), (value) => value.charCodeAt(0));
        expect(decodeBase64(text)).toEqual(expected);
      } catch (error) {
        if (!(error instanceof DOMException)) throw error;
        expect(() => decodeBase64(text)).toThrow('Invalid Base64');
      }
    }
  });
});
