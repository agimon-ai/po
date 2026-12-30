import { isPoImageGenerationError } from '@agimon-ai/po-core/headless';
import {
  CodexBackendNetworkError,
  type CodexBackendError,
  type CodexBackendRequest,
  type CodexBackendResponse,
  type CodexBackendService,
} from '@agimon-ai/po-core/sharedModels';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createChatgptImageClient } from '../../../src/services/chatgptImages';

const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64');
const request = { prompt: 'A peaceful landscape', correlationId: 'call-1' };

function fixture(
  response: CodexBackendResponse = {
    status: 200,
    ok: true,
    headers: { 'x-codex-imagegen-request-id': 'request-1' },
    json: { created: 1, data: [{ b64_json: image, generation_id: 'generation-1' }] },
  },
) {
  const send = vi.fn<(req: CodexBackendRequest) => Effect.Effect<CodexBackendResponse, CodexBackendError>>(() =>
    Effect.succeed(response),
  );
  const backend: CodexBackendService = {
    available: Effect.succeed(true),
    request: (req) => send(req),
  };
  return { send, client: createChatgptImageClient(backend) };
}

describe('ChatGPT image client (Effect)', () => {
  it('sends the exact generation contract through CodexBackendService', async () => {
    const { client, send } = fixture();
    await Effect.runPromise(client.generate(request));
    await Effect.runPromise(client.generate({ ...request, transparentBackground: true }));

    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      path: 'images/generations',
      method: 'POST',
      headers: {
        originator: 'po_image_gen',
        'User-Agent': '@agimon-ai/po-image-gen',
        'Content-Type': 'application/json',
        'x-codex-image-turn-id': 'call-1',
      },
    });
    expect(JSON.parse(send.mock.calls[0]?.[0]?.body ?? '')).toEqual({
      prompt: request.prompt,
      background: 'opaque',
      model: 'gpt-image-2.6-flare',
      quality: 'auto',
      size: 'auto',
    });
    expect(JSON.parse(send.mock.calls[1]?.[0]?.body ?? '').background).toBe('transparent');
  });

  it('edits using original inline references and exposes only safe metadata', async () => {
    const { client, send } = fixture();
    const result = await Effect.runPromise(
      client.generate({ ...request, images: [{ data: image, mimeType: 'image/png' }] }),
    );
    expect(send.mock.calls[0]?.[0]?.path).toBe('images/edits');
    expect(JSON.parse(send.mock.calls[0]?.[0]?.body ?? '')).toMatchObject({
      model: 'gpt-image-2.6-flare',
      images: [{ image_url: `data:image/png;base64,${image}` }],
    });
    expect(result).toEqual({
      data: image,
      mimeType: 'image/png',
      requestId: 'request-1',
      generationId: 'generation-1',
    });
  });

  it('maps HTTP errors and network failures cleanly', async () => {
    const { client: forbidden } = fixture({ status: 403, ok: false, headers: {} });
    await expect(Effect.runPromise(forbidden.generate(request))).rejects.toThrow('denied');

    const { client: bad } = fixture({
      status: 400,
      ok: false,
      headers: { 'x-codex-imagegen-request-id': 'request-1' },
      errorReason: 'Unsupported size [redacted]',
    });
    await expect(Effect.runPromise(bad.generate(request))).rejects.toThrow(
      'HTTP 400: Unsupported size [redacted], request request-1',
    );

    const { client: net, send } = fixture();
    send.mockReturnValueOnce(
      Effect.fail(new CodexBackendNetworkError({ code: 'UND_ERR_SOCKET', cause: new Error('x') })),
    );
    await expect(Effect.runPromise(net.generate(request))).rejects.toThrow(
      'Image generation request failed (UND_ERR_SOCKET).',
    );
  });

  it.each([undefined, {}, { data: [] }, { data: [{ b64_json: '!!!' }] }, { data: [{ b64_json: 'YQ==' }] }])(
    'rejects malformed output',
    async (json) => {
      const { client } = fixture({ status: 200, ok: true, headers: {}, json });
      await expect(Effect.runPromise(client.generate(request))).rejects.toThrow('invalid image');
    },
  );

  it('validates reference count, MIME signatures, sizes and identifier before calling backend', async () => {
    const { client, send } = fixture();
    for (const override of [
      { images: Array.from({ length: 6 }, () => ({ data: image, mimeType: 'image/png' })) },
      { images: [{ data: image, mimeType: 'image/jpeg' }] },
      { images: [{ data: 'A'.repeat(29 * 1024 * 1024), mimeType: 'image/png' }] },
      { correlationId: 'invalid\r\nheader' },
      { prompt: ' ' },
    ]) {
      await expect(Effect.runPromise(client.generate({ ...request, ...override }))).rejects.toThrow();
    }
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['image_gen', 'imagegen_premium'] as const)('preserves correlated %s quota metadata', async (limitId) => {
    const prefix = `x-${limitId.replaceAll('_', '-')}`;
    for (const [bodyReset, expectedReset] of [
      [1786150800, 1786150800],
      [null, 1786154400],
    ] as const) {
      const { client } = fixture({
        status: 429,
        ok: false,
        headers: {
          'x-codex-active-limit': limitId,
          'x-codex-imagegen-request-id': 'request-limited',
          [`${prefix}-primary-used-percent`]: '100',
          [`${prefix}-primary-reset-at`]: '1786154400',
          [`${prefix}-secondary-used-percent`]: '100',
          [`${prefix}-secondary-reset-at`]: '1786154000',
        },
        json: { error: { type: 'usage_limit_reached', resets_at: bodyReset } },
      });
      const error: unknown = await Effect.runPromise(client.generate(request)).catch((caught: unknown) => caught);
      expect(isPoImageGenerationError(error)).toBe(true);
      expect(error).toMatchObject({
        requestId: 'request-limited',
        failure: { kind: 'usage_limit_exceeded', limitId, resetsAt: expectedReset },
      });
    }
  });
});
