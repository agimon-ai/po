import {
  CodexBackendNetworkError,
  type CodexBackendError,
  type CodexBackendRequest,
  type CodexBackendResponse,
  type CodexBackendService,
} from '@agimon-ai/po-core/sharedModels';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createChatgptWebSearchClient } from '../../../src/services/chatgptWebSearch';

const request = {
  commands: { search_query: [{ q: 'po' }] },
  access: 'cached' as const,
};

function fixture(
  response: CodexBackendResponse = {
    status: 200,
    ok: true,
    headers: {},
    json: { output: 'found', encrypted_output: 'x' },
  },
  model?: string,
) {
  const send = vi.fn<(req: CodexBackendRequest) => Effect.Effect<CodexBackendResponse, CodexBackendError>>(() =>
    Effect.succeed(response),
  );
  const backend: CodexBackendService = {
    available: Effect.succeed(true),
    request: (req) => send(req),
  };
  const client = createChatgptWebSearchClient({
    backend,
    sessionId: 'session-1',
    ...(model === undefined ? {} : { model: () => model }),
  });
  return { client, send };
}

function body(send: ReturnType<typeof fixture>['send'], call = 0) {
  return JSON.parse(send.mock.calls[call]?.[0]?.body ?? '');
}

describe('ChatGPT web search client (Effect)', () => {
  it('posts the Codex alpha search wire shape through CodexBackendService and returns only output', async () => {
    const { client, send } = fixture(undefined, 'gpt-5.5');
    const result = await Effect.runPromise(client.search(request));
    expect(result).toEqual({ output: 'found' });
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      path: 'alpha/search',
      method: 'POST',
      headers: {
        originator: 'po_web_search',
        'User-Agent': '@agimon-ai/po-web-search',
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
    });
    expect(body(send)).toEqual({
      id: 'session-1',
      model: 'gpt-5.5',
      commands: request.commands,
      settings: { allowed_callers: ['direct'], external_web_access: false },
      max_output_tokens: 10000,
    });
  });

  it('maps access modes, defaults the model and sends conversation as Responses items', async () => {
    const { client, send } = fixture();
    await Effect.runPromise(client.search({ ...request, access: 'indexed' }));
    await Effect.runPromise(
      client.search({
        ...request,
        access: 'live',
        conversation: [
          { role: 'user', text: 'hi' },
          { role: 'assistant', text: 'hello' },
        ],
      }),
    );
    expect(body(send, 0)).toMatchObject({ model: 'gpt-6.1-sol', settings: { external_web_access: 'indexed' } });
    expect(body(send, 1)).toMatchObject({
      settings: { external_web_access: true },
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] },
      ],
    });
  });

  it.each([
    ['array commands', { commands: [] as unknown as Record<string, unknown> }],
    ['empty commands', { commands: {} }],
    ['oversized commands', { commands: { q: 'x'.repeat(70_000) } }],
    ['bad access', { access: 'open' as 'live' }],
    ['bad conversation role', { conversation: [{ role: 'system' as 'user', text: 'x' }] }],
    ['empty conversation text', { conversation: [{ role: 'user' as const, text: '' }] }],
  ])('rejects %s before calling backend', async (_name, override) => {
    const { client, send } = fixture();
    await expect(Effect.runPromise(client.search({ ...request, ...override }))).rejects.toThrow(/Invalid web search/);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    [403, {}, 'not available for this ChatGPT account'],
    [429, { 'retry-after': '30' }, 'Web search quota reached. Try again in 30 seconds.'],
    [429, { 'retry-after': '30 bad' }, /^Web search quota reached\.$/],
    [500, {}, 'Web search request failed (HTTP 500).'],
  ])('maps HTTP %i to a fixed message', async (status, headers, message) => {
    const { client } = fixture({ status, ok: false, headers });
    const error: unknown = await Effect.runPromise(client.search(request)).catch((caught: unknown) => caught);
    if (!(error instanceof Error)) throw new Error('expected search to reject');
    expect(error.message).toMatch(message);
  });

  it('maps network failures cleanly', async () => {
    const { client, send } = fixture();
    send.mockReturnValueOnce(Effect.fail(new CodexBackendNetworkError({ cause: new Error('down') })));
    await expect(Effect.runPromise(client.search(request))).rejects.toThrow('Web search request failed.');
  });

  it('rejects invalid bodies, drops malformed results and keeps valid ones', async () => {
    for (const json of [undefined, { output: 1 }]) {
      const { client } = fixture({ status: 200, ok: true, headers: {}, json });
      await expect(Effect.runPromise(client.search(request))).rejects.toThrow('invalid response');
    }
    const dropped = fixture({ status: 200, ok: true, headers: {}, json: { output: 'ok', results: ['nope'] } });
    await expect(Effect.runPromise(dropped.client.search(request))).resolves.toEqual({ output: 'ok' });
    const kept = fixture({
      status: 200,
      ok: true,
      headers: {},
      json: { output: ' ', results: [{ url: 'https://a.test' }] },
    });
    await expect(Effect.runPromise(kept.client.search(request))).resolves.toEqual({
      output: 'Web search returned no results.',
      results: [{ url: 'https://a.test' }],
    });
  });
});
