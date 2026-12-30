import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { Cause, Clock, Effect, Exit, Tracer, type Context } from 'effect';
import { Base64 } from 'effect/encoding';
import { describe, expect, it, vi } from 'vitest';

import { DISMISS_IDENTITIES_EVENT } from '../../../src/constants/poBrowse';
import {
  createBrowseCloseMethod,
  createBrowseFrameMethod,
  createBrowseInteractMethod,
  createBrowseRelaunchMethod,
  createBrowseSleepMethod,
  createBrowseSnapshotMethod,
} from '../../../src/extensions/workspaces/sessions/(backend)/method/_lib/browse-methods.server';
import type { DaemonClient, SessionViewFrameResult } from '../../../src/services/daemonClient';
import { NO_SCREEN_MESSAGE } from '../../../src/services/identityControls';
import { createHostFs, hostPaths } from '../../fixtures/hostPaths';

vi.mock(import('effect/encoding'), async (original) => {
  const actual = await original();
  return { ...actual, Base64: { ...actual.Base64, encode: vi.fn(actual.Base64.encode) } };
});

type Invocation = Context.Service.Shape<typeof PoInvocation>;

type Handler = (input: Record<string, unknown>, caller: object) => Promise<unknown>;

/** Captures the handler a method registers; the handler reads its own host's context. */
function register(method: { register: (host: PoServerHostService) => unknown }): Handler {
  let handler: Handler | undefined;
  method.register({
    registerMethod: (_definition: unknown, next: Handler) => {
      handler = next;
      return { dispose: () => undefined };
    },
  } as unknown as PoServerHostService);
  return handler!;
}

const client = (result: SessionViewFrameResult): DaemonClient => ({
  contained: false,
  listBrowsers: vi.fn(),
  fetchFrame: vi.fn(async () => result),
  closePage: vi.fn(async (_owner: string, pageId: string) => pageId !== 'gone'),
  interact: vi.fn(async () => ({ state: 'ok' }) as const),
});

describe('browse session methods', () => {
  it('fetches a frame as po-<sessionId> and returns a data URL', async () => {
    const daemon = client({ state: 'ok', bytes: new Uint8Array([1, 2, 3]), contentType: 'image/jpeg' });
    const frame = register(createBrowseFrameMethod({ context: { sessionId: 's1', cwd: '/repo' } } as never, daemon));
    expect(await frame({ tabId: 'page-7', since: 3 }, {})).toEqual({ state: 'ok', src: 'data:image/jpeg;base64,AQID' });
    expect(daemon.fetchFrame).toHaveBeenCalledWith('po-s1', 'page-7', 'jpeg', 3, undefined);
  });

  it('encodes shared JPEG bytes once but still fetches and authorizes every read', async () => {
    const host = { context: { sessionId: 's1', cwd: '/repo' } } as never;
    const bytes = Buffer.from([1, 2, 3]);
    const encode = vi.mocked(Base64.encode).mockClear();
    const jpeg = { state: 'ok', contentType: 'image/jpeg', bytes, seq: 3 } as const;
    let owner = 'po-s1';
    let suppressed = false;
    const daemon = client(jpeg);
    vi.mocked(daemon.fetchFrame).mockImplementation(async (requestOwner, _tabId, _format, since) => {
      if (requestOwner !== owner) return { state: 'closed' };
      if (suppressed) return { state: 'error' };
      return since === jpeg.seq ? { state: 'unchanged', seq: jpeg.seq } : jpeg;
    });
    const frame = register(createBrowseFrameMethod(host, daemon));
    const read = (since?: number) => frame({ tabId: 'page-7', since }, { owner: 'po-other' });
    const response = { state: 'ok', src: 'data:image/jpeg;base64,AQID', seq: 3 };
    expect(await Promise.all([read(), read(2), read()])).toEqual([response, response, response]);
    expect(await read(3)).toEqual({ state: 'unchanged', seq: 3 });
    owner = 'po-other';
    expect(await read()).toEqual({ state: 'closed' });
    owner = 'po-s1';
    suppressed = true;
    expect(await read()).toEqual({ state: 'error' });
    expect(daemon.fetchFrame).toHaveBeenCalledTimes(6);
    expect(encode).toHaveBeenCalledExactlyOnceWith(bytes);
    encode.mockRestore();

    vi.mocked(daemon.fetchFrame).mockResolvedValueOnce({ ...jpeg, bytes: new Uint8Array([4]) });
    expect(await read()).toEqual({ ...response, src: 'data:image/jpeg;base64,BA==' });
    vi.mocked(daemon.fetchFrame).mockResolvedValueOnce({ ...jpeg, contentType: 'image/jpg' });
    expect(await read()).toEqual({ ...response, src: 'data:image/jpg;base64,AQID' });
  });

  it('refuses to run outside a session host', async () => {
    const daemon = client({ state: 'closed' });
    const frame = register(createBrowseFrameMethod({ context: {} } as never, daemon));
    await expect(frame({ tabId: 'page-1' }, {})).rejects.toThrow(/session host/);
    const interact = register(createBrowseInteractMethod({ context: {} } as never, daemon));
    await expect(interact({ tabId: 'page-1', action: { kind: 'reload' } }, {})).rejects.toThrow(/session host/);
    expect(daemon.interact).not.toHaveBeenCalled();
  });

  it('sends the person input as po-<sessionId>, never a caller-chosen owner', async () => {
    const daemon = client({ state: 'closed' });
    const interact = register(
      createBrowseInteractMethod({ context: { sessionId: 's1', cwd: '/repo' } } as never, daemon),
    );
    const action = { kind: 'click', x: 0.5, y: 0.5 };
    expect(await interact({ tabId: 'page-7', action }, { owner: 'po-other' })).toEqual({ state: 'ok' });
    expect(daemon.interact).toHaveBeenCalledWith('po-s1', 'page-7', action, undefined);
  });
  it('writes a snapshot under the session cwd and maps failures to plain words', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'po-browse-method-'));
    try {
      const daemon = client({ state: 'ok', bytes: new Uint8Array([9]), contentType: 'image/png' });
      const host = { context: { sessionId: 's1', cwd } } as never;
      const fs = createHostFs(cwd);
      const snapshot = register(createBrowseSnapshotMethod(fs, hostPaths, host, daemon));
      const result = (await snapshot({ tabId: 'page-1', identity: 'work', host: 'a.test' }, {})) as {
        ok: true;
        path: string;
      };
      expect(result.ok).toBe(true);
      expect(await readFile(join(cwd, result.path))).toEqual(Buffer.from([9]));
      expect(daemon.fetchFrame).toHaveBeenCalledWith('po-s1', 'page-1', 'png');

      vi.mocked(daemon.fetchFrame).mockResolvedValueOnce({
        state: 'ok',
        bytes: new Uint8Array([8]),
        contentType: 'image/png',
      });
      const refreshed = (await snapshot({ tabId: 'page-1', identity: 'work', host: 'a.test' }, {})) as typeof result;
      expect(refreshed.ok).toBe(true);
      expect(await readFile(join(cwd, refreshed.path))).toEqual(Buffer.from([8]));
      expect(daemon.fetchFrame).toHaveBeenCalledTimes(2);

      const toArtifacts = register(createBrowseSnapshotMethod(fs, hostPaths, host, daemon, async () => cwd));
      expect(await toArtifacts({ tabId: 'page-1', identity: 'work', host: 'a.test' }, {})).toMatchObject({
        ok: true,
        path: expect.stringMatching(/^artifact:screenshots\/snapshot-.*-a-test\.png$/),
      });

      const closed = register(createBrowseSnapshotMethod(fs, hostPaths, host, client({ state: 'closed' })));
      expect(await closed({ tabId: 'page-1', identity: 'work', host: 'a' }, {})).toEqual({
        ok: false,
        message: 'This tab has closed.',
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('closes tabs as po-<sessionId>, counts the ones that closed, then dismisses identities', async () => {
    const daemon = client({ state: 'closed' });
    const publish = vi.fn();
    const context = { sessionId: 's1', cwd: '/repo', directEvents: { publish } };
    const close = register(createBrowseCloseMethod({ context } as never, daemon));
    expect(await close({ tabIds: ['page-1', 'gone', 'page-2'] }, {})).toEqual({ closed: 2 });
    expect(daemon.closePage).toHaveBeenCalledWith('po-s1', 'page-1');
    expect(daemon.closePage).toHaveBeenCalledTimes(3);
    expect(publish).not.toHaveBeenCalled();

    expect(await close({ tabIds: [], identityIds: ['work'] }, {})).toEqual({ closed: 0 });
    expect(publish).toHaveBeenCalledExactlyOnceWith(DISMISS_IDENTITIES_EVENT, 's1', ['work']);
  });
});

it('scopes profile controls to a session and exposes only safe failure messages', async () => {
  const host = { context: { sessionId: 's1', cwd: '/repo' } } as never;
  const controls = { sleep: vi.fn(async () => {}), relaunch: vi.fn(async () => {}) };
  const sleep = register(createBrowseSleepMethod(host, controls));
  const relaunch = register(createBrowseRelaunchMethod(host, controls));
  const input = { profileName: 'work', headless: false, urls: ['https://mail.test/'] };
  expect(await sleep({ profileName: 'work' }, {})).toEqual({ ok: true });
  expect(controls.sleep).toHaveBeenCalledExactlyOnceWith('work', expect.any(AbortSignal));

  controls.relaunch.mockRejectedValueOnce(new Error(NO_SCREEN_MESSAGE));
  expect(await relaunch(input, {})).toEqual({ ok: false, message: NO_SCREEN_MESSAGE });
  expect(controls.relaunch).toHaveBeenCalledExactlyOnceWith('work', false, input.urls, expect.any(AbortSignal));

  controls.relaunch.mockRejectedValueOnce(new Error('Cannot open /private/profile'));
  expect(await relaunch(input, {})).toEqual({ ok: false, message: 'Po could not reopen this browser.' });
  const unbound = register(createBrowseSleepMethod(host, undefined));
  await expect(Promise.resolve().then(() => unbound({ profileName: 'work' }, {}))).rejects.toThrow(/session host/);
});

describe('traced identity methods', () => {
  const host = { context: { sessionId: 's1', cwd: '/repo' } } as never;
  const input = { profileName: 'private-profile', headless: false, urls: ['https://private.test/'] };
  const sleepFallback = { ok: false, message: 'Po could not put this browser to sleep.' };
  const relaunchFallback = { ok: false, message: 'Po could not reopen this browser.' };

  function traceIdentity() {
    let now = 0n;
    const span = vi.fn(Tracer.nativeTracer.span.bind(Tracer.nativeTracer));
    const tracer = Tracer.make({ span });
    const nanos = () => now;
    const millis = () => Number(now / 1_000_000n);
    const clock: Clock.Clock = {
      currentTimeNanosUnsafe: nanos,
      currentTimeNanos: Effect.sync(nanos),
      currentTimeMillisUnsafe: millis,
      currentTimeMillis: Effect.sync(millis),
      monotonicTimeNanosUnsafe: nanos,
      monotonicTimeNanos: Effect.sync(nanos),
      sleep: (duration) => Effect.runSync(Clock.Clock).sleep(duration),
    };
    const invocation: Invocation = {
      runExit: (program, options) =>
        Effect.runPromiseExit(
          program.pipe(Effect.withTracer(tracer), Effect.provideService(Clock.Clock, clock)),
          options,
        ),
    };
    return {
      span,
      invocation,
      advance: (ns: bigint) => {
        now += ns;
      },
    };
  }

  it.each(['sleep', 'relaunch'] as const)('spans the full asynchronous %s operation', async (operation) => {
    const { span, invocation, advance } = traceIdentity();
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const work = vi.fn(() => held);
    const controls = { sleep: work, relaunch: work };
    const method = operation === 'sleep' ? createBrowseSleepMethod : createBrowseRelaunchMethod;
    const pending = register(method(host, controls, invocation))(input, {});
    expect(work).toHaveBeenCalledOnce();
    const recorded = span.mock.results[0]!.value;
    expect(recorded.name).toBe('po_browse.identity_control');
    expect(recorded.status._tag).toBe('Started');
    advance(25_000_000n);
    finish();
    expect(await pending).toEqual({ ok: true });
    expect(recorded.status).toMatchObject({ _tag: 'Ended', startTime: 0n, endTime: 25_000_000n });
    expect(Object.fromEntries(recorded.attributes)).toEqual({ 'browse.operation': operation, 'browse.ok': true });
  });

  it('sanitizes failed work before the span ends and preserves allowlisted replies', async () => {
    const { span, invocation } = traceIdentity();
    const raw = new Error('private driver URL', { cause: new Error('private proxy credential') });
    const relaunchWork = vi.fn().mockRejectedValueOnce(raw).mockRejectedValueOnce(new Error(NO_SCREEN_MESSAGE));
    const relaunch = register(createBrowseRelaunchMethod(host, { sleep: vi.fn(), relaunch: relaunchWork }, invocation));
    expect(await relaunch(input, {})).toEqual(relaunchFallback);
    const recorded = span.mock.results[0]!.value;
    expect(Object.fromEntries(recorded.attributes)).toEqual({ 'browse.operation': 'relaunch', 'browse.ok': false });
    const status = recorded.status;
    if (status._tag !== 'Ended' || Exit.isSuccess(status.exit)) throw new Error('Expected a failed span');
    const [reason] = status.exit.cause.reasons;
    if (!reason || !Cause.isFailReason(reason)) throw new Error('Expected one typed failure');
    expect(status.exit.cause.reasons).toHaveLength(1);
    expect(reason.error).toMatchObject({ _tag: 'IdentityControlFailure', message: relaunchFallback.message });
    expect(reason.error).not.toHaveProperty('cause');
    expect(reason.error).toHaveProperty('stack', undefined);
    expect(Cause.pretty(status.exit.cause)).not.toContain('private');
    expect(await relaunch(input, {})).toEqual({ ok: false, message: NO_SCREEN_MESSAGE });
  });

  it('does not expose allowlisted messages from mixed causes or unexpected defects', async () => {
    const controls = { sleep: vi.fn(), relaunch: vi.fn().mockRejectedValue(new Error(NO_SCREEN_MESSAGE)) };
    const invocation: Invocation = {
      runExit: async (program) => {
        const exit = await Effect.runPromiseExit(program);
        if (Exit.isSuccess(exit)) throw new Error('Expected failed work');
        return Exit.failCause(Cause.combine(exit.cause, Cause.die(new Error('private driver defect'))));
      },
    };
    expect(await register(createBrowseRelaunchMethod(host, controls, invocation))(input, {})).toEqual(relaunchFallback);
    const defect: Invocation = { runExit: async () => Exit.die(new Error(NO_SCREEN_MESSAGE)) };
    expect(await register(createBrowseRelaunchMethod(host, controls, defect))(input, {})).toEqual(relaunchFallback);
  });

  it.each(['caller', 'timeout'] as const)(
    'forwards %s abort to identity work without leaking its reason',
    async (source) => {
      const caller = new AbortController();
      vi.useFakeTimers();
      try {
        const { span, invocation } = traceIdentity();
        const work = vi.fn(
          (_profile: string, signal: AbortSignal) =>
            new Promise<void>((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            }),
        );
        const sleep = register(createBrowseSleepMethod(host, { sleep: work, relaunch: vi.fn() }, invocation));
        const pending = sleep(input, { signal: caller.signal });
        if (source === 'caller') caller.abort(new Error('private abort reason'));
        else {
          await vi.advanceTimersByTimeAsync(59_999);
          expect(work.mock.calls[0]?.[1].aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
        }
        expect(await pending).toEqual(sleepFallback);
        expect(work.mock.calls[0]?.[1].aborted).toBe(true);
        const recorded = span.mock.results[0]!.value;
        expect(Object.fromEntries(recorded.attributes)).toEqual({ 'browse.operation': 'sleep', 'browse.ok': false });
        const status = recorded.status;
        if (status._tag !== 'Ended' || Exit.isSuccess(status.exit)) throw new Error('Expected a failed span');
        expect(Cause.hasInterrupts(status.exit.cause)).toBe(source === 'caller');
        expect(Cause.pretty(status.exit.cause)).not.toContain('private abort reason');
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

it('passes through an unchanged frame and includes the sequence on a refreshed frame', async () => {
  const host = { context: { sessionId: 's1', cwd: '/repo' } } as never;
  const unchanged = register(createBrowseFrameMethod(host, client({ state: 'unchanged', seq: 3 })));
  expect(await unchanged({ tabId: 'page-1', since: 3 }, {})).toEqual({ state: 'unchanged', seq: 3 });
  const refreshed = register(
    createBrowseFrameMethod(
      host,
      client({ state: 'ok', bytes: new Uint8Array([1]), contentType: 'image/jpeg', seq: 4 }),
    ),
  );
  expect(await refreshed({ tabId: 'page-1', since: 3 }, {})).toEqual({
    state: 'ok',
    src: 'data:image/jpeg;base64,AQ==',
    seq: 4,
  });
});

it('returns plain-language snapshot errors without leaking filesystem details', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'po-browse-method-'));
  try {
    const host = { context: { sessionId: 's1', cwd: join(cwd, 'not-a-directory') } } as never;
    const input = { tabId: 'page-1', identity: 'work', host: 'mail.test' };
    const fs = createHostFs(cwd);
    const timeout = register(createBrowseSnapshotMethod(fs, hostPaths, host, client({ state: 'timeout' })));
    expect(await timeout(input, {})).toEqual({ ok: false, message: 'The browser did not answer in time. Try again.' });
    const unchanged = register(createBrowseSnapshotMethod(fs, hostPaths, host, client({ state: 'unchanged', seq: 3 })));
    expect(await unchanged(input, {})).toEqual({ ok: false, message: 'Po could not capture this tab.' });
    await writeFile(join(cwd, 'not-a-directory'), 'file');
    const cannotSave = register(
      createBrowseSnapshotMethod(
        fs,
        hostPaths,
        host,
        client({ state: 'ok', bytes: new Uint8Array([1]), contentType: 'image/png' }),
      ),
    );
    expect(await cannotSave(input, {})).toEqual({ ok: false, message: 'Po could not save the snapshot.' });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
