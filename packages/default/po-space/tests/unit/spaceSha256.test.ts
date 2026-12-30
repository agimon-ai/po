import { describe, expect, it, vi } from 'vitest';

import {
  isValidSha256Hex,
  readBoundedSpaceTextResponse,
  sha256Hex,
  sha256HexSync,
} from '../../src/extensions/(frontend)/_lib/spaceSha256';

describe('spaceSha256 and bounded text reader', () => {
  it.each(['trace', 'all', 'debug', 'info', 'warn', ' Warning ', 'error', 'fatal', 'none', 'silent', 'off', undefined])(
    'keeps the size rejection when cancellation fails at logging level %s',
    async (level) => {
      const failure = new Error('cancel unavailable');
      const response = new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(10));
          },
          cancel() {
            throw failure;
          },
        }),
      );
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.stubGlobal('__PO_LOG_LEVEL__', level);
      try {
        await expect(
          readBoundedSpaceTextResponse(response, 5, { tooLarge: 'Too large', invalidUtf8: 'Bad UTF-8' }),
        ).rejects.toMatchObject({ code: 'too_large', status: 413 });
        expect(response.body?.locked).toBe(false);
        if (level && ['error', 'fatal', 'none', 'silent', 'off'].includes(level)) expect(warn).not.toHaveBeenCalled();
        else expect(warn).toHaveBeenCalledWith('Space stream reader cancel failed:', failure);
      } finally {
        warn.mockRestore();
        vi.unstubAllGlobals();
      }
    },
  );

  it('matches standard SHA-256 test vectors in both async and sync implementations', async () => {
    const empty = new Uint8Array(0);
    const abc = new TextEncoder().encode('abc');
    const longText = new TextEncoder().encode('The quick brown fox jumps over the lazy dog'.repeat(20));

    expect(sha256HexSync(empty)).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(await sha256Hex(empty)).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256HexSync(abc)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(await sha256Hex(abc)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(await sha256Hex(longText)).toBe(sha256HexSync(longText));

    expect(isValidSha256Hex(sha256HexSync(abc))).toBe(true);
    expect(isValidSha256Hex('not-a-hash')).toBe(false);
    expect(isValidSha256Hex(undefined)).toBe(false);
  });

  it('preserves UTF-8 BOM and CRLF verbatim and hashes the exact bytes read', async () => {
    const raw = '\uFEFF# Title\r\nLine two\r\n';
    const bytes = new TextEncoder().encode(raw);
    const response = new Response(bytes, { status: 200 });

    const doc = await readBoundedSpaceTextResponse(response, 1024, {
      tooLarge: 'Too large',
      invalidUtf8: 'Invalid UTF-8',
    });

    expect(doc.text).toBe(raw);
    expect(doc.text.startsWith('\uFEFF')).toBe(true);
    expect(doc.text).toContain('\r\n');
    expect(doc.byteLength).toBe(bytes.byteLength);
    expect(doc.baseSha256).toBe(sha256HexSync(bytes));
  });

  it('rejects responses exceeding maxBytes before buffering and rejects binary/invalid UTF-8', async () => {
    const oversizedHeader = new Response('hello', {
      status: 200,
      headers: { 'content-length': '2048' },
    });
    await expect(
      readBoundedSpaceTextResponse(oversizedHeader, 1024, { tooLarge: 'Too large', invalidUtf8: 'Bad UTF-8' }),
    ).rejects.toMatchObject({ code: 'too_large', status: 413 });

    const oversizedStream = new Response(new Uint8Array(200).fill(65), { status: 200 });
    await expect(
      readBoundedSpaceTextResponse(oversizedStream, 100, { tooLarge: 'Too large', invalidUtf8: 'Bad UTF-8' }),
    ).rejects.toMatchObject({ code: 'too_large', status: 413 });

    const binary = new Response(new Uint8Array([0x23, 0x00, 0x20]), { status: 200 });
    await expect(
      readBoundedSpaceTextResponse(binary, 1024, { tooLarge: 'Too large', invalidUtf8: 'Bad UTF-8' }),
    ).rejects.toMatchObject({ code: 'invalid_utf8' });

    const invalidUtf8 = new Response(new Uint8Array([0xff, 0xfe, 0xfd]), { status: 200 });
    await expect(
      readBoundedSpaceTextResponse(invalidUtf8, 1024, { tooLarge: 'Too large', invalidUtf8: 'Bad UTF-8' }),
    ).rejects.toMatchObject({ code: 'invalid_utf8', status: 415, cause: expect.any(TypeError) });

    // ArrayBuffer fallback path (when response.body is null)
    const noBodyOk = {
      headers: new Headers(),
      body: null,
      arrayBuffer: async () => new TextEncoder().encode('# Fallback').buffer,
    } as unknown as Response;
    const fallbackDoc = await readBoundedSpaceTextResponse(noBodyOk, 1024, {
      tooLarge: 'Too large',
      invalidUtf8: 'Bad UTF-8',
    });
    expect(fallbackDoc.text).toBe('# Fallback');

    const noBodyTooBig = {
      headers: new Headers(),
      body: null,
      arrayBuffer: async () => new Uint8Array(200).buffer,
    } as unknown as Response;
    await expect(
      readBoundedSpaceTextResponse(noBodyTooBig, 100, { tooLarge: 'Too large', invalidUtf8: 'Bad UTF-8' }),
    ).rejects.toMatchObject({ code: 'too_large', status: 413 });
  });
});
