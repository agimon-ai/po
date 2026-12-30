import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext, PoWebSearchService } from '@agimon-ai/po-core/headless';
import { Data, Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createWebNamespace } from '../../../src/services/webNamespace';

/** A failed fake search. Keeps the original error as `cause` and its message. */
class FakeSearchFailure extends Data.TaggedError('FakeSearchFailure')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}
const searchFailure = (cause: unknown) =>
  new FakeSearchFailure({ message: cause instanceof Error ? cause.message : String(cause), cause });

type Call = (...args: unknown[]) => Promise<{ text: string; sources: { url: string }[] }>;

function fixture(available = true, environment = {}) {
  const search = vi.fn(async (_request: { commands: object }) => ({
    output: 'found it',
    results: [{ url: 'https://example.com/a', title: 'A' }],
  }));
  const context = {
    environment,
    model: { provider: 'openai-codex' },
    session: { contextMessages: vi.fn(async () => []) },
  } as unknown as PoHeadlessExecutionContext;
  const webSearch = (): PoWebSearchService => ({
    available: Effect.succeed(available),
    search: (req) => Effect.tryPromise({ try: () => search(req), catch: searchFailure }),
  });
  const invoked = vi.fn();
  const runEffect = <A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal) => {
    invoked();
    return Effect.runPromise(effect, { signal });
  };
  const controller = new AbortController();
  const cleanups: Array<() => void> = [];
  const assertAvailable = vi.fn();
  const namespace = createWebNamespace({ context, sessionId: 'session', assertAvailable, webSearch, runEffect });
  const run: PoCodemodeRun = {
    sessionId: 'session',
    signal: controller.signal,
    onDispose: (cleanup) => void cleanups.push(cleanup as () => void),
  };
  const members = namespace.bind(run);
  return {
    search,
    context,
    invoked,
    namespace,
    members,
    controller,
    cleanups,
    run,
    assertAvailable,
    call: (name: string) => members[name] as Call,
  };
}

describe('web namespace', () => {
  it('declares every command as a method and rejects a foreign session', () => {
    const test = fixture();
    expect(Object.getPrototypeOf(test.members)).toBeNull();
    expect(Object.keys(test.members).sort()).toEqual(
      ['click', 'find', 'finance', 'images', 'open', 'run', 'screenshot', 'search', 'sports', 'time', 'weather'].sort(),
    );
    for (const name of Object.keys(test.members)) expect(test.namespace.declarations).toContain(`  ${name}(`);
    expect(() => test.namespace.bind({ ...test.run, sessionId: 'other' })).toThrow('another session');
  });

  it('maps each method to its web_run command and returns text with sources', async () => {
    const test = fixture();
    const result = await test.call('search')([{ q: 'news', recency: 3 }], { responseLength: 'medium' });
    expect(test.search).toHaveBeenCalledWith(
      expect.objectContaining({
        commands: { search_query: [{ q: 'news', recency: 3 }], response_length: 'medium' },
        access: 'cached',
      }),
    );
    expect(result).toEqual({ text: 'found it', sources: [{ url: 'https://example.com/a', title: 'A' }] });
    await test.call('images')([{ q: 'cats' }]);
    await test.call('time')([{ utc_offset: '+03:00' }]);
    expect(test.search.mock.calls.map(([request]) => Object.keys(request.commands))).toEqual([
      ['search_query', 'response_length'],
      ['image_query'],
      ['time'],
    ]);
  });

  it('batches several commands with run', async () => {
    const test = fixture();
    await test.call('run')({ search_query: [{ q: 'btc' }], finance: [{ ticker: 'BTC', type: 'crypto', market: '' }] });
    expect(test.invoked).toHaveBeenCalledTimes(1);
    expect(test.search).toHaveBeenCalledTimes(1);
    expect(test.search).toHaveBeenCalledWith(
      expect.objectContaining({
        commands: { search_query: [{ q: 'btc' }], finance: [{ ticker: 'BTC', type: 'crypto', market: '' }] },
      }),
    );
  });

  it('rejects invalid arguments before searching, naming the field', async () => {
    const test = fixture();
    await expect(test.call('search')([{ q: 1 }])).rejects.toThrow(/Invalid web arguments: \/search_query\/0\/q/);
    await expect(test.call('run')({ bogus: [] })).rejects.toThrow('Invalid web arguments');
    await expect(test.call('run')('nope')).rejects.toThrow('Invalid web arguments');
    expect(test.search).not.toHaveBeenCalled();
  });

  it('surfaces the sign-in error and refuses after abort, dispose or an unavailable session', async () => {
    await expect(fixture(false).call('search')([{ q: 'x' }])).rejects.toThrow('sign-in');
    const aborted = fixture();
    aborted.controller.abort();
    await expect(aborted.call('search')([{ q: 'x' }])).rejects.toThrow();
    const disposed = fixture();
    for (const cleanup of disposed.cleanups) cleanup();
    await expect(disposed.call('search')([{ q: 'x' }])).rejects.toThrow('disposed');
    const unavailable = fixture();
    unavailable.assertAvailable.mockImplementation(() => {
      throw new Error('Unavailable');
    });
    await expect(unavailable.call('search')([{ q: 'x' }])).rejects.toThrow('Unavailable');
    for (const test of [aborted, disposed, unavailable]) expect(test.search).not.toHaveBeenCalled();
  });
});

describe('web namespace call records', () => {
  it('reports a search for the web_run card, and a failed one with its error', async () => {
    const test = fixture();
    const record = vi.fn();
    const members = test.namespace.bind({ ...test.run, record });
    await (members.search as Call)([{ q: 'news' }]);
    expect(record).toHaveBeenLastCalledWith(
      expect.objectContaining({
        name: 'web.search',
        tool: 'web_run',
        args: { search_query: [{ q: 'news' }] },
        ok: true,
        result: {
          content: [{ type: 'text', text: 'found it' }],
          details: expect.objectContaining({ sources: [{ url: 'https://example.com/a', title: 'A' }] }),
        },
      }),
    );
    test.search.mockRejectedValueOnce(new Error('quota'));
    await expect((members.time as Call)([{ utc_offset: '+01:00' }])).rejects.toThrow('quota');
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'web.time', ok: false, error: 'quota' }));
  });
});

it('never retries a successful search or its record when the recorder throws', async () => {
  const test = fixture();
  const record = vi.fn(() => {
    throw new Error('record failed');
  });
  const members = test.namespace.bind({ ...test.run, record });
  await expect((members.search as Call)([{ q: 'news' }])).rejects.toThrow('record failed');
  expect(record).toHaveBeenCalledTimes(1);
  expect(test.search).toHaveBeenCalledTimes(1);
});

it('matches the discovery contract', () => {
  assertCodemodeContract(fixture());
});

describe('read-only web research', () => {
  function fork(test: ReturnType<typeof fixture>) {
    return test.namespace.bind({ ...test.run, caller: 'fork-readonly' }) as Record<string, Call>;
  }

  it('only binds search and public page text, preserving parent access without reading history', async () => {
    const test = fixture(true, { PO_WEB_SEARCH_ACCESS: 'indexed' });
    const web = fork(test);
    expect(Object.keys(web).sort()).toEqual(['open', 'search']);
    const queries = [{ q: 'news', domains: ['example.com'] }];
    const pages = [{ ref_id: 'https://example.com/a' }];
    await web.search(queries);
    expect(await web.open(pages)).toMatchObject({ text: 'found it' });
    expect(test.search.mock.calls).toEqual([
      [{ access: 'indexed', commands: { search_query: queries } }],
      [{ access: 'indexed', commands: { open: pages } }],
    ]);
    expect(test.context.session.contextMessages).not.toHaveBeenCalled();
  });

  it('rejects nonpublic targets, credentials, session references and extra fields before provider access', async () => {
    const test = fixture();
    const web = fork(test);
    for (const ref_id of [
      'http://localhost',
      'http://127.1',
      'http://[::1]',
      'http://169.254.169.254/',
      'https://site.internal',
      'file:///tmp/a',
      'https://user:pass@example.com',
      'turn0search0',
    ]) {
      await expect(web.open([{ ref_id }])).rejects.toThrow('public');
    }
    await expect(web.search([{ q: 'x', domains: ['server.local'] }])).rejects.toThrow('public');
    await expect(web.open([{ ref_id: 'https://example.com', headers: {} }])).rejects.toThrow('Invalid');
    expect(test.invoked).not.toHaveBeenCalled();
    expect(Object.keys(test.namespace.bind({ ...test.run, caller: 'child' }))).toEqual([]);
  });

  it('fails closed for unavailable provider, invalid policy and cancellation', async () => {
    const unavailable = fixture(false);
    const invalid = fixture(true, { PO_WEB_SEARCH_ACCESS: 'invalid' });
    const cancelled = fixture();
    cancelled.controller.abort();
    for (const test of [unavailable, invalid, cancelled]) {
      await expect(fork(test).search([{ q: 'x' }])).rejects.toThrow();
      expect(test.search).not.toHaveBeenCalled();
    }
  });
});
