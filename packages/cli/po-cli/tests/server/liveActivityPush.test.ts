import type { HeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { SESSION_FINISHED_COOLDOWN_MS } from '@agimon-ai/po-notification';
import type { RemoteRuntime } from '@agimon-ai/po-remote';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { subscribeLiveActivityPush } from '../../src/builders/server/liveActivityPush';

type Session = ReturnType<HeadlessHub['snapshot']>[number];
type Owner = ReturnType<RemoteRuntime['remote']['listLiveActivityRegistrations']>[number];
type State = Awaited<ReturnType<NonNullable<HeadlessHub['sessionService']['readExecutionState']>>>;
const idle = (): State => ({ isIdle: true, hasPendingMessages: false, backgroundWork: { items: [], errors: [] } });
const registration = (): Owner => ({
  notificationId: 'phone',
  registration: {
    platform: 'ios',
    activityId: 'activity',
    sessionId: 'a',
    token: 'abcd',
    environment: 'development',
    startedAt: Date.now(),
    expiresAt: Date.now() + 8 * 60 * 60 * 1000,
    presentation: {
      nameFallback: '会话',
      initials: 'A',
      approvalLabel: '{count} approvals',
      labels: {
        working: 'Working',
        question: 'Question',
        approval: 'Approval',
        finished: 'Finished',
        stale: 'Stale',
        unavailable: 'Unavailable',
      },
      themes: {
        light: { hi: '', dim: '', panel: '', green: '', magenta: '', tint: '' },
        dark: { hi: '', dim: '', panel: '', green: '', magenta: '', tint: '' },
      },
      spacing: 4,
    },
  },
});
function fixture(patch: Partial<Session> = {}, enroll = true) {
  let sessions: Session[] = [
    {
      id: 'a',
      name: 'Session',
      cwd: '/',
      createdAt: '',
      phase: 'turn',
      backgroundWorkActive: false,
      host: {} as Session['host'],
      ...patch,
    },
  ];
  let owners = enroll ? [registration()] : [];
  let reachable = true;
  let on = true;
  let listener: Parameters<HeadlessHub['onEvent']>[0] = () => {};
  const readExecutionState = vi.fn(async (): Promise<State> => idle());
  const clear = vi.fn(async (id: string, activityId: string, token: string) => {
    const before = owners.length;
    owners = owners.filter(
      (owner) =>
        owner.notificationId !== id ||
        owner.registration.activityId !== activityId ||
        owner.registration.token !== token,
    );
    return before !== owners.length;
  });
  const sendLiveActivity = vi.fn(
    async (..._args: Parameters<Parameters<typeof subscribeLiveActivityPush>[2]['sendLiveActivity']>) => ({
      invalid: false,
    }),
  );
  const notice = vi.fn();
  const subscriber = subscribeLiveActivityPush(
    {
      snapshot: () => sessions,
      onEvent: (next) => {
        listener = next;
        return vi.fn();
      },
      sessionService: { readExecutionState, create: vi.fn(), close: vi.fn(), isLive: vi.fn(() => true) },
    },
    {
      state: () => ({ status: on ? 'on' : 'off' }) as ReturnType<RemoteRuntime['remote']['state']>,
      listLiveActivityRegistrations: () => owners,
      clearLiveActivityRegistration: clear,
    },
    { sendLiveActivity },
    notice,
    () => reachable,
  );
  return {
    ...subscriber,
    sendLiveActivity,
    readExecutionState,
    clear,
    notice,
    owners: () => owners,
    setOwners(next: Owner[]) {
      owners = next;
      subscriber.enrolled();
    },
    upsert(extra: Partial<Session>) {
      sessions = [{ ...sessions[0]!, ...extra }];
      listener({ kind: 'upsert', session: sessions[0]! });
    },
    remove() {
      sessions = [];
      listener({ kind: 'removed', sessionId: 'a' });
    },
    revoke() {
      reachable = false;
      subscriber.enrolled();
    },
    off() {
      on = false;
    },
    on() {
      on = true;
      subscriber.enrolled();
    },
    props: () => sendLiveActivity.mock.calls.at(-1)?.[1].contentState.props,
    payload: () => sendLiveActivity.mock.calls.at(-1)?.[1],
  };
}
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('authoritative Live Activity push', () => {
  it('reconciles on host restart, renders authoritative approval while working, and ignores unrelated upserts', async () => {
    const f = fixture({ pendingApprovalCount: 3, name: '' });
    await flush();
    expect(f.props()).toMatchObject({
      name: '会话',
      status: 'approval',
      approvalCount: 3,
      approvalLabel: '3 approvals',
    });
    expect(f.payload()?.contentState.name).toBe('SessionActivity');
    f.upsert({ git: { branch: 'main', dirty: true } });
    await flush();
    expect(f.sendLiveActivity).toHaveBeenCalledOnce();
    f.upsert({ pendingApprovalCount: 1 });
    await flush();
    expect(f.props()?.approvalLabel).toBe('1 approvals');
    f.stop();
  });

  it('finishes during enrollment using a verified host read and retains the final card for 15 minutes', async () => {
    const f = fixture({ phase: 'idle' }, false);
    f.setOwners([registration()]);
    await flush();
    expect(f.readExecutionState).toHaveBeenCalledOnce();
    expect(f.props()?.status).toBe('finished');
    expect(f.payload()).toMatchObject({ event: 'end', dismissalDate: Math.floor(Date.now() / 1000) + 900 });
    expect(f.clear).toHaveBeenCalledWith('phone', 'activity', 'abcd');
    f.stop();
  });

  it('serializes and coalesces a quick question then answer with strictly increasing timestamps', async () => {
    const f = fixture();
    await flush();
    let release!: (result: { invalid: boolean }) => void;
    f.sendLiveActivity.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    f.upsert({ awaitingInput: true });
    f.upsert({ awaitingInput: false });
    expect(f.sendLiveActivity).toHaveBeenCalledTimes(2);
    release({ invalid: false });
    await flush();
    expect(f.props()?.status).toBe('working');
    const times = f.sendLiveActivity.mock.calls.map(([, payload]) => payload.timestamp);
    expect(times).toEqual([times[0], times[0]! + 1, times[0]! + 2]);
    f.stop();
  });

  it.each(['queued', 'successor', 'background'] as const)(
    'never finishes with %s work after settling',
    async (mode) => {
      const f = fixture();
      await flush();
      f.readExecutionState.mockResolvedValue(
        mode === 'queued'
          ? { ...idle(), hasPendingMessages: true }
          : mode === 'successor'
            ? { ...idle(), isIdle: false }
            : {
                ...idle(),
                backgroundWork: { items: [{ id: 'w', sessionId: 'a', provider: 'team-direct-runs' }], errors: [] },
              },
      );
      f.upsert({ phase: 'idle' });
      await vi.advanceTimersByTimeAsync(SESSION_FINISHED_COOLDOWN_MS);
      expect(f.props()?.status).toBe('working');
      expect(f.clear).not.toHaveBeenCalled();
      f.stop();
    },
  );

  it.each([undefined, null] as const)(
    'treats backgroundWorkActive=%s as unavailable, never finished',
    async (backgroundWorkActive) => {
      const f = fixture({ phase: 'idle', backgroundWorkActive });
      await flush();
      expect(f.props()?.status).toBe('unavailable');
      expect(f.readExecutionState).not.toHaveBeenCalled();
      expect(f.clear).not.toHaveBeenCalled();
      f.stop();
    },
  );

  it('unknown execution state never proves completion', async () => {
    const f = fixture({}, false);
    f.upsert({ phase: 'idle' });
    f.readExecutionState.mockResolvedValue({ isIdle: true, hasPendingMessages: false });
    f.setOwners([registration()]);
    await vi.advanceTimersByTimeAsync(SESSION_FINISHED_COOLDOWN_MS);
    expect(f.props()?.status).toBe('unavailable');
    expect(f.clear).not.toHaveBeenCalled();
    f.stop();
  });

  it('drops an obsolete completion read when a successor starts', async () => {
    const f = fixture({ phase: 'idle' }, false);
    let resolve!: (state: State) => void;
    f.readExecutionState.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    f.setOwners([registration()]);
    f.upsert({ phase: 'turn', backgroundWorkActive: true });
    resolve(idle());
    await flush();
    expect(f.props()?.status).toBe('working');
    expect(f.sendLiveActivity.mock.calls.some(([, payload]) => payload.event === 'end')).toBe(false);
    f.stop();
  });

  it('invalid old-token cleanup cannot delete a rotated registration', async () => {
    const f = fixture({}, false);
    let release!: (result: { invalid: boolean }) => void;
    f.sendLiveActivity.mockImplementationOnce(
      () =>
        new Promise((done) => {
          release = done;
        }),
    );
    f.setOwners([registration()]);
    const replacement = registration();
    replacement.registration.token = 'beef';
    f.setOwners([replacement]);
    release({ invalid: true });
    await flush();
    expect(f.clear).toHaveBeenCalledWith('phone', 'activity', 'abcd');
    expect(f.owners()).toEqual([replacement]);
    expect(f.sendLiveActivity.mock.calls.at(-1)?.[0].activityToken).toBe('beef');
    f.stop();
  });

  it.each(['revoked', 'removed', 'expired'] as const)('ends immediately and clears when %s', async (mode) => {
    const f = fixture();
    await flush();
    if (mode === 'revoked') f.revoke();
    if (mode === 'removed') f.remove();
    if (mode === 'expired') {
      const owner = registration();
      owner.registration.expiresAt = Date.now();
      f.setOwners([owner]);
    }
    await flush();
    expect(f.payload()).toMatchObject({ event: 'end', dismissalDate: Math.floor(Date.now() / 1000) });
    expect(f.clear).toHaveBeenCalledWith('phone', 'activity', 'abcd');
    f.stop();
  });

  it('ends at expiry without waiting for a refresh or hub event', async () => {
    const f = fixture({}, false);
    const owner = registration();
    owner.registration.expiresAt = Date.now() + 1000;
    f.setOwners([owner]);
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.payload()).toMatchObject({ event: 'end', dismissalDate: Math.floor(Date.now() / 1000) });
    expect(f.owners()).toEqual([]);
    f.stop();
  });

  it('keeps idle sessions with authoritative owned work working, even with an idle execution reader', async () => {
    const f = fixture({ phase: 'idle', backgroundWorkActive: true });
    await flush();
    expect(f.props()?.status).toBe('working');
    expect(f.readExecutionState).not.toHaveBeenCalled();
    expect(f.clear).not.toHaveBeenCalled();
    f.stop();
  });

  it('a failed execution read sends unavailable, never finished', async () => {
    const f = fixture({ phase: 'idle' }, false);
    f.readExecutionState.mockRejectedValue(new Error('private reader failure'));
    f.setOwners([registration()]);
    await flush();
    expect(f.props()?.status).toBe('unavailable');
    expect(f.notice).toHaveBeenCalledWith('Live Activity completion check unavailable.');
    expect(f.clear).not.toHaveBeenCalled();
    f.stop();
  });

  it('uses a one-hour stale date and only sparse 15-minute nonterminal refreshes, skipping remote off', async () => {
    const f = fixture();
    await flush();
    expect(f.payload()).toMatchObject({ event: 'update', staleDate: Math.floor(Date.now() / 1000) + 3600 });
    await vi.advanceTimersByTimeAsync(14 * 60 * 1000);
    expect(f.sendLiveActivity).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(f.sendLiveActivity).toHaveBeenCalledTimes(2);
    f.off();
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(f.sendLiveActivity).toHaveBeenCalledTimes(2);
    f.on();
    await flush();
    expect(f.sendLiveActivity).toHaveBeenCalledTimes(3);
    f.stop();
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(f.sendLiveActivity).toHaveBeenCalledTimes(3);
  });
});
