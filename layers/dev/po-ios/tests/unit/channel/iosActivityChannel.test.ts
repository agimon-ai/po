import type { PoHubChannelHost, PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import { Effect, Logger } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createIosActivityChannel } from '../../../src/extensions/workspaces/sessions/(backend)/channel/_lib/ios-activity.server';
import type { IosActivityReader } from '../../../src/services/iosActivity/type';
import { iosActivityChannel, iosActivityReaderEvent, type IosActivityPayload } from '../../../src/types/iosUi';

const scope = (sessionId: string) => ({ sessionId, cwd: '/repo' }) as PoHubSessionScope;
const payload = (id: string): IosActivityPayload => ({
  supported: true,
  devices: [
    { id, name: id, kind: 'simulator', detail: 'Booted', state: 'owned', leaseId: `lease-${id}`, capture: 'available' },
  ],
});

function deferred() {
  let resolve!: (value: IosActivityPayload) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<IosActivityPayload>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function setup(warning = vi.fn(), replay?: IosActivityReader) {
  const listeners = new Map<string, (value: unknown) => void>();
  const unsubscribe = vi.fn();
  const subscribe = vi.fn((type: string, sessionId: string, listener: (value: unknown) => void) => {
    const key = `${type}:${sessionId}`;
    listeners.set(key, listener);
    if (replay) listener(replay);
    return () => {
      unsubscribe(sessionId);
      listeners.delete(key);
    };
  });
  const publish = vi.fn();
  const onNotice = vi.fn();
  const host = { publish, onNotice, directEvents: { subscribe } } as unknown as PoHubChannelHost;
  const pending = new Set<Promise<unknown>>();
  const loggers = new Set([Logger.make(({ message }) => warning(message))]);
  const channel = createIosActivityChannel(
    {
      runExit: (program, options) =>
        Effect.runPromiseExit(Effect.provideService(program, Logger.CurrentLoggers, loggers), options),
    },
    pending,
    2000,
  );
  const source = channel.start(host);
  return {
    source,
    pending,
    channel,
    publish,
    onNotice,
    subscribe,
    unsubscribe,
    send(sessionId: string, reader: IosActivityReader | undefined) {
      listeners.get(`${iosActivityReaderEvent}:${sessionId}`)!(reader);
    },
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('iOS Activity metadata channel boundaries', () => {
  it('subscribes per session with replay, publishes only changes, and never requests frames', async () => {
    const { source, channel, publish, subscribe, send } = setup();
    expect(channel.frameType).toBe(iosActivityChannel);
    source.sessionAdded!(scope('s1'));
    source.sessionAdded!(scope('s1'));
    source.sessionAdded!(scope('s2'));
    source.viewerChanged!(scope('s1'), true);
    source.viewerChanged!(scope('s2'), true);
    expect(subscribe).toHaveBeenCalledTimes(2);
    expect(subscribe).toHaveBeenCalledWith(iosActivityReaderEvent, 's1', expect.any(Function), { replayLatest: true });
    await vi.advanceTimersByTimeAsync(4000);
    expect(publish).not.toHaveBeenCalled();
    expect(source.payloadFor(scope('s1'))).toMatchObject({ supported: false, devices: [] });
    const first = { read: vi.fn(async () => payload('a')), frame: vi.fn() };
    const second = { read: vi.fn(async () => payload('b')), frame: vi.fn() };
    send('s1', first);
    send('s2', second);
    await vi.advanceTimersByTimeAsync(0);
    expect(publish.mock.calls).toEqual([
      ['s1', payload('a')],
      ['s2', payload('b')],
    ]);
    expect(source.payloadFor(scope('s1'))).toEqual(payload('a'));
    expect(source.payloadFor(scope('s2'))).toEqual(payload('b'));
    await vi.advanceTimersByTimeAsync(4000);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(first.frame).not.toHaveBeenCalled();
    expect(second.frame).not.toHaveBeenCalled();
    source.close();
  });

  it('owns the first inventory read when a viewer precedes synchronous reader replay', async () => {
    const read = vi.fn<IosActivityReader['read']>().mockResolvedValue(payload('ready'));
    const { source, pending } = setup(vi.fn(), { read });
    source.viewerChanged!(scope('s1'), true);
    source.sessionAdded!(scope('s1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledOnce();
    const signal = read.mock.calls[0]![0];
    expect(signal?.aborted).toBe(false);
    source.viewerChanged!(scope('s1'), false);
    expect(signal?.aborted).toBe(true);
    await Promise.all(pending);
    source.close();
  });

  it('withdraws only the current reader and rejects retired replay', async () => {
    const { source, send, publish } = setup();
    source.sessionAdded!(scope('s1'));
    source.viewerChanged!(scope('s1'), true);
    const old = new AbortController();
    const current = new AbortController();
    const reader = { retirement: current.signal, read: vi.fn(async () => payload('new')) };
    send('s1', { ...reader, retirement: old.signal });
    await vi.advanceTimersByTimeAsync(0);
    send('s1', reader);
    old.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(source.payloadFor(scope('s1'))).toEqual(payload('new'));
    current.abort();
    expect(publish).toHaveBeenLastCalledWith('s1', expect.objectContaining({ supported: false }));
    reader.read.mockClear();
    send('s1', reader);
    await vi.advanceTimersByTimeAsync(2000);
    expect(reader.read).not.toHaveBeenCalled();
    source.close();
  });

  it('does not overlap polls and discards a replaced reader’s in-flight result', async () => {
    const { source, publish, send } = setup();
    const oldResult = deferred();
    const oldReader = { read: vi.fn(() => oldResult.promise) };
    const newReader = { read: vi.fn(async () => payload('new')) };
    source.sessionAdded!(scope('s1'));
    source.viewerChanged!(scope('s1'), true);
    send('s1', oldReader);
    await vi.advanceTimersByTimeAsync(6000);
    expect(oldReader.read).toHaveBeenCalledTimes(1);
    send('s1', newReader);
    await vi.advanceTimersByTimeAsync(2000);
    expect(newReader.read).not.toHaveBeenCalled();
    oldResult.resolve(payload('old'));
    await vi.advanceTimersByTimeAsync(0);
    expect(publish).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(newReader.read).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledExactlyOnceWith('s1', payload('new'));
    source.close();
  });

  it('publishes and logs once per failure streak without conversation notices', async () => {
    const warning = vi.fn();
    const { source, publish, onNotice, send } = setup(warning);
    const read = vi
      .fn<IosActivityReader['read']>()
      .mockRejectedValue(Object.assign(new Error('/private/secret'), { code: 'EACCES' }));
    const failure = { supported: false, devices: [], error: 'Po could not read this session’s iOS devices.' };
    source.sessionAdded!(scope('s1'));
    source.viewerChanged!(scope('s1'), true);
    send('s1', { read });
    await vi.advanceTimersByTimeAsync(4100);
    expect(read).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledExactlyOnceWith('s1', failure);
    expect(warning).toHaveBeenCalledExactlyOnceWith([
      'iOS Activity could not read the session device inventory.',
      { reason: 'permission-denied' },
    ]);
    read.mockResolvedValueOnce(payload('back'));
    await vi.advanceTimersByTimeAsync(10000);
    expect(publish.mock.calls).toEqual([
      ['s1', failure],
      ['s1', payload('back')],
      ['s1', failure],
    ]);
    expect(warning).toHaveBeenCalledTimes(2);
    expect(onNotice).not.toHaveBeenCalled();
    source.close();
  });

  it('caps retries, cancels the wait on viewer release and resumes immediately', async () => {
    const warning = vi.fn();
    const { source, send, pending } = setup(warning);
    const read = vi.fn<IosActivityReader['read']>().mockRejectedValue({ code: 'secret', message: 'private' });
    source.sessionAdded!(scope('s1'));
    source.viewerChanged!(scope('s1'), true);
    send('s1', { read });
    await vi.advanceTimersByTimeAsync(57999);
    expect(read).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(101);
    expect(read).toHaveBeenCalledTimes(5);
    expect(warning).toHaveBeenCalledExactlyOnceWith([
      'iOS Activity could not read the session device inventory.',
      { reason: 'unknown' },
    ]);
    source.viewerChanged!(scope('s1'), false);
    await Promise.all(pending);
    await vi.advanceTimersByTimeAsync(60000);
    expect(read).toHaveBeenCalledTimes(5);
    read.mockResolvedValue(payload('fresh'));
    source.viewerChanged!(scope('s1'), true);
    await vi.advanceTimersByTimeAsync(0);
    expect(source.payloadFor(scope('s1'))).toEqual(payload('fresh'));
    source.viewerChanged!(scope('s1'), false);
    expect(source.payloadFor(scope('s1'))).toMatchObject({ supported: false, devices: [] });
    source.close();
  });

  it('drops a reader immediately and ignores its late rejection without notices', async () => {
    const { source, publish, onNotice, send } = setup();
    const pending = deferred();
    const reader = { read: vi.fn(() => pending.promise) };
    source.sessionAdded!(scope('s1'));
    source.viewerChanged!(scope('s1'), true);
    send('s1', reader);
    send('s1', undefined);
    expect(source.payloadFor(scope('s1'))).toMatchObject({ supported: false, devices: [] });
    expect(publish).toHaveBeenCalledTimes(1);
    pending.reject(new Error('stale reader'));
    await vi.advanceTimersByTimeAsync(6000);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(onNotice).not.toHaveBeenCalled();
    expect(reader.read).toHaveBeenCalledTimes(1);
    source.close();
  });

  it.each(['remove', 'close'] as const)('unsubscribes and suppresses late reads on %s', async (stop) => {
    const { source, publish, unsubscribe, send } = setup();
    const pending = deferred();
    const reader = { read: vi.fn(() => pending.promise) };
    source.sessionAdded!(scope('s1'));
    source.viewerChanged!(scope('s1'), true);
    send('s1', reader);
    if (stop === 'remove') source.sessionRemoved!('s1');
    else source.close();
    expect(unsubscribe).toHaveBeenCalledExactlyOnceWith('s1');
    expect(source.payloadFor(scope('s1'))).toBeUndefined();
    pending.resolve(payload('late'));
    await vi.advanceTimersByTimeAsync(6000);
    expect(publish).not.toHaveBeenCalled();
    expect(reader.read).toHaveBeenCalledTimes(1);
    source.close();
  });

  it('does not leak a removed session’s pending read into a new session with the same id', async () => {
    const { source, publish, send } = setup();
    const pending = deferred();
    source.sessionAdded!(scope('s1'));
    source.viewerChanged!(scope('s1'), true);
    send('s1', { read: () => pending.promise });
    source.sessionRemoved!('s1');
    source.sessionAdded!(scope('s1'));
    send('s1', { read: async () => payload('replacement') });
    await vi.advanceTimersByTimeAsync(0);
    pending.resolve(payload('removed'));
    await vi.advanceTimersByTimeAsync(0);
    expect(publish).toHaveBeenCalledExactlyOnceWith('s1', payload('replacement'));
    source.close();
  });

  it('produces zero polls without an active viewer and stops immediately on last viewer release', async () => {
    const { source, publish, send, pending } = setup();
    const reader = { read: vi.fn(async () => payload('gated')) };
    source.sessionAdded!(scope('s1'));
    send('s1', reader);
    await vi.advanceTimersByTimeAsync(6000);
    expect(reader.read).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();

    source.viewerChanged!(scope('s1'), true);
    await vi.advanceTimersByTimeAsync(0);
    expect(reader.read).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledExactlyOnceWith('s1', payload('gated'));

    expect(pending.size).toBe(1);
    source.viewerChanged!(scope('s1'), false);
    await Promise.all(pending);
    expect(pending.size).toBe(0);
    await vi.advanceTimersByTimeAsync(6000);
    expect(reader.read).toHaveBeenCalledTimes(1);
    source.close();
  });
});
