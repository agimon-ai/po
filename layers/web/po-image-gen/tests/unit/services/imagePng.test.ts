import { crc32 } from 'node:zlib';

import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { createChatgptImageClient, decodeImagePng, validateImagePng } from '../../../src/exports/portable';

const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const bytes = Buffer.from(image, 'base64');
const request = { prompt: 'a tree', correlationId: 'fixture' };
function fixture(output = [image]) {
  const send = vi.fn(() =>
    Effect.succeed({ ok: true, status: 200, headers: {}, json: { data: output.map((b64_json) => ({ b64_json })) } }),
  );
  return { send, client: createChatgptImageClient({ available: Effect.succeed(true), request: send }) };
}
it('generates and edits through the injected transport with one PNG output', async () => {
  const { send, client } = fixture();
  for (const images of [[], [{ mimeType: 'image/png', data: image }]]) {
    const result = await Effect.runPromise(client.generatePng({ ...request, images }, bytes.length));
    expect(result).toEqual(new Uint8Array(bytes));
    expect(validateImagePng(result)).toEqual({ width: 1, height: 1 });
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: images.length ? 'images/edits' : 'images/generations',
        maxResponseBytes: 1024 * 1024 + image.length,
      }),
    );
  }
});
it('rejects malformed, multiple and over-limit provider outputs', async () => {
  for (const output of [[], [image, image], [image.slice(0, 12)], [image]]) {
    await expect(
      Effect.runPromise(
        fixture(output).client.generatePng(
          request,
          output.length === 1 && output[0] === image ? bytes.length - 1 : undefined,
        ),
      ),
    ).rejects.toThrow('invalid image');
  }
});
it('rejects invalid references and storage limits before dispatch', async () => {
  const { send, client } = fixture();
  for (const ref of [
    { mimeType: 'image/jpeg', data: image },
    { mimeType: 'image/png', data: image.slice(0, 12) },
  ]) {
    await expect(Effect.runPromise(client.generatePng({ ...request, images: [ref] }))).rejects.toThrow();
  }
  await expect(Effect.runPromise(client.generatePng(request, NaN))).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
});
it('checks dimensions, CRC, termination and canonical base64', () => {
  for (const width of [0, 8193, 4097]) {
    const bad = Buffer.from(bytes);
    bad.writeUInt32BE(width, 16);
    bad.writeUInt32BE(4096, 20);
    bad.writeUInt32BE(crc32(bad.subarray(12, 29)), 29);
    expect(() => validateImagePng(bad)).toThrow();
  }
  const corrupt = Buffer.from(bytes);
  corrupt[45] = 0;
  for (const bad of [corrupt, bytes.subarray(0, -12), Buffer.concat([bytes, bytes])])
    expect(() => validateImagePng(bad)).toThrow();
  expect(() => decodeImagePng(image.slice(0, -2) + 'J=')).toThrow();
});
it('decodes across chunk boundaries and respects the lower backing-store cap', () => {
  const chunk = Buffer.alloc(1024 * 1024);
  chunk.writeUInt32BE(chunk.length - 12);
  chunk.write('poAd', 4);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  const padded = Buffer.concat([bytes.subarray(0, 33), chunk, bytes.subarray(33)]);
  const data = padded.toString('base64');
  expect(Buffer.from(decodeImagePng(data, padded.length)).equals(padded)).toBe(true);
  expect(() => decodeImagePng(data, padded.length - 1)).toThrow();
});

it('rejects invalid header fields and malformed chunks even with a matching header CRC', () => {
  for (const [offset, value] of [
    [0, 0],
    [11, 12],
    [12, 0],
    [24, 3],
    [25, 1],
    [25, 3],
    [26, 1],
    [27, 1],
    [28, 2],
    [33, 255],
  ] as const) {
    const bad = Buffer.from(bytes);
    bad[offset] = value;
    bad.writeUInt32BE(crc32(bad.subarray(12, 29)), 29);
    expect(() => validateImagePng(bad)).toThrow();
  }
  expect(() => validateImagePng(bytes, bytes.length - 1)).toThrow();
  expect(() => validateImagePng(Buffer.concat([bytes.subarray(0, 33), bytes.subarray(8)]))).toThrow();
  expect(() => decodeImagePng(image.slice(0, 48) + ' ' + image.slice(49))).toThrow();
});

it('rejects session overlap and releases the client after interruption', async () => {
  const { client, send } = fixture();
  const controller = new AbortController();
  send.mockImplementationOnce(() => {
    return Effect.never;
  });
  const pending = Effect.runPromiseExit(client.generatePng(request), { signal: controller.signal });
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  await expect(Effect.runPromise(client.generatePng(request))).rejects.toThrow('already in progress');
  expect(send).toHaveBeenCalledTimes(1);
  controller.abort();
  expect((await pending)._tag).toBe('Failure');
  await expect(Effect.runPromise(client.generatePng(request))).resolves.toEqual(new Uint8Array(bytes));
});

it('rejects conflicting output MIME metadata without blocking retry', async () => {
  const { client, send } = fixture();
  const json = { data: [{ b64_json: image, mime_type: 'image/jpeg' }] };
  send.mockReturnValueOnce(Effect.succeed({ ok: true, status: 200, headers: {}, json }));
  await expect(Effect.runPromise(client.generatePng(request))).rejects.toThrow('invalid image');
  await expect(Effect.runPromise(client.generatePng(request))).resolves.toEqual(new Uint8Array(bytes));
});
