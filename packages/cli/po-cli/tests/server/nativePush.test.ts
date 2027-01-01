import { generateKeyPairSync } from 'node:crypto';

import { DEFAULT_AUTO_STOP_DELAYS } from '@agimon-ai/po-autostop';
import { BACKGROUND_RUNNER_DEADLINE_MS, type BackgroundWorkItem } from '@agimon-ai/po-core/backgroundWork';
import type { HeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { createPoNotificationEntryData, PO_NOTIFICATION_ENTRY_TYPE } from '@agimon-ai/po-core/notification';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { settledNotification } from '@agimon-ai/po-notification';
import type { RemoteRuntime } from '@agimon-ai/po-remote';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  loadNativePushCredentials,
  subscribeNativePush,
  type SubscribeNativePushOptions,
} from '../../src/builders/server/nativePush';

const WORKSPACE = '/workspace/project';
const APNS_KEY_ID = 'ABCDEFGHIJ';
const APNS_TEAM_ID = 'KLMNOPQRST';
const COMPLETION_UNAVAILABLE = 'Native push completion check unavailable.';
type Owner = ReturnType<RemoteRuntime['remote']['listNativePushRegistrations']>[number];
type Session = ReturnType<HeadlessHub['snapshot']>[number];
type ExecutionState = Awaited<ReturnType<NonNullable<HeadlessHub['sessionService']['readExecutionState']>>>;
const idle = (extra: Partial<ExecutionState> = {}): ExecutionState => ({
  isIdle: true,
  hasPendingMessages: false,
  backgroundWork: { items: [], errors: [] },
  ...extra,
});
const work = (...items: Omit<BackgroundWorkItem, 'id' | 'sessionId'>[]): Partial<ExecutionState> => ({
  backgroundWork: { items: items.map((item, i) => ({ id: `w${i}`, sessionId: 'a', ...item })), errors: [] },
});
function session(id: string, phase: Session['phase'], extra: Partial<Session> = {}): Session {
  return {
    id,
    phase,
    name: `Name ${id}`,
    cwd: WORKSPACE,
    createdAt: '2026-01-01',
    host: {} as Session['host'],
    ...extra,
  };
}
function fixture(
  seed: Session[] = [],
  reaches?: (notificationId: string, sessionId: string) => boolean,
  lang?: Parameters<typeof subscribeNativePush>[5],
  options: SubscribeNativePushOptions = { readAlerts: () => ({ finished: true }) },
  hubExtras?: Partial<Pick<HeadlessHub, 'hasNotificationDelivery' | 'onNotificationDelivery' | 'hasLiveRecipient'>>,
) {
  let listener: Parameters<HeadlessHub['onEvent']>[0] = () => {};
  const unsubscribe = vi.fn();
  let owners: Owner[] = [{ notificationId: 'a', registration: { platform: 'android', token: 'token' } }];
  let status: 'on' | 'off' = 'on';
  const remote = {
    state: () => ({ status }) as ReturnType<RemoteRuntime['remote']['state']>,
    listNativePushRegistrations: () => owners,
    clearNativePushRegistration: vi.fn(async () => true),
  };
  const sender = {
    send: vi.fn(async (..._args: Parameters<Parameters<typeof subscribeNativePush>[2]['send']>) => ({
      invalid: false,
    })),
    close: vi.fn(),
  };
  const notice = vi.fn();
  const readExecutionState = vi.fn(async (_sessionId: string): Promise<ExecutionState> => idle());
  const sessionService: HeadlessHub['sessionService'] = {
    readExecutionState,
    create: vi.fn(),
    close: vi.fn(),
    isLive: vi.fn(() => true),
  };
  const stop = subscribeNativePush(
    {
      snapshot: () => seed,
      sessionService,
      onEvent: (next) => {
        listener = next;
        return unsubscribe;
      },
      ...hubExtras,
    },
    remote,
    sender,
    notice,
    reaches,
    lang,
    options,
  );
  let dialogs = 0;
  // Each call is a fresh question on a running session, the push path that remains once toasts stay in-app.
  const emit = (sessionId = 'session-a') => {
    listener({ kind: 'upsert', session: session(sessionId, 'turn') });
    listener({
      kind: 'frame',
      sessionId,
      frame: { type: 'extension_ui_request', method: 'input', id: `q${dialogs++}`, message: 'hello' },
    });
  };
  const toast = (sessionId = 'session-a', request: Record<string, unknown> = { body: 'Subagent worker completed' }) =>
    listener({
      kind: 'frame',
      sessionId,
      localization:
        request.localization as import('@agimon-ai/po-core/notification').PoNotificationRequest['localization'],
      frame: {
        type: 'entry_appended',
        entry: {
          customType: PO_NOTIFICATION_ENTRY_TYPE,
          data: createPoNotificationEntryData(request),
        },
      },
    });
  return {
    sender,
    notice,
    readExecutionState,
    sessionService,
    upsert: (id: string, phase: Session['phase'], extra: Partial<Session> = {}) =>
      listener({ kind: 'upsert', session: session(id, phase, extra) }),
    dialog: (id: string, dialogId: unknown, text?: string, extra: Record<string, unknown> = {}) =>
      listener({
        kind: 'frame',
        sessionId: id,
        frame: { type: 'extension_ui_request', method: 'input', id: dialogId, message: text, ...extra },
      }),
    remove: (sessionId: string) => listener({ kind: 'removed', sessionId }),
    on: () => {
      status = 'on';
    },
    remote,
    stop,
    emit,
    toast,
    unsubscribe,
    setOwners: (next: Owner[]) => {
      owners = next;
    },
    off: () => {
      status = 'off';
    },
  };
}
const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
const wait = async (ms: number) => {
  await flush();
  await vi.advanceTimersByTimeAsync(ms);
  await flush();
};
/** Runs out the completion cooldown, the earliest a finished push can go. */
const settle = () => wait(DEFAULT_AUTO_STOP_DELAYS.cooldownMs);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('server native push composition', () => {
  it.each(['policy', 'ack', 'queue', 'language'] as const)('drops a stale idle push waiting on %s', async (stage) => {
    const policy = deferred<undefined>();
    const language = deferred<undefined>();
    const send = deferred<{ invalid: boolean }>();
    const f = fixture(
      [],
      undefined,
      stage === 'language' ? () => language.promise : undefined,
      {
        ...(stage === 'policy' ? { readAlerts: () => policy.promise } : {}),
        ...(stage === 'ack' ? { recipientOf: () => 'person', deferMs: 20 } : {}),
      },
      { hasLiveRecipient: () => true },
    );
    if (stage === 'queue') {
      f.sender.send
        .mockImplementationOnce(() => send.promise)
        .mockImplementationOnce(() => send.promise)
        .mockImplementationOnce(() => send.promise)
        .mockImplementationOnce(() => send.promise);
      for (let i = 0; i < 4; i++) f.emit(`busy-${i}`);
      expect(f.sender.send).toHaveBeenCalledTimes(4);
      f.sender.send.mockClear();
    }
    const idleNotice = (id: string) => {
      f.upsert('a', 'idle', { awaitingInput: true });
      f.toast('a', { body: 'Idle question', attention: true, ref: { kind: 'idle-feedback', id } });
    };
    idleNotice('old');
    f.upsert('a', 'turn');
    f.upsert('a', 'idle', { awaitingInput: true });
    policy.resolve(undefined);
    language.resolve(undefined);
    send.resolve({ invalid: false });
    await wait(20);
    expect(f.sender.send).not.toHaveBeenCalled();
    idleNotice('new');
    await wait(20);
    expect(f.sender.send).toHaveBeenCalledOnce();
    expect(f.sender.send.mock.calls[0]?.[3]?.refId).toBe('new');
    f.stop();
  });
  it('sends one attributed completion, ignoring repeated idle, rename and git refreshes', async () => {
    const f = fixture();
    f.upsert('a', 'turn');
    f.upsert('a', 'idle', { name: 'Latest name' });
    await settle();
    expect(f.sender.send).toHaveBeenCalledExactlyOnceWith(
      { platform: 'android', token: 'token' },
      createPoNotificationEntryData(settledNotification({ cwd: WORKSPACE, sessionName: 'Latest name' })),
      'a',
      { eventKey: 'finished:a:1' },
    );
    f.upsert('a', 'idle');
    f.upsert('a', 'idle', { name: 'Renamed' });
    f.upsert('a', 'idle', { git: { branch: 'main', dirty: false } });
    await settle();
    expect(f.sender.send).toHaveBeenCalledOnce();
    expect(f.readExecutionState).toHaveBeenCalledExactlyOnceWith('a');
    f.stop();
  });

  it('sends no completion once the session is waiting on the person after it settled', async () => {
    const f = fixture();
    f.upsert('a', 'turn');
    f.upsert('a', 'idle');
    // The idle check's verdict lands during the cooldown and the hub marks the session waiting.
    f.upsert('a', 'idle', { awaitingInput: true });
    await settle();
    expect(f.sender.send).not.toHaveBeenCalled();

    f.upsert('a', 'turn');
    f.upsert('a', 'idle');
    await settle();
    expect(f.sender.send).toHaveBeenCalledOnce();
    f.stop();
  });

  it("renders completion and question pushes in each device's language", async () => {
    const t = vi.fn(
      (locale: string | undefined, key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
        locale === 'zh-CN' ? `zh:${key}` : fallback.replace('{name}', String(vars?.name)),
    );
    const f = fixture([], undefined, async () => ({ t }));
    f.setOwners([
      { notificationId: 'a', registration: { platform: 'android', token: 'zh', locale: 'zh-CN' } },
      { notificationId: 'b', registration: { platform: 'android', token: 'en' } },
    ]);
    f.upsert('a', 'turn', { awaitingInput: true });
    f.dialog('a', 'q1');
    await flush();
    f.upsert('a', 'idle');
    await settle();
    const titles = f.sender.send.mock.calls.map(([registration, notification]) => [
      registration.token,
      notification.title,
    ]);
    expect(titles).toEqual([
      ['zh', 'zh:notification.input.title'],
      ['en', 'Input needed'],
      ['zh', 'zh:notification.settled.title'],
      ['en', 'Po finished: Name a'],
    ]);
    expect(f.sender.send.mock.calls[0]![1].body).toBe('zh:notification.question.waiting');
    f.stop();
  });

  it('renders approval pushes per recipient while preserving legacy notice fields', async () => {
    const t = (
      locale: string | undefined,
      key: string,
      fallback: string,
      vars?: Readonly<Record<string, string | number>>,
    ) => (locale === 'zh-CN' ? `zh:${key}:${vars?.source ?? ''}` : fallback.replace('{source}', String(vars?.source)));
    const f = fixture([], undefined, async () => ({ t }));
    f.setOwners([
      { notificationId: 'zh', registration: { platform: 'android', token: 'zh', locale: 'zh-CN' } },
      { notificationId: 'en', registration: { platform: 'android', token: 'en', locale: 'en' } },
    ]);
    f.upsert('a', 'idle');
    f.toast('a', {
      title: 'session title',
      body: 'session body',
      attention: true,
      ref: { kind: 'approval', id: 'ap-1' },
      localization: {
        title: { key: 'approval.notice.title', fallback: 'Approval needed' },
        body: { key: 'approval.notice.body', fallback: '{source} request', vars: { source: 'Calendar' } },
      },
    });
    await settle();
    expect(
      f.sender.send.mock.calls.map(([registration, notification]) => [
        registration.token,
        notification.title,
        notification.body,
      ]),
    ).toEqual([
      ['zh', 'zh:approval.notice.title:', 'zh:approval.notice.body:Calendar'],
      ['en', 'Approval needed', 'Calendar request'],
    ]);
    f.stop();
  });

  it('uses the latest registered language when a queued notice is delivered', async () => {
    const f = fixture([], undefined, async () => ({
      t: (locale, _key, fallback) => (locale === 'zh-CN' ? '中文' : fallback),
    }));
    let release!: (value: { invalid: boolean }) => void;
    const blocked = new Promise<{ invalid: boolean }>((resolve) => {
      release = resolve;
    });
    f.sender.send.mockImplementation(() => blocked);
    for (let i = 0; i < 5; i++)
      f.toast('a', {
        body: 'Fallback',
        attention: true,
        localization: { body: { key: 'notice.body', fallback: 'Fallback' } },
      });
    await flush();
    expect(f.sender.send).toHaveBeenCalledTimes(4);
    f.setOwners([{ notificationId: 'a', registration: { platform: 'android', token: 'token', locale: 'zh-CN' } }]);
    release({ invalid: false });
    await flush();
    expect(f.sender.send.mock.calls[4]?.[1].body).toBe('中文');
    f.stop();
  });

  it.each(['idle', 'turn'] as const)('tracks a seeded %s without replaying notifications', async (phase) => {
    const f = fixture([session('a', phase)]);
    expect(f.sender.send).not.toHaveBeenCalled();
    expect(f.readExecutionState).not.toHaveBeenCalled();
    f.upsert('a', 'idle');
    await settle();
    expect(f.sender.send).toHaveBeenCalledTimes(phase === 'turn' ? 1 : 0);
    f.stop();
  });

  it('suppresses completion silently when a follow-up message is queued', async () => {
    const f = fixture();
    f.readExecutionState.mockResolvedValue(idle({ hasPendingMessages: true }));
    f.upsert('a', 'turn');
    f.upsert('a', 'idle', { pendingMessageCount: 0 });
    await settle();
    expect(f.readExecutionState).toHaveBeenCalledExactlyOnceWith('a');
    expect(f.sender.send).not.toHaveBeenCalled();
    expect(f.notice).not.toHaveBeenCalled();
    f.stop();
  });

  it('waits out the cooldown and polls a host that is still streaming', async () => {
    const f = fixture();
    f.readExecutionState.mockResolvedValueOnce(idle({ isIdle: false }));
    f.upsert('a', 'turn');
    f.upsert('a', 'idle');
    await wait(DEFAULT_AUTO_STOP_DELAYS.cooldownMs - 1);
    expect(f.readExecutionState).not.toHaveBeenCalled();
    await wait(1);
    expect(f.readExecutionState).toHaveBeenCalledOnce();
    expect(f.sender.send).not.toHaveBeenCalled();
    await wait(DEFAULT_AUTO_STOP_DELAYS.recheckMs);
    expect(f.readExecutionState).toHaveBeenCalledTimes(2);
    expect(f.sender.send).toHaveBeenCalledOnce();
    f.stop();
  });

  it.each([
    ['a running command', work({ provider: 'po-runner', status: 'running' })],
    ['a subagent', work({ provider: 'team-direct-runs' })],
    ['a delegated task', work({ provider: 'po-task' })],
    ['a codemode job', work({ provider: 'po-codemode-background' })],
    ['a holding provider error', { backgroundWork: { items: [], errors: [{ provider: 'po-runner', message: 'x' }] } }],
  ])('holds the push while %s remains, then sends once it drains', async (_name, held) => {
    const f = fixture();
    f.readExecutionState.mockResolvedValueOnce(idle(held)).mockResolvedValueOnce(idle(held));
    f.upsert('a', 'turn');
    f.upsert('a', 'idle');
    await settle();
    await settle();
    expect(f.sender.send).not.toHaveBeenCalled();
    await settle();
    expect(f.readExecutionState).toHaveBeenCalledTimes(3);
    expect(f.sender.send).toHaveBeenCalledOnce();
    expect(f.notice).not.toHaveBeenCalled();
    f.stop();
  });

  it.each([
    ['a completed command', work({ provider: 'po-runner', status: 'completed' })],
    ['a failed command', work({ provider: 'po-runner', status: 'failed' })],
    ['workflow state', work({ provider: 'workflow-mcp' })],
    [
      'a non-holding provider error',
      { backgroundWork: { items: [], errors: [{ provider: 'workflow-mcp', message: 'x' }] } },
    ],
  ])('does not hold the push for %s', async (_name, state) => {
    const f = fixture();
    f.readExecutionState.mockResolvedValue(idle(state));
    f.upsert('a', 'turn');
    f.upsert('a', 'idle');
    await settle();
    expect(f.sender.send).toHaveBeenCalledOnce();
    f.stop();
  });

  it.each([
    ['po-runner', 1],
    ['team-direct-runs', 0],
  ] as const)('a running %s item past the command deadline sends %i push', async (provider, sends) => {
    const f = fixture();
    f.readExecutionState.mockResolvedValue(idle(work({ provider, status: 'running' })));
    f.upsert('a', 'turn');
    f.upsert('a', 'idle');
    await settle(); // First holding look starts the deadline clock.
    for (let i = 1; i < BACKGROUND_RUNNER_DEADLINE_MS / DEFAULT_AUTO_STOP_DELAYS.cooldownMs; i++) await settle();
    expect(f.sender.send).not.toHaveBeenCalled();
    await settle();
    expect(f.sender.send).toHaveBeenCalledTimes(sends);
    f.stop();
  });

  it('tells a device only about sessions its person can see, asked again at delivery', async () => {
    const visible = new Set(['a']);
    const f = fixture([], (notificationId, sessionId) => notificationId === 'a' && visible.has(sessionId));
    f.upsert('b', 'turn');
    f.upsert('b', 'idle');
    await settle();
    expect(f.sender.send).not.toHaveBeenCalled();
    f.upsert('a', 'turn');
    f.upsert('a', 'idle');
    await settle();
    expect(f.sender.send).toHaveBeenCalledOnce();
  });

  it('fails closed when the host cannot report background work', async () => {
    const f = fixture();
    f.readExecutionState.mockResolvedValue({ isIdle: true, hasPendingMessages: false });
    for (let i = 0; i < 2; i++) {
      f.upsert('a', 'turn');
      f.upsert('a', 'idle');
      await settle();
    }
    expect(f.sender.send).not.toHaveBeenCalled();
    expect(f.notice).toHaveBeenCalledExactlyOnceWith(COMPLETION_UNAVAILABLE);
    f.stop();
  });

  it.each(['missing', 'rejecting'] as const)(
    'fails closed with a fixed notice once per session for a %s reader',
    async (mode) => {
      const f = fixture();
      if (mode === 'missing') delete f.sessionService.readExecutionState;
      else f.readExecutionState.mockRejectedValue(new Error('private session and token'));
      for (const id of ['a', 'a', 'b', 'b']) {
        f.upsert(id, 'turn');
        f.upsert(id, 'idle');
        await settle();
      }
      expect(f.sender.send).not.toHaveBeenCalled();
      expect(f.notice.mock.calls).toEqual([[COMPLETION_UNAVAILABLE], [COMPLETION_UNAVAILABLE]]);
      f.stop();
    },
  );

  it.each(
    (['new run', 'removal', 'replacement', 'unsubscribe', 'remote off'] as const).flatMap((change) =>
      (['cooldown', 'read'] as const).map((during) => ({ change, during })),
    ),
  )('ignores a completion after $change during the $during', async ({ change, during }) => {
    const f = fixture();
    let resolve!: (state: ExecutionState) => void;
    f.readExecutionState.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    f.upsert('a', 'turn');
    f.upsert('a', 'idle');
    if (during === 'read') await settle();
    if (change === 'new run') f.upsert('a', 'turn');
    if (change === 'removal' || change === 'replacement') f.remove('a');
    if (change === 'replacement') f.upsert('a', 'idle');
    if (change === 'unsubscribe') f.stop();
    if (change === 'remote off') f.off();
    if (during === 'read') resolve(idle());
    await settle();
    await settle();
    expect(f.readExecutionState).toHaveBeenCalledTimes(during === 'read' ? 1 : 0);
    expect(f.sender.send).not.toHaveBeenCalled();
    expect(f.notice).not.toHaveBeenCalled();
    if (change !== 'unsubscribe') f.stop();
  });

  it.each(['retry', 'compaction'] as const)(
    'finishes once through %s, but idle compaction stays silent',
    async (phase) => {
      const f = fixture();
      f.upsert('a', 'turn');
      f.upsert('a', phase);
      f.upsert('a', 'idle');
      await settle();
      expect(f.sender.send).toHaveBeenCalledOnce();
      f.upsert('a', 'compaction');
      f.upsert('a', 'idle');
      await settle();
      expect(f.sender.send).toHaveBeenCalledOnce();
      expect(f.readExecutionState).toHaveBeenCalledOnce();
      f.stop();
    },
  );

  it.each(['select', 'confirm', 'input', 'editor'])(
    'pushes %s dialogs once per id per run with session attribution',
    async (method) => {
      const f = fixture();
      f.upsert('a', 'turn');
      f.dialog('a', 'question', ' Please\n answer ', { method, title: 'Ignored title' });
      f.dialog('a', 'question', 'Replay', { method });
      await settle();
      expect(f.sender.send).toHaveBeenCalledExactlyOnceWith(
        { platform: 'android', token: 'token' },
        expect.objectContaining({
          title: 'Input needed',
          subtitle: 'Name a',
          body: 'A question is waiting for your answer.',
          attention: true,
        }),
        'a',
        { eventKey: 'dialog:a:question' },
      );
      f.readExecutionState.mockResolvedValue(idle({ hasPendingMessages: true }));
      f.upsert('a', 'idle');
      await settle();
      f.upsert('a', 'turn');
      f.dialog('a', 'question', 'Again', { method });
      await settle();
      expect(f.sender.send).toHaveBeenCalledTimes(2);
      f.stop();
    },
  );

  it('rejects non-dialog methods and empty or non-string dialog ids without consuming valid ids', async () => {
    const f = fixture();
    f.upsert('a', 'turn');
    for (const method of ['notify', 'setStatus', '', undefined]) f.dialog('a', 'question', 'No', { method });
    for (const id of [undefined, null, 1, '', '   ']) f.dialog('a', id, 'No');
    await settle();
    expect(f.sender.send).not.toHaveBeenCalled();
    f.dialog('a', 'question', 'Yes');
    await settle();
    expect(f.sender.send).toHaveBeenCalledOnce();
    f.stop();
  });

  it('keeps external dialog push copy generic rather than leaking private prompt text', async () => {
    const f = fixture();
    f.upsert('a', 'turn');
    f.dialog('a', 'title', '  ', { title: ' Private\n prompt ' });
    f.dialog('a', 'fallback', undefined, { title: '  ' });
    await settle();
    expect(f.sender.send.mock.calls.map((call) => call[1].body)).toEqual([
      'A question is waiting for your answer.',
      'A question is waiting for your answer.',
    ]);
    f.stop();
  });

  it('keeps untracked, idle and child dialogs silent, with no child completion reads', async () => {
    const f = fixture();
    f.dialog('unknown', 'question', 'No');
    f.upsert('idle', 'idle');
    f.dialog('idle', 'question', 'No');
    f.upsert('child', 'turn', { parentSessionId: 'parent' });
    f.dialog('child', 'question', 'No');
    f.upsert('child', 'idle', { parentSessionId: 'parent' });
    await settle();
    expect(f.sender.send).not.toHaveBeenCalled();
    expect(f.readExecutionState).not.toHaveBeenCalled();
    expect(f.notice).not.toHaveBeenCalled();
    f.stop();
  });

  it('tracks remote-off runs silently and sends normally on the next enabled run', async () => {
    const f = fixture();
    f.off();
    f.upsert('a', 'turn');
    f.dialog('a', 'question', 'No');
    f.upsert('a', 'idle');
    await settle();
    expect(f.sender.send).not.toHaveBeenCalled();
    expect(f.notice).not.toHaveBeenCalled();
    f.on();
    f.upsert('a', 'idle');
    await settle();
    expect(f.sender.send).not.toHaveBeenCalled();
    f.upsert('a', 'turn');
    f.dialog('a', 'question', 'Yes');
    f.upsert('a', 'idle');
    await settle();
    expect(f.sender.send).toHaveBeenCalledTimes(2);
    f.stop();
  });

  it('keeps completion generations and dialog dedupe independent across sessions', async () => {
    const f = fixture();
    let resolve!: (state: ExecutionState) => void;
    f.readExecutionState.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    for (const id of ['a', 'b']) {
      f.upsert(id, 'turn');
      f.dialog(id, 'same-id', 'Answer');
    }
    f.upsert('a', 'idle');
    f.upsert('b', 'idle');
    await settle();
    f.upsert('a', 'turn');
    resolve(idle());
    await settle();
    expect(f.sender.send.mock.calls.map((call) => call[2])).toEqual(['a', 'b', 'b']);
    expect(f.readExecutionState.mock.calls).toEqual([['a'], ['b']]);
    f.stop();
  });

  it('retains session and registration attribution rather than merging different host references', async () => {
    const f = fixture();
    const owners: Owner[] = ['host-a', 'host-b'].map((hostRef) => ({
      notificationId: hostRef,
      registration: { platform: 'android', token: 'same-token', hostRef },
    }));
    f.setOwners(owners);
    f.emit('session-b');
    await settle();
    expect(f.sender.send).toHaveBeenCalledTimes(2);
    for (const owner of owners)
      expect(f.sender.send).toHaveBeenCalledWith(owner.registration, expect.anything(), 'session-b', expect.anything());
    f.stop();
  });

  it('delivers live events from every session without sockets, never replays, keeps toasts in-app and deduplicates endpoints', async () => {
    const f = fixture();
    expect(f.sender.send).not.toHaveBeenCalled();
    f.setOwners(
      ['a', 'b'].map((notificationId) => ({ notificationId, registration: { platform: 'android', token: 'token' } })),
    );
    f.emit('session-a');
    f.emit('session-b');
    f.toast('session-a');
    f.toast('session-c');
    await settle();
    expect(f.sender.send).toHaveBeenCalledTimes(2);
    f.stop();
    f.emit();
    expect(f.sender.send).toHaveBeenCalledTimes(2);
    expect(f.unsubscribe).toHaveBeenCalledOnce();
    expect(f.sender.close).toHaveBeenCalledOnce();
  });

  it('pushes attention notices from every session, child sessions included', async () => {
    const f = fixture();
    f.upsert('child', 'idle', { parentSessionId: 'parent' });
    f.toast('child', { title: 'Approval needed', body: 'Run  the\ntests', level: 'warning', attention: true });
    f.toast('child');
    await settle();
    expect(f.sender.send).toHaveBeenCalledOnce();
    expect(f.sender.send).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        title: 'Input needed',
        subtitle: 'Name child',
        body: 'A question is waiting for your answer.',
      }),
      'child',
      expect.objectContaining({ eventKey: expect.stringMatching(/^entry:child:/) }),
    );
    f.stop();
  });

  it('keeps external push copy generic when the session is unnamed', async () => {
    const f = fixture();
    f.upsert('a', 'turn', { name: '' });
    f.toast('a', {
      title: 'Private secret filename.env',
      body: 'Approve reading /secret/.env',
      attention: true,
      ref: { kind: 'approval', id: 'ap-123' },
    });
    f.dialog('a', 'question', 'Private prompt text', { method: 'confirm' });
    await settle();
    expect(f.sender.send).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      expect.objectContaining({
        title: 'Approval needed',
        subtitle: '',
        body: 'Action waiting for your approval',
      }),
      'a',
      expect.objectContaining({ refKind: 'approval', refId: 'ap-123' }),
    );
    expect(f.sender.send).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.objectContaining({
        title: 'Input needed',
        subtitle: '',
        body: 'A question is waiting for your answer.',
      }),
      'a',
      { eventKey: 'dialog:a:question' },
    );
    expect(JSON.stringify(f.sender.send.mock.calls)).not.toContain('secret');
    expect(JSON.stringify(f.sender.send.mock.calls)).not.toContain('Private');
    f.stop();
  });

  it.each(['revoked', 'rotated', 'disabled'] as const)('rechecks queued work when %s', async (mode) => {
    const f = fixture();
    const releases: Array<(value: { invalid: boolean }) => void> = [];
    f.sender.send.mockImplementation(() => new Promise((resolve) => releases.push(resolve)));
    for (let i = 0; i < 6; i++) f.emit();
    expect(f.sender.send).toHaveBeenCalledTimes(4);
    if (mode === 'revoked') f.setOwners([]);
    if (mode === 'rotated') f.setOwners([{ notificationId: 'a', registration: { platform: 'android', token: 'new' } }]);
    if (mode === 'disabled') f.off();
    releases.forEach((resolve) => resolve({ invalid: false }));
    await settle();
    expect(f.sender.send).toHaveBeenCalledTimes(4);
    f.stop();
  });

  it('bounds pending work and conditionally clears only the failed registration', async () => {
    const f = fixture();
    let release: (value: { invalid: boolean }) => void = () => {};
    f.sender.send.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    for (let i = 0; i < 100; i++) f.emit();
    await settle();
    expect(f.sender.send.mock.calls.length).toBeLessThanOrEqual(64);
    release({ invalid: true });
    await settle();
    expect(f.remote.clearNativePushRegistration).toHaveBeenCalledWith('a', { platform: 'android', token: 'token' });
    f.stop();
  });

  it('disables missing providers without filesystem access or secret diagnostics', async () => {
    const notice = vi.fn();
    const credentials = await loadNativePushCredentials({}, {} as FileSystem, notice);
    expect(credentials.apns).toBeUndefined();
    expect(credentials.fcm).toBeUndefined();
    expect(notice).toHaveBeenCalledTimes(2);
  });

  it('redacts invalid file failures and disables only affected providers', async () => {
    const notice = vi.fn();
    const fs = {
      openBinaryReader: vi.fn(async () => {
        throw new Error('private-token-and-secret-path');
      }),
    } as unknown as FileSystem;
    const result = await loadNativePushCredentials(
      {
        PO_APNS_KEY_FILE: '/private/key',
        PO_APNS_KEY_ID: APNS_KEY_ID,
        PO_APNS_TEAM_ID: APNS_TEAM_ID,
        PO_FCM_SERVICE_ACCOUNT_FILE: '/private/account',
      },
      fs,
      notice,
    );
    expect(result.apns).toBeUndefined();
    expect(result.fcm).toBeUndefined();
    expect(fs.openBinaryReader).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(notice.mock.calls)).not.toContain('private');
    expect(JSON.stringify(notice.mock.calls)).not.toContain('secret');
  });

  it('validates credentials independently and reads each file once', async () => {
    const key = generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey;
    const data = new TextEncoder().encode(key);
    const reader = {
      info: vi.fn(async () => ({ ok: true, value: { size: data.length, mtimeMs: 1 } })),
      read: vi.fn(async () => ({ ok: true, value: data })),
      close: vi.fn(),
    };
    const fs = { openBinaryReader: vi.fn(async () => ({ ok: true, value: reader })) } as unknown as FileSystem;
    const notice = vi.fn();
    const result = await loadNativePushCredentials(
      { PO_APNS_KEY_FILE: '/secret/key', PO_APNS_KEY_ID: APNS_KEY_ID, PO_APNS_TEAM_ID: APNS_TEAM_ID },
      fs,
      notice,
    );
    expect(result.apns?.key).toBe(key);
    expect(result.fcm).toBeUndefined();
    expect(fs.openBinaryReader).toHaveBeenCalledOnce();
    expect(JSON.stringify(notice.mock.calls)).not.toContain('secret');
    expect(JSON.stringify(notice.mock.calls)).not.toContain(key);
  });
  it('loads a valid FCM account and rejects malformed accounts or wrong private-key types', async () => {
    const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const ecKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    });
    const account = {
      type: 'service_account',
      project_id: 'po-example',
      client_email: 'po@example.iam.gserviceaccount.com',
      private_key: key,
    };
    const notice = vi.fn();
    for (const [input, valid] of [
      [account, true],
      [{ ...account, type: 'user' }, false],
      [{ ...account, project_id: '../bad' }, false],
      [{ ...account, client_email: 123 }, false],
      [{ ...account, client_email: 'invalid' }, false],
      [{ ...account, project_id: 123 }, false],
      [{ ...account, private_key: 123 }, false],
      [{ ...account, private_key: ecKey }, false],
      [null, false],
    ] as const) {
      const data = new TextEncoder().encode(JSON.stringify(input));
      const reader = {
        info: async () => ({ ok: true, value: { size: data.length, mtimeMs: 1 } }),
        read: async () => ({ ok: true, value: data }),
        close: vi.fn(),
      };
      const fs = { openBinaryReader: vi.fn(async () => ({ ok: true, value: reader })) } as unknown as FileSystem;
      const result = await loadNativePushCredentials({ PO_FCM_SERVICE_ACCOUNT_FILE: '/account' }, fs, notice);
      expect(result.fcm).toEqual(
        valid ? { clientEmail: account.client_email, projectId: account.project_id, privateKey: key } : undefined,
      );
      expect(fs.openBinaryReader).toHaveBeenCalledOnce();
      if (valid) {
        // Exercise the minimum modulus check without creating a weak private key.
        const algorithm = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 1024 };
        const importKey = vi.spyOn(globalThis.crypto.subtle, 'importKey').mockResolvedValueOnce({
          algorithm,
          extractable: false,
          type: 'private',
          usages: ['sign'],
        });
        try {
          const weak = await loadNativePushCredentials({ PO_FCM_SERVICE_ACCOUNT_FILE: '/account' }, fs, notice);
          expect(importKey).toHaveBeenCalledOnce();
          expect(weak.fcm).toBeUndefined();
        } finally {
          importKey.mockRestore();
        }
      }
    }
    const data = new TextEncoder().encode(key.toString());
    const fs = {
      openBinaryReader: async () => ({
        ok: true,
        value: {
          info: async () => ({ ok: true, value: { size: data.length, mtimeMs: 1 } }),
          read: async () => ({ ok: true, value: data }),
          close() {},
        },
      }),
    } as unknown as FileSystem;
    const result = await loadNativePushCredentials(
      { PO_APNS_KEY_FILE: '/key', PO_APNS_KEY_ID: APNS_KEY_ID, PO_APNS_TEAM_ID: APNS_TEAM_ID },
      fs,
      notice,
    );
    expect(result.apns).toBeUndefined();
    expect(JSON.stringify(notice.mock.calls)).not.toContain(String(key));
  });

  it('contains unexpected sender failures and continues pumping', async () => {
    const f = fixture();
    f.sender.send.mockRejectedValueOnce(new Error('provider body containing private data'));
    f.emit();
    f.emit();
    await settle();
    expect(f.sender.send).toHaveBeenCalledTimes(2);
    f.stop();
  });

  it('suppresses finished pushes by default across 100 completions while still pushing 1 approval', async () => {
    const f = fixture([], undefined, undefined, {});
    for (let i = 0; i < 100; i++) {
      f.upsert('a', 'turn');
      f.upsert('a', 'idle');
      await settle();
    }
    expect(f.sender.send).not.toHaveBeenCalled();

    // Non-attention approval-linked entry stays silent on push.
    f.toast('a', {
      title: 'Approval recorded',
      body: 'Handled',
      ref: { kind: 'approval', id: 'ap-silent' },
    });
    await settle();
    expect(f.sender.send).not.toHaveBeenCalled();

    // Attention approval entry pushes once with generic copy and ref/eventKey.
    f.toast('a', {
      title: 'Private secret title',
      body: 'Approve secret action',
      attention: true,
      ref: { kind: 'approval', id: 'ap-1' },
    });
    await settle();
    expect(f.sender.send).toHaveBeenCalledOnce();
    expect(f.sender.send).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ title: 'Approval needed', body: 'Action waiting for your approval' }),
      'a',
      expect.objectContaining({ refKind: 'approval', refId: 'ap-1', eventKey: expect.stringMatching(/^entry:a:/) }),
    );
    f.stop();
  });

  it('defers push for an active recipient and suppresses only that recipient on ack, falling back when unacked', async () => {
    const acked = new Set<string>();
    const live = new Set<string>(['host:owner', 'member:iss\0bob']);
    const f = fixture(
      [],
      undefined,
      undefined,
      {
        deferMs: 1_500,
        recipientOf: (id) => (id === 'owner-phone' ? 'host:owner' : id === 'bob-phone' ? 'member:iss\0bob' : undefined),
      },
      {
        hasLiveRecipient: (recipientId) => live.has(recipientId),
        hasNotificationDelivery: (recipientId, sessionId, eventKey) =>
          acked.has(`${recipientId}:${sessionId}:${eventKey}`),
      },
    );
    f.setOwners([
      {
        notificationId: 'owner-phone',
        registration: { platform: 'ios', token: 'tok-owner', environment: 'production' },
      },
      { notificationId: 'bob-phone', registration: { platform: 'android', token: 'tok-bob' } },
      { notificationId: 'unknown-phone', registration: { platform: 'android', token: 'tok-unknown' } },
    ]);
    f.upsert('s1', 'turn');
    f.dialog('s1', 'd-1', 'Answer me', { method: 'confirm' });

    // Unknown identity pushes immediately (fail-safe); live recipients defer for 1.5s.
    await vi.advanceTimersByTimeAsync(100);
    expect(f.sender.send.mock.calls.map((c) => c[0].token)).toEqual(['tok-unknown']);

    // Owner acknowledges in-app on desktop; Bob does NOT acknowledge.
    acked.add('host:owner:s1:dialog:s1:d-1');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(f.sender.send.mock.calls.map((c) => c[0].token)).toEqual(['tok-unknown', 'tok-bob']);
    f.stop();
  });
});

describe('committed attention push', () => {
  const event = {
    recipientId: JSON.stringify(['issuer', 'person']),
    sessionId: 's',
    eventId: 'm',
    kind: 'mention' as const,
  };
  function setup(lang?: Parameters<typeof fixture>[2]) {
    let notify: Parameters<NonNullable<SubscribeNativePushOptions['attention']>['bind']>[0];
    const preferences = vi.fn(async (_actor: string) => ({ reply: false }));
    const reaches = vi.fn(() => true);
    const recipientOf = vi.fn((id: string) => (id === 'a' ? 'member:issuer\0person' : 'host:owner'));
    const f = fixture([], reaches, lang, {
      recipientOf,
      attention: {
        hostId: 'h',
        preferences,
        bind: (listener) => {
          notify = listener;
        },
      },
    });
    return { ...f, preferences, reaches, recipientOf, notify: notify! };
  }
  it('targets only the addressed member, suppresses disabled replies and deduplicates replays', async () => {
    const f = setup();
    const device = {
      notificationId: 'a',
      registration: { platform: 'android' as const, token: 'token', hostRef: 'phone' },
    };
    f.setOwners([device, device, { notificationId: 'other', registration: { platform: 'android', token: 'other' } }]);
    const enriched = { ...event, body: 'private sentinel' };
    await Promise.all([f.notify(enriched), f.notify(event), f.notify({ ...event, kind: 'reply', eventId: 'r' })]);
    await flush();
    expect(f.preferences).toHaveBeenCalledWith(event.recipientId);
    expect(f.sender.send).toHaveBeenCalledTimes(1);
    expect(f.sender.send).toHaveBeenCalledWith(
      device.registration,
      expect.objectContaining({ title: 'Po', body: 'Open Po to view a new message.' }),
      's',
      { refKind: 'message', refId: 'm', eventKey: 'attention:m' },
    );
    expect(JSON.stringify(f.sender.send.mock.calls)).not.toContain('private sentinel');
    f.stop();
  });
  it('does not inherit legacy broadcast access without an explicit authority reader', async () => {
    let notify: Parameters<NonNullable<SubscribeNativePushOptions['attention']>['bind']>[0];
    const f = fixture([], undefined, undefined, {
      recipientOf: () => 'host:owner',
      attention: {
        hostId: 'h',
        preferences: async () => ({}),
        bind: (listener) => {
          notify = listener;
        },
      },
    });
    await notify!({ ...event, recipientId: 'host:owner' });
    expect(f.sender.send).not.toHaveBeenCalled();
    f.stop();
  });
  it('rechecks account and grant after asynchronous preparation', async () => {
    const f = setup(async () => {
      f.reaches.mockReturnValue(false);
      return undefined;
    });
    await f.notify(event);
    await flush();
    expect(f.sender.send).not.toHaveBeenCalled();
    f.stop();
    const other = setup(async () => {
      other.recipientOf.mockReturnValue('host:owner');
      return undefined;
    });
    await other.notify(event);
    await flush();
    expect(other.sender.send).not.toHaveBeenCalled();
    other.stop();
  });
});

it('tells only phones of the host owner about an alert, by name and without numbers', async () => {
  let alert: Parameters<NonNullable<SubscribeNativePushOptions['ownerAlerts']>['bind']>[0];
  const f = fixture([], undefined, undefined, {
    recipientOf: (id) => (id === 'mine' ? 'host:owner' : 'member:someone'),
    ownerAlerts: { bind: (listener) => (alert = listener) },
  });
  f.setOwners([
    { notificationId: 'mine', registration: { platform: 'android', token: 'mine' } },
    { notificationId: 'teammate', registration: { platform: 'android', token: 'teammate' } },
  ]);
  alert!({ alertId: 'a1', name: 'Noor', kind: 'blocked' });
  await vi.waitFor(() => expect(f.sender.send).toHaveBeenCalledOnce());
  const [registration, notification, sessionId, meta] = f.sender.send.mock.calls[0]!;
  expect(registration.token).toBe('mine');
  expect(notification).toMatchObject({ title: 'Noor is blocked', body: 'Objectives' });
  expect(sessionId).toBe('');
  expect(meta).toMatchObject({ refKind: 'objectives' });
  f.stop();
  expect(alert).toBeUndefined();
});

describe('deferred owner alerts', () => {
  it('drops an owner alert waiting on language when it is cleared, disabled or paused', async () => {
    let alert: Parameters<NonNullable<SubscribeNativePushOptions['ownerAlerts']>['bind']>[0];
    let resolveLang!: () => void;
    const f = fixture(
      [],
      undefined,
      () => new Promise<undefined>((resolve) => (resolveLang = () => resolve(undefined))),
      {
        recipientOf: (id) => (id === 'mine' ? 'host:owner' : 'member:someone'),
        ownerAlerts: { bind: (listener) => (alert = listener) },
      },
    );
    f.setOwners([{ notificationId: 'mine', registration: { platform: 'android', token: 'mine' } }]);
    let valid = true;
    alert!({ alertId: 'a1', name: 'Noor', kind: 'blocked', stillValid: () => valid });
    valid = false;
    resolveLang();
    await flush();
    expect(f.sender.send).not.toHaveBeenCalled();
    f.stop();
  });

  it('drops a queued owner alert when it becomes invalid before pumping', async () => {
    let alert: Parameters<NonNullable<SubscribeNativePushOptions['ownerAlerts']>['bind']>[0];
    const releases: (() => void)[] = [];
    const f = fixture(
      [],
      undefined,
      () => new Promise<undefined>((resolve) => releases.push(() => resolve(undefined))),
      {
        recipientOf: (id) => (id === 'mine' ? 'host:owner' : 'member:someone'),
        ownerAlerts: { bind: (listener) => (alert = listener) },
      },
    );
    f.setOwners([{ notificationId: 'mine', registration: { platform: 'android', token: 'mine' } }]);
    for (let i = 0; i < 4; i++) {
      alert!({ alertId: `busy-${i}`, name: 'Noor', kind: 'falling', stillValid: () => true });
    }
    let valid = true;
    alert!({ alertId: 'queued', name: 'Noor', kind: 'missed', stillValid: () => valid });
    valid = false;
    for (const release of releases) release();
    await flush();
    expect(f.sender.send).toHaveBeenCalledTimes(4);
    expect(f.sender.send.mock.calls.every((call) => call[3]?.eventKey !== 'objectives:queued')).toBe(true);
    f.stop();
  });

  it('fails closed when stillValid throws at enqueue or after language resolves', async () => {
    let alert: Parameters<NonNullable<SubscribeNativePushOptions['ownerAlerts']>['bind']>[0];
    let resolveLang!: () => void;
    const f = fixture(
      [],
      undefined,
      () => new Promise<undefined>((resolve) => (resolveLang = () => resolve(undefined))),
      {
        recipientOf: (id) => (id === 'mine' ? 'host:owner' : 'member:someone'),
        ownerAlerts: { bind: (listener) => (alert = listener) },
      },
    );
    f.setOwners([{ notificationId: 'mine', registration: { platform: 'android', token: 'mine' } }]);
    alert!({
      alertId: 'boom-now',
      name: 'Noor',
      kind: 'blocked',
      stillValid: () => {
        throw new Error('boom');
      },
    });
    let shouldThrow = false;
    alert!({
      alertId: 'boom-later',
      name: 'Noor',
      kind: 'blocked',
      stillValid: () => {
        if (shouldThrow) throw new Error('boom');
        return true;
      },
    });
    shouldThrow = true;
    resolveLang();
    await flush();
    expect(f.sender.send).not.toHaveBeenCalled();
    f.stop();
  });

  it('drops a deferred owner alert when remote turns off or the phone stops belonging to the owner', async () => {
    let alert: Parameters<NonNullable<SubscribeNativePushOptions['ownerAlerts']>['bind']>[0];
    let resolveLang!: () => void;
    let recipient = 'host:owner';
    const f = fixture(
      [],
      undefined,
      () => new Promise<undefined>((resolve) => (resolveLang = () => resolve(undefined))),
      {
        recipientOf: (id) => (id === 'mine' ? recipient : 'member:someone'),
        ownerAlerts: { bind: (listener) => (alert = listener) },
      },
    );
    f.setOwners([{ notificationId: 'mine', registration: { platform: 'android', token: 'mine' } }]);
    alert!({ alertId: 'off', name: 'Noor', kind: 'blocked', stillValid: () => true });
    f.off();
    resolveLang();
    await flush();
    expect(f.sender.send).not.toHaveBeenCalled();

    f.on();
    alert!({ alertId: 'reassigned', name: 'Noor', kind: 'blocked', stillValid: () => true });
    recipient = 'member:other';
    resolveLang();
    await flush();
    expect(f.sender.send).not.toHaveBeenCalled();
    f.stop();
  });
});
