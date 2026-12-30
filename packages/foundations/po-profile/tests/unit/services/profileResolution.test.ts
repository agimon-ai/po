import type { AgentProfile, InlineProfileInput } from '@agimon-ai/po-config/profiles';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Exit } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createDeadline,
  PROFILE_INITIAL_OUTCOME_CONTRACT,
  profileWarningText,
  readInitialProfileOutcome,
  resolveInitialProfile,
  waitForSources,
} from '../../../src/services/profileResolution';
import type { InitialProfileOutcome, ProfileIntent } from '../../../src/services/profileResolution/type';
import { createProfileSources } from '../../../src/services/profileSources';
import type { ProfileScope, ProfileSources } from '../../../src/services/profileSources/type';

const TEN_SECONDS = 10_000;
const invocation = { runExit: Effect.runPromiseExit };
const workspace: ProfileScope = { workspaceId: 'ws-1' };
const named = (name: string): ProfileIntent => ({ kind: 'named', name });
const unspecified: ProfileIntent = { kind: 'unspecified' };
const none: ProfileIntent = { kind: 'none' };

const input = (name: string): InlineProfileInput => ({
  name,
  source: `test:${name}`,
  files: { 'SOUL.md': `${name} persona.` },
});
const fileProfile = (name: string): AgentProfile => ({
  name,
  persona: `agents/${name}`,
  personaRoot: '/repo',
  env: {},
});

/** A source whose catalog and hooks the test drives by hand. */
function source(initial: string[] = []) {
  let names = initial;
  const ready = vi.fn<(scope: ProfileScope | undefined, signal: AbortSignal) => Promise<void>>(async () => undefined);
  const defaultProfile = vi.fn<
    (scope: ProfileScope | undefined, signal: AbortSignal) => string | undefined | Promise<string | undefined>
  >(() => undefined);
  const list = vi.fn((_scope?: ProfileScope): InlineProfileInput[] => names.map(input));
  return {
    ready,
    defaultProfile,
    list,
    hooks: { list, ready, defaultProfile },
    publish: (next: string[]) => {
      names = next;
    },
  };
}

function resolve(
  files: AgentProfile[],
  sources: ProfileSources | undefined,
  intent: ProfileIntent,
  options: { scope?: ProfileScope; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<InitialProfileOutcome> {
  return resolveInitialProfile(files, sources, {
    intent,
    scope: options.scope,
    signal: options.signal ?? new AbortController().signal,
    timeoutMs: options.timeoutMs,
    invocation,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it('does not fall back when the saved profile loads after the attempt deadline', async () => {
  const sources = createProfileSources();
  const mail = source();
  mail.ready.mockImplementation(() => new Promise(() => undefined));
  sources.register('mail', mail.hooks);
  const options = { intent: named('ada'), required: true, signal: new AbortController().signal, invocation } as const;

  const timedOut = expect(resolveInitialProfile([], sources, options)).rejects.toMatchObject({ code: 'timeout' });
  await vi.advanceTimersByTimeAsync(TEN_SECONDS);
  await timedOut;
  mail.publish(['ada']);
  await expect(resolveInitialProfile([], sources, options)).resolves.toMatchObject({
    required: true,
    resolvedProfile: 'ada',
  });
});
describe('manual reopen waiting for a saved profile', () => {
  const restore = (sources?: ProfileSources, signal = new AbortController().signal) =>
    resolveInitialProfile([], sources, {
      intent: named('ada'),
      waitForProfile: true,
      scope: workspace,
      signal,
      invocation,
    });

  it('waits for a late registration and its scoped readiness despite a stalled source', async () => {
    const sources = createProfileSources();
    const pending = restore(sources);
    await vi.advanceTimersByTimeAsync(2_000);
    const stalled = source();
    stalled.ready.mockImplementation(() => new Promise(() => undefined));
    sources.register('stalled', stalled.hooks);
    const mail = source();
    mail.ready.mockImplementation(async () => {
      await new Promise((done) => setTimeout(done, 500));
      mail.publish(['ada']);
    });
    sources.register('mail', mail.hooks);
    await vi.advanceTimersByTimeAsync(500);
    expect(await pending).toEqual({ intent: named('ada'), workspaceId: 'ws-1', resolvedProfile: 'ada' });
    expect(mail.ready).toHaveBeenCalledExactlyOnceWith(workspace, expect.any(AbortSignal));
    expect(stalled.ready.mock.calls[0]?.[1].aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('watches a replacement and its scoped catalog after empty readiness without fetching twice', async () => {
    const sources = createProfileSources();
    const first = source();
    const remove = sources.register('mail', first.hooks);
    const pending = restore(sources);
    await vi.advanceTimersByTimeAsync(100);
    remove();
    const mail = source();
    let notify!: () => void;
    let visible = false;
    sources.register('mail', {
      ...mail.hooks,
      isScopeReady: (scope) => scope?.workspaceId !== workspace.workspaceId || visible,
      onChange(callback) {
        notify = callback;
        return () => undefined;
      },
    });
    await vi.advanceTimersByTimeAsync(100);
    mail.publish(['ada']);
    notify();
    await vi.advanceTimersByTimeAsync(100);
    expect(mail.list).not.toHaveBeenCalled();
    visible = true;
    notify();
    expect((await pending).resolvedProfile).toBe('ada');
    expect(mail.ready).toHaveBeenCalledExactlyOnceWith(workspace, expect.any(AbortSignal));
    expect(first.ready).toHaveBeenCalledTimes(1);
    expect(mail.list).toHaveBeenCalledExactlyOnceWith(workspace);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('spends one deadline across registration and failure, detaches and allows a later retry', async () => {
    const sources = createProfileSources();
    const pending = restore(sources);
    await vi.advanceTimersByTimeAsync(TEN_SECONDS - 1);
    const broken = source();
    broken.ready.mockRejectedValue(new Error('offline'));
    sources.register('broken', broken.hooks);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({
      intent: named('ada'),
      workspaceId: 'ws-1',
      warning: { code: 'timeout', requested: 'ada' },
    });
    const mail = source(['ada']);
    sources.register('mail', mail.hooks);
    expect(mail.ready).not.toHaveBeenCalled();
    expect(mail.list).not.toHaveBeenCalled();
    expect((await restore(sources)).resolvedProfile).toBe('ada');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('honours the deadline even without a registry', async () => {
    const pending = restore();
    await vi.advanceTimersByTimeAsync(TEN_SECONDS);
    expect((await pending).warning?.code).toBe('timeout');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('detaches when cancelled instead of falling back', async () => {
    const sources = createProfileSources();
    const owner = new AbortController();
    const pending = restore(sources, owner.signal);
    owner.abort(new Error('closed'));
    await expect(pending).rejects.toThrow('closed');
    const mail = source();
    sources.register('mail', mail.hooks);
    expect(mail.ready).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('resolveInitialProfile without waiting', () => {
  it('keeps an explicit None without asking any source, even when one offers a default', async () => {
    const sources = createProfileSources();
    const mail = source(['ada']);
    mail.defaultProfile.mockReturnValue('ada');
    sources.register('mail', mail.hooks);

    const outcome = await resolve([], sources, none, { scope: workspace });

    expect(outcome).toEqual({ intent: none, workspaceId: 'ws-1' });
    expect(mail.ready).not.toHaveBeenCalled();
    expect(mail.defaultProfile).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolves a file profile at once and never waits on a source', async () => {
    const sources = createProfileSources();
    const mail = source();
    sources.register('mail', mail.hooks);

    const outcome = await resolve([fileProfile('ada')], sources, named('ada'));

    expect(outcome).toEqual({ intent: named('ada'), resolvedProfile: 'ada' });
    expect(mail.ready).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolves an already listed contributed profile at once', async () => {
    const sources = createProfileSources();
    const mail = source(['bo']);
    sources.register('mail', mail.hooks);

    const outcome = await resolve([], sources, named('bo'));

    expect(outcome.resolvedProfile).toBe('bo');
    expect(mail.ready).not.toHaveBeenCalled();
  });

  it('lets a file profile keep a name a source also holds', async () => {
    const sources = createProfileSources();
    sources.register('mail', source(['ada']).hooks);

    const outcome = await resolve([fileProfile('ada')], sources, named('ada'));

    expect(outcome.resolvedProfile).toBe('ada');
    expect(outcome.warning).toBeUndefined();
  });

  it('reports a missing name immediately for sources written before the hooks', async () => {
    const sources = createProfileSources();
    sources.register('legacy', { list: () => [input('ada')] });

    const outcome = await resolve([], sources, named('ghost'));

    expect(outcome).toEqual({ intent: named('ghost'), warning: { code: 'missing', requested: 'ghost' } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports a missing name when there is no sources service', async () => {
    const outcome = await resolve([fileProfile('ada')], undefined, named('ghost'));

    expect(outcome.warning).toEqual({ code: 'missing', requested: 'ghost' });
    expect(outcome.resolvedProfile).toBeUndefined();
  });

  it('starts with no profile and no warning when nothing was asked for and nothing offers a default', async () => {
    const sources = createProfileSources();
    sources.register('legacy', { list: () => [input('ada')] });

    expect(await resolve([], sources, unspecified, { scope: workspace })).toEqual({
      intent: unspecified,
      workspaceId: 'ws-1',
    });
    expect(await resolve([], undefined, unspecified, { scope: workspace })).toEqual({
      intent: unspecified,
      workspaceId: 'ws-1',
    });
  });
});

describe('resolveInitialProfile waiting for a requested name', () => {
  it('waits for readiness with the scope and a live signal, then resolves a name that arrived', async () => {
    const sources = createProfileSources();
    const mail = source();
    let finish!: () => void;
    mail.ready.mockImplementation(
      () =>
        new Promise<void>((resolveReady) => {
          finish = () => {
            mail.publish(['ada']);
            resolveReady();
          };
        }),
    );
    sources.register('mail', mail.hooks);

    const pending = resolve([], sources, named('ada'), { scope: workspace });
    await vi.advanceTimersByTimeAsync(3_000);
    finish();
    const outcome = await pending;

    expect(outcome).toEqual({ intent: named('ada'), workspaceId: 'ws-1', resolvedProfile: 'ada' });
    expect(mail.ready).toHaveBeenCalledExactlyOnceWith(workspace, expect.any(AbortSignal));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reads the catalog for the requesting workspace only', async () => {
    const sources = createProfileSources();
    const mail = source();
    mail.list.mockImplementation((scope) => (scope?.workspaceId === 'ws-1' ? [input('ada')] : []));
    sources.register('mail', mail.hooks);

    expect((await resolve([], sources, named('ada'), { scope: workspace })).resolvedProfile).toBe('ada');
    expect((await resolve([], sources, named('ada'), { scope: { workspaceId: 'ws-2' } })).warning?.code).toBe(
      'missing',
    );
  });

  it('warns that the name is missing when every source became ready without it', async () => {
    const sources = createProfileSources();
    sources.register('mail', source(['ada']).hooks);

    const outcome = await resolve([], sources, named('ghost'));

    expect(outcome).toEqual({ intent: named('ghost'), warning: { code: 'missing', requested: 'ghost' } });
  });

  it('gives up after ten seconds with one timeout warning and aborts the waiting hook', async () => {
    const sources = createProfileSources();
    const mail = source();
    let hookSignal: AbortSignal | undefined;
    mail.ready.mockImplementation((_scope, signal) => {
      hookSignal = signal;
      return new Promise<void>(() => undefined);
    });
    sources.register('mail', mail.hooks);

    const pending = resolve([], sources, named('ada'));
    await vi.advanceTimersByTimeAsync(TEN_SECONDS - 1);
    expect(hookSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const outcome = await pending;

    expect(outcome).toEqual({ intent: named('ada'), warning: { code: 'timeout', requested: 'ada' } });
    expect(hookSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('honours a shorter budget', async () => {
    const sources = createProfileSources();
    const mail = source();
    mail.ready.mockImplementation(() => new Promise<void>(() => undefined));
    sources.register('mail', mail.hooks);

    const pending = resolve([], sources, named('ada'), { timeoutMs: 250 });
    await vi.advanceTimersByTimeAsync(250);

    expect((await pending).warning?.code).toBe('timeout');
  });

  it('still uses a profile that is listed when the deadline passes', async () => {
    const sources = createProfileSources();
    const mail = source();
    mail.ready.mockImplementation(async () => {
      mail.publish(['ada']);
      return new Promise<void>(() => undefined);
    });
    sources.register('mail', mail.hooks);

    const pending = resolve([], sources, named('ada'));
    await vi.advanceTimersByTimeAsync(TEN_SECONDS);

    expect(await pending).toEqual({ intent: named('ada'), resolvedProfile: 'ada' });
  });

  it('reports a failing source when the name stays missing', async () => {
    const sources = createProfileSources();
    const mail = source();
    mail.ready.mockRejectedValue(new Error('private detail token-SENTINEL'));
    sources.register('mail', mail.hooks);

    const outcome = await resolve([], sources, named('ada'));

    expect(outcome).toEqual({ intent: named('ada'), warning: { code: 'source-failed', requested: 'ada' } });
    expect(JSON.stringify(outcome)).not.toContain('SENTINEL');
  });

  it('treats a hook that throws before returning a promise as a failure', async () => {
    const sources = createProfileSources();
    const mail = source();
    mail.ready.mockImplementation(() => {
      throw new Error('sync failure');
    });
    sources.register('mail', mail.hooks);

    expect((await resolve([], sources, named('ada'))).warning?.code).toBe('source-failed');
  });

  it('uses a name another source delivered even though a different source failed', async () => {
    const sources = createProfileSources();
    const broken = source();
    broken.ready.mockRejectedValue(new Error('offline'));
    const mail = source(['ada']);
    mail.list.mockReturnValueOnce([]);
    sources.register('broken', broken.hooks);
    sources.register('mail', mail.hooks);

    const outcome = await resolve([], sources, named('ada'));

    expect(outcome).toEqual({ intent: named('ada'), resolvedProfile: 'ada' });
  });

  it('does not let a hook that fails after the deadline surface as an unhandled rejection', async () => {
    const sources = createProfileSources();
    const mail = source();
    let fail!: (error: Error) => void;
    mail.ready.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          fail = reject;
        }),
    );
    sources.register('mail', mail.hooks);

    const pending = resolve([], sources, named('ada'));
    await vi.advanceTimersByTimeAsync(TEN_SECONDS);
    expect((await pending).warning?.code).toBe('timeout');
    fail(new Error('late'));
    await vi.advanceTimersByTimeAsync(0);
  });
});

describe('resolveInitialProfile source defaults', () => {
  it('asks for a default only when a workspace is known', async () => {
    const sources = createProfileSources();
    const mail = source(['ada']);
    mail.defaultProfile.mockReturnValue('ada');
    sources.register('mail', mail.hooks);

    expect(await resolve([], sources, unspecified)).toEqual({ intent: unspecified });
    expect(await resolve([], sources, unspecified, { scope: {} })).toEqual({ intent: unspecified });
    expect(mail.defaultProfile).not.toHaveBeenCalled();
  });

  it('applies the default of a source for the workspace', async () => {
    const sources = createProfileSources();
    const mail = source(['ada']);
    mail.defaultProfile.mockResolvedValue('ada');
    sources.register('mail', mail.hooks);

    const outcome = await resolve([], sources, unspecified, { scope: workspace });

    expect(outcome).toEqual({ intent: unspecified, workspaceId: 'ws-1', resolvedProfile: 'ada' });
    expect(mail.defaultProfile).toHaveBeenCalledExactlyOnceWith(workspace, expect.any(AbortSignal));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('takes the first default in registration order and does not ask later sources', async () => {
    const sources = createProfileSources();
    const quiet = source(['ada']);
    const first = source(['bo']);
    first.defaultProfile.mockReturnValue('bo');
    const second = source(['ada']);
    second.defaultProfile.mockReturnValue('ada');
    sources.register('quiet', quiet.hooks);
    sources.register('first', first.hooks);
    sources.register('second', second.hooks);

    const outcome = await resolve([], sources, unspecified, { scope: workspace });

    expect(outcome.resolvedProfile).toBe('bo');
    expect(quiet.defaultProfile).toHaveBeenCalledTimes(1);
    expect(second.defaultProfile).not.toHaveBeenCalled();
  });

  it('accepts a default that names a file profile', async () => {
    const sources = createProfileSources();
    const mail = source();
    mail.defaultProfile.mockReturnValue('ada');
    sources.register('mail', mail.hooks);

    expect((await resolve([fileProfile('ada')], sources, unspecified, { scope: workspace })).resolvedProfile).toBe(
      'ada',
    );
  });

  it('rejects a default that is not in the workspace catalog without trying another source', async () => {
    const sources = createProfileSources();
    const first = source(['bo']);
    first.defaultProfile.mockReturnValue('ghost');
    const second = source(['ada']);
    second.defaultProfile.mockReturnValue('ada');
    sources.register('first', first.hooks);
    sources.register('second', second.hooks);

    const outcome = await resolve([], sources, unspecified, { scope: workspace });

    expect(outcome).toEqual({
      intent: unspecified,
      workspaceId: 'ws-1',
      warning: { code: 'invalid-default', requested: 'ghost' },
    });
    expect(second.defaultProfile).not.toHaveBeenCalled();
  });

  it('starts with no profile and a warning when the source holding the default fails, without trying the next', async () => {
    const sources = createProfileSources();
    const first = source();
    first.defaultProfile.mockRejectedValue(new Error('mailbox unavailable'));
    const second = source(['ada']);
    second.defaultProfile.mockReturnValue('ada');
    sources.register('first', first.hooks);
    sources.register('second', second.hooks);

    const outcome = await resolve([], sources, unspecified, { scope: workspace });

    expect(outcome.warning).toEqual({ code: 'source-failed' });
    expect(outcome.resolvedProfile).toBeUndefined();
    expect(second.defaultProfile).not.toHaveBeenCalled();
  });

  it('spends one absolute budget across sources instead of one per source', async () => {
    const sources = createProfileSources();
    const slow = (name: string) => {
      const mail = source([name]);
      mail.defaultProfile.mockImplementation(
        () => new Promise<undefined>((resolveDefault) => setTimeout(() => resolveDefault(undefined), 6_000)),
      );
      return mail;
    };
    const first = slow('ada');
    const second = slow('bo');
    sources.register('first', first.hooks);
    sources.register('second', second.hooks);

    const pending = resolve([], sources, unspecified, { scope: workspace });
    await vi.advanceTimersByTimeAsync(TEN_SECONDS);
    const outcome = await pending;

    expect(outcome.warning).toEqual({ code: 'timeout' });
    expect(second.defaultProfile).toHaveBeenCalledTimes(1);
    // Only the slow source's own timer is left; the resolution released its deadline.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('resolveInitialProfile default that its catalog does not list yet', () => {
  it('waits for readiness under the same deadline and then applies the default', async () => {
    const sources = createProfileSources();
    const mail = source();
    mail.defaultProfile.mockResolvedValue('ada');
    mail.ready.mockImplementation(async () => {
      await new Promise<void>((resolveReady) => setTimeout(resolveReady, 3_000));
      mail.publish(['ada']);
    });
    sources.register('mail', mail.hooks);

    const pending = resolve([], sources, unspecified, { scope: workspace });
    await vi.advanceTimersByTimeAsync(3_000);
    const outcome = await pending;

    expect(outcome).toEqual({ intent: unspecified, workspaceId: 'ws-1', resolvedProfile: 'ada' });
    expect(mail.ready).toHaveBeenCalledExactlyOnceWith(workspace, expect.any(AbortSignal));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not wait for readiness when the default is already listed or there is no default', async () => {
    const sources = createProfileSources();
    const mail = source(['ada']);
    mail.defaultProfile.mockReturnValue('ada');
    sources.register('mail', mail.hooks);
    const quiet = createProfileSources();
    const silent = source(['ada']);
    quiet.register('mail', silent.hooks);

    expect((await resolve([], sources, unspecified, { scope: workspace })).resolvedProfile).toBe('ada');
    expect(await resolve([], quiet, unspecified, { scope: workspace })).toEqual({
      intent: unspecified,
      workspaceId: 'ws-1',
    });

    expect(mail.ready).not.toHaveBeenCalled();
    expect(silent.ready).not.toHaveBeenCalled();
  });

  it('spends one budget on the default and on the readiness that follows it', async () => {
    const sources = createProfileSources();
    const mail = source();
    mail.defaultProfile.mockImplementation(
      () => new Promise<string>((resolveDefault) => setTimeout(() => resolveDefault('ada'), 6_000)),
    );
    mail.ready.mockImplementation(
      () =>
        new Promise<void>((resolveReady) =>
          setTimeout(() => {
            mail.publish(['ada']);
            resolveReady();
          }, 6_000),
        ),
    );
    sources.register('mail', mail.hooks);

    const pending = resolve([], sources, unspecified, { scope: workspace });
    await vi.advanceTimersByTimeAsync(TEN_SECONDS);
    const outcome = await pending;

    expect(outcome).toEqual({
      intent: unspecified,
      workspaceId: 'ws-1',
      warning: { code: 'timeout', requested: 'ada' },
    });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('names the default when its source fails to become ready, and never tries another default', async () => {
    const sources = createProfileSources();
    const first = source();
    first.defaultProfile.mockReturnValue('ada');
    first.ready.mockRejectedValue(new Error('offline'));
    const second = source(['bo']);
    second.defaultProfile.mockReturnValue('bo');
    sources.register('first', first.hooks);
    sources.register('second', second.hooks);

    const outcome = await resolve([], sources, unspecified, { scope: workspace });

    expect(outcome.warning).toEqual({ code: 'source-failed', requested: 'ada' });
    expect(outcome.resolvedProfile).toBeUndefined();
    expect(second.defaultProfile).not.toHaveBeenCalled();
  });

  it('rules the default out only after every source became ready without it', async () => {
    const sources = createProfileSources();
    const mail = source(['bo']);
    mail.defaultProfile.mockReturnValue('ghost');
    sources.register('mail', mail.hooks);

    const outcome = await resolve([], sources, unspecified, { scope: workspace });

    expect(outcome.warning).toEqual({ code: 'invalid-default', requested: 'ghost' });
    expect(mail.ready).toHaveBeenCalledTimes(1);
  });
});

describe('resolveInitialProfile cancellation', () => {
  it('rejects when the owning session aborts and releases every timer and hook', async () => {
    const sources = createProfileSources();
    const mail = source();
    let hookSignal: AbortSignal | undefined;
    mail.ready.mockImplementation((_scope, signal) => {
      hookSignal = signal;
      return new Promise<void>(() => undefined);
    });
    sources.register('mail', mail.hooks);
    const controller = new AbortController();

    const pending = resolve([], sources, named('ada'), { signal: controller.signal });
    const assertion = expect(pending).rejects.toThrow('closed');
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort(new Error('closed'));
    await assertion;

    expect(hookSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects at once for a signal that is already aborted', async () => {
    const sources = createProfileSources();
    sources.register('mail', source().hooks);
    const controller = new AbortController();
    controller.abort(new Error('closed'));

    await expect(resolve([], sources, named('ada'), { signal: controller.signal })).rejects.toThrow('closed');
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('waitForSources', () => {
  it('passes the scope and releases the deadline after readiness or failure', async () => {
    const sources = createProfileSources();
    const contributed = source();
    sources.register('remote', contributed.hooks);
    expect(await waitForSources(sources, workspace, new AbortController().signal, 100, invocation)).toBe('done');
    expect(contributed.ready).toHaveBeenCalledWith(workspace, expect.any(AbortSignal));
    contributed.ready.mockRejectedValue(new Error('private source error'));
    expect(await waitForSources(sources, workspace, new AbortController().signal, 100, invocation)).toBe('failed');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds an uncooperative source and rejects owner cancellation', async () => {
    const sources = createProfileSources();
    const contributed = source();
    contributed.ready.mockImplementation(() => new Promise(() => undefined));
    sources.register('remote', contributed.hooks);
    const owner = new AbortController();
    const timed = waitForSources(sources, undefined, owner.signal, 100, invocation);
    await vi.advanceTimersByTimeAsync(100);
    expect(await timed).toBe('timeout');
    const cancelled = waitForSources(sources, undefined, owner.signal, 100, invocation);
    const rejection = expect(cancelled).rejects.toThrow('session ended');
    owner.abort(new Error('session ended'));
    await rejection;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports failed when sources resolve ready() while isScopeReady remains false', async () => {
    const sources = createProfileSources();
    sources.register('mail', {
      list: () => [],
      ready: async () => undefined,
      isScopeReady: () => false,
    });

    expect(await waitForSources(sources, workspace, new AbortController().signal, 100, invocation)).toBe('failed');
    const outcome = await resolve([], sources, named('ada'), { scope: workspace });
    expect(outcome).toEqual({
      intent: named('ada'),
      workspaceId: 'ws-1',
      warning: { code: 'source-failed', requested: 'ada' },
    });
  });
});

describe('createDeadline', () => {
  it('uses the caller’s timeout cause only on expiry', async () => {
    const owner = new AbortController();
    const reason = new Error('Automatic recovery timed out');
    const onTimeoutError = vi.fn(() => reason);
    const deadline = createDeadline(owner.signal, 60_000, invocation, { onTimeoutError });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(onTimeoutError).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(deadline.signal.reason).toBe(reason);
    deadline.dispose();
  });
  it('shares one mounted deadline across waits and aborts work on expiry', async () => {
    const deadline = createDeadline(new AbortController().signal, 100, { runExit: Effect.runPromiseExit });
    await vi.advanceTimersByTimeAsync(60);
    expect(await deadline.within(() => 1)).toEqual({ status: 'done', value: 1 });
    const waiting = deadline.within(() => new Promise<never>(() => {}));
    await vi.advanceTimersByTimeAsync(40);
    expect(await waiting).toEqual({ status: 'timeout' });
    expect(deadline.signal.reason).toEqual(new Error('Profile resolution timed out'));
    deadline.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects pending work when the mounted generation retires', async () => {
    const deadline = createDeadline(new AbortController().signal, 100, { runExit: async () => Exit.interrupt() });
    await expect(deadline.within(() => new Promise<never>(() => {}))).rejects.toThrow('interrupted');
    expect(deadline.signal.aborted).toBe(true);
    deadline.dispose();
  });

  it('reports done, failed and timeout and always releases its timer', async () => {
    const deadline = createDeadline(new AbortController().signal, 100, invocation);

    expect(await deadline.within(async () => 7)).toEqual({ status: 'done', value: 7 });
    expect(
      await deadline.within(async () => {
        throw new Error('no');
      }),
    ).toEqual({ status: 'failed', cause: new Error('no') });
    const waiting = deadline.within(() => new Promise<never>(() => undefined));
    await vi.advanceTimersByTimeAsync(100);
    expect(await waiting).toEqual({ status: 'timeout' });
    expect(await deadline.within(async () => 8)).toEqual({ status: 'timeout' });
    deadline.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(deadline.signal.aborted).toBe(true);
  });
});

describe('initial outcome handoff', () => {
  it('reads the outcome a host published on the session scope and nothing otherwise', async () => {
    const scope = await PoServerScope.open('session');
    try {
      expect(readInitialProfileOutcome(scope)).toBeUndefined();
      const outcome: InitialProfileOutcome = { intent: named('ada'), resolvedProfile: 'ada' };
      await scope.bind(PROFILE_INITIAL_OUTCOME_CONTRACT, outcome);

      expect(readInitialProfileOutcome(scope)).toBe(outcome);
    } finally {
      await scope.dispose();
    }
  });

  it('words each warning with names only', () => {
    const missing = profileWarningText({ code: 'missing', requested: 'ghost' });
    const timeout = profileWarningText({ code: 'timeout', requested: 'ada' });
    const failed = profileWarningText({ code: 'source-failed' });
    const invalid = profileWarningText({ code: 'invalid-default', requested: 'ghost' });

    expect(missing).toContain('"ghost"');
    expect(timeout).toContain('"ada"');
    expect(timeout).toContain('10 seconds');
    expect(failed).toContain('default');
    expect(invalid).toContain('"ghost"');
    for (const text of [missing, timeout, failed, invalid]) expect(text).toContain('without a profile');
  });
});

it('resolves a published name while another provider is still fetching', async () => {
  const sources = createProfileSources();
  const slow = source();
  const fast = source();
  const pending = Promise.withResolvers<void>();
  slow.ready.mockReturnValue(pending.promise);
  fast.ready.mockImplementation(async () => fast.publish(['ada']));
  sources.register('slow', slow.hooks);
  sources.register('fast', fast.hooks);
  try {
    const result = await resolveInitialProfile([], sources, {
      intent: named('ada'),
      scope: workspace,
      signal: new AbortController().signal,
      invocation,
    });
    expect(result.resolvedProfile).toBe('ada');
    expect(slow.ready).toHaveBeenCalledOnce();
  } finally {
    pending.resolve();
  }
});
