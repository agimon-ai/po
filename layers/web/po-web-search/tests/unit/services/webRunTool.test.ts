import type { PoHeadlessExecutionContext, PoWebSearchService } from '@agimon-ai/po-core/headless';
import { Data, Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { createWebRunTool } from '../../../src/services/webRunTool';

/** A failed fake search. Keeps the original error as `cause` and its message. */
class FakeSearchFailure extends Data.TaggedError('FakeSearchFailure')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}
const searchFailure = (cause: unknown) =>
  new FakeSearchFailure({ message: cause instanceof Error ? cause.message : String(cause), cause });

it('keeps the description to the command reference and points at the skill for browse and citation rules', () => {
  const { description } = createWebRunTool();
  expect(description).toContain('codemode-how-to-web-search');
  expect(description).toContain('search_query');
  for (const moved of ['Word limits', 'situations_where_you_must_browse', 'special_cases', '[wordlim N]']) {
    expect(description).not.toContain(moved);
  }
  expect(description!.length).toBeLessThan(1_500);
});
const history = [
  { role: 'user', content: 'earlier' },
  { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
  { role: 'user', content: 'find news' },
];

const runEffect = <A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal) => Effect.runPromise(effect, { signal });

function context(
  overrides: Record<string, unknown> = {},
  webSearchOverride?: (() => PoWebSearchService | undefined) | null,
) {
  const search = vi.fn(async (_request: unknown) => ({
    output: 'result text',
    results: [
      { url: 'https://example.com/a', title: ' A ' },
      { url: 'javascript:alert(1)', title: 'bad' },
      { url: 'not a url' },
      { url: 'http://example.org' },
    ],
  }));
  const webSearch: () => PoWebSearchService | undefined =
    webSearchOverride === null
      ? () => undefined
      : (webSearchOverride ??
        (() => ({
          available: Effect.succeed(true),
          search: (req) => Effect.tryPromise({ try: () => search(req), catch: searchFailure }),
        })));
  return {
    search,
    webSearch,
    value: {
      environment: {},
      model: { provider: 'openai-codex' },
      session: { contextMessages: async () => history },
      ...overrides,
    } as unknown as PoHeadlessExecutionContext,
  };
}

const run = (
  value: PoHeadlessExecutionContext,
  webSearch?: () => PoWebSearchService | undefined,
  signal?: AbortSignal,
) =>
  createWebRunTool(webSearch, runEffect).execute('call', { search_query: [{ q: 'news' }] }, signal, undefined, value);

it('shares the conversation tail with the Codex provider and keeps only http(s) sources', async () => {
  const { search, value, webSearch } = context();
  const result = await run(value, webSearch);
  expect(search).toHaveBeenCalledWith({
    commands: { search_query: [{ q: 'news' }] },
    access: 'cached',
    conversation: [
      { role: 'user', text: 'earlier' },
      { role: 'assistant', text: 'answer' },
      { role: 'user', text: 'find news' },
    ],
  });
  expect(result).toEqual({
    content: [{ type: 'text', text: 'result text' }],
    details: {
      access: 'cached',
      sharedConversation: true,
      sources: [{ url: 'https://example.com/a', title: 'A' }, { url: 'http://example.org/' }],
    },
  });
});

it('sends commands only for other providers and when history is unreadable', async () => {
  for (const overrides of [
    { model: { provider: 'anthropic' } },
    { session: { contextMessages: async () => Promise.reject(new Error('gone')) } },
  ]) {
    const { search, value, webSearch } = context(overrides);
    await run(value, webSearch);
    expect(search.mock.calls[0]?.[0]).not.toHaveProperty('conversation');
  }
});

it('honours the access override and fails closed on invalid values', async () => {
  const live = context({ environment: { PO_WEB_SEARCH_ACCESS: 'live' } });
  await run(live.value, live.webSearch);
  expect(live.search.mock.calls[0]?.[0]).toMatchObject({ access: 'live' });
  const bad = context({ environment: { PO_WEB_SEARCH_ACCESS: 'everything' } });
  await expect(run(bad.value, bad.webSearch)).rejects.toThrow('PO_WEB_SEARCH_ACCESS');
  expect(bad.search).not.toHaveBeenCalled();
});

it('refuses without a signed-in capability and before searching when aborted', async () => {
  const unavailable = context({}, null);
  await expect(run(unavailable.value, unavailable.webSearch)).resolves.toMatchObject({
    isError: true,
    details: { authFailure: { kind: 'capability_unavailable', providerId: 'openai-codex' } },
  });
  const signedOut = context({}, () => ({
    available: Effect.succeed(false),
    search: () => Effect.fail(new FakeSearchFailure({ message: 'unexpected' })),
  }));
  await expect(run(signedOut.value, signedOut.webSearch)).resolves.toMatchObject({
    isError: true,
    details: { authFailure: { kind: 'sign_in_required', providerId: 'openai-codex' } },
  });
  const aborted = context();
  await expect(run(aborted.value, aborted.webSearch, AbortSignal.abort())).rejects.toThrow();
  expect(aborted.search).not.toHaveBeenCalled();
});

it('resolves the current service once per invocation and runs one program per tool call', async () => {
  const first = context();
  const second = context();
  const resolve = vi.fn(first.webSearch);
  const invoked = vi.fn();
  const tool = createWebRunTool(resolve, (program, signal) => {
    invoked();
    return runEffect(program, signal);
  });
  const execute = () => tool.execute('id', { search_query: [{ q: 'news' }] }, undefined, undefined, first.value);
  await execute();
  resolve.mockImplementation(second.webSearch);
  await execute();
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(invoked).toHaveBeenCalledTimes(2);
  expect(first.search).toHaveBeenCalledTimes(1);
  expect(second.search).toHaveBeenCalledTimes(1);
});
