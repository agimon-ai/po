import { describe, expect, it, vi } from 'vitest';

import { ComputerUseBackendError } from '../../src/dataTypes/computerUseErrors';
import { ComputerUseHost } from '../../src/services/computerUseHost';
import type { ComputerUseBackend, ComputerUseDesktopRequest } from '../../src/types/computerUse';

function request(
  sessionId: string,
  operation: ComputerUseDesktopRequest['operation'],
  payload?: unknown,
): ComputerUseDesktopRequest {
  return {
    type: 'po:computer-use:request',
    version: 1,
    requestId: `${sessionId}-${operation}`,
    sessionId,
    operation,
    ...(payload === undefined ? {} : { payload }),
  };
}

function activation(durationSeconds = 60, requestId = 'confirmation-1') {
  return {
    requestId,
    target: {
      bundleId: 'com.example.fixture',
      applicationName: 'Fixture',
      processId: 123,
      windowId: 'window-1',
      windowTitle: 'Fixture Window',
    },
    durationSeconds,
    createdAt: 1000,
    confirmationExpiresAt: 121_000,
    confirmedAt: 1000,
    caller: { locality: 'approval', approvalId: 'approval-1' },
  };
}
function fixture() {
  let now = 1000;
  let ids = 0;
  let enabled = true;
  const backend: ComputerUseBackend = {
    status: vi.fn(async () => ({ ready: true })),
    targets: vi.fn(async () => ({ targets: [] })),
    activate: vi.fn(async () => ({ recording: true })),
    observe: vi.fn(async () => ({ snapshotId: 'snapshot-1' })),
    act: vi.fn(async () => ({ applied: true })),
    stop: vi.fn(async () => ({ stopped: true })),
  };
  const unregister = vi.fn();
  const registerEmergencyStop = vi.fn((_stop: () => void): (() => void) | undefined => unregister);
  const onNotice = vi.fn();
  const host = new ComputerUseHost({
    backend,
    hostGeneration: 'host-1',
    now: () => now,
    newId: () => `id-${String(++ids)}`,
    enabled: () => enabled,
    registerEmergencyStop,
    onNotice,
  });
  return {
    backend,
    host,
    registerEmergencyStop,
    unregister,
    onNotice,
    advance: (milliseconds: number) => (now += milliseconds),
    setEnabled: (value: boolean) => (enabled = value),
  };
}

function background(n: number) {
  const approved = activation(60, `confirmation-bg-${n}`);
  return {
    ...approved,
    execution: 'background',
    access: ['see', 'control'],
    target: { ...approved.target, bundleId: `com.example.app${n}`, processId: 100 + n, windowId: String(n) },
    caller: { locality: 'approval', approvalId: `approved-${n}` },
  };
}

it('accepts only fixed desktop access from a Fast switch', async () => {
  const { host, backend } = fixture();
  const caller = { locality: 'fast', channel: 'web', requestId: 'confirmation-1' };
  const activate = (patch: object = {}) =>
    host.handle(
      request('s1', 'activate', {
        ...activation(),
        caller,
        target: { scope: 'desktop' },
        access: ['see', 'control', 'hear'],
        traceConsent: false,
        ...patch,
      }),
    );
  for (const patch of [
    { caller: { ...caller, channel: 'local' } },
    { caller: { ...caller, requestId: 'other' } },
    { target: activation().target },
    { access: ['see', 'control'] },
    { access: ['see', 'control', 'hear', 'record'] },
    { traceConsent: true },
    { grantMode: 'live_desktop' },
  ])
    await activate(patch);
  expect(backend.activate).not.toHaveBeenCalled();
  expect(await activate()).toMatchObject({ result: { grantId: 'id-1' } });
  await host.handle(request('s1', 'stop', { grantId: 'id-1' }));
});

it('reports recorder health only to the session that holds that exact grant', async () => {
  const { host, backend } = fixture();
  backend.recordingStatus = vi.fn(() => 'error' as const);
  const check = (session: string, grantId: string) =>
    host.handle({
      ...request(session, 'lease_status', { grantId }),
      version: 2,
    });
  await host.handle(request('s1', 'activate', { ...activation(), access: ['see', 'record'] }));
  for (const [session, grantId] of [
    ['s1', 'old'],
    ['s2', 'id-1'],
  ] as const)
    expect(await check(session, grantId)).toMatchObject({ result: { ownedBySession: false } });
  expect(backend.recordingStatus).not.toHaveBeenCalled();
  expect(await check('s1', 'id-1')).toMatchObject({ result: { ownedBySession: true, recording: 'error' } });
  expect(backend.recordingStatus).toHaveBeenCalledWith('id-1');
  expect(backend.observe).not.toHaveBeenCalled();
  await host.handle(request('s1', 'stop', { grantId: 'id-1' }));
});

describe('background windows', () => {
  it('isolates control, observations, approvals and stops across distinct applications', async () => {
    const { host, backend, registerEmergencyStop, unregister } = fixture();
    const open = (n: number) => host.handle(request(`s${n}`, 'activate', background(n)));
    expect(await Promise.all([open(1), open(2)])).toMatchObject([
      { ok: true, result: { execution: 'background', grantId: 'id-1' } },
      { ok: true, result: { execution: 'background', grantId: 'id-3' } },
    ]);
    expect(registerEmergencyStop).toHaveBeenCalledOnce();
    for (const operation of ['observe', 'stop', 'act'] as const)
      expect(await host.handle(request('s2', operation, { grantId: 'id-1' }))).toMatchObject({ ok: false });
    for (const session of ['s1', 's2'])
      expect(await host.handle(request(session, 'status'))).toMatchObject({ result: { ownedBySession: true } });
    expect(await host.handle(request('s1', 'stop', { grantId: 'id-1' }))).toMatchObject({ ok: true });
    expect(unregister).not.toHaveBeenCalled();
    expect(await host.handle(request('s2', 'observe', { grantId: 'id-3' }))).toMatchObject({ ok: true });
    expect(await open(1)).toMatchObject({ ok: false, code: 'stale_request' });
    registerEmergencyStop.mock.calls[0]![0]();
    expect(unregister).toHaveBeenCalledOnce();
    expect(backend.stop).toHaveBeenCalledTimes(2);
    expect(await host.handle(request('s2', 'observe', { grantId: 'id-3' }))).toMatchObject({ ok: false });
  });

  it('keeps process, bundle, window, session and foreground access exclusive', async () => {
    const { host, backend } = fixture();
    await host.handle(request('s1', 'activate', background(1)));
    const second = background(2);
    for (const patch of [{ bundleId: 'COM.EXAMPLE.APP1' }, { processId: 101 }, { windowId: '1' }]) {
      expect(
        await host.handle(request('s2', 'activate', { ...second, target: { ...second.target, ...patch } })),
      ).toMatchObject({ ok: false, code: 'busy_in_another_session' });
    }
    for (const access of [
      ['see', 'record'],
      ['see', 'hear'],
    ])
      expect(await host.handle(request('s2', 'activate', { ...second, access }))).toMatchObject({ ok: false });
    expect(await host.handle(request('s2', 'activate', { ...second, target: { scope: 'desktop' } }))).toMatchObject({
      ok: false,
    });
    expect(await host.handle(request('s2', 'activate', activation()))).toMatchObject({
      ok: false,
      code: 'busy_in_another_session',
    });
    expect(await host.handle(request('s1', 'activate', second))).toMatchObject({ ok: false });
    expect(backend.activate).toHaveBeenCalledOnce();
    await host.stopActive();
    expect(await host.handle(request('s2', 'activate', activation()))).toMatchObject({ ok: true });
    expect(await host.handle(request('s1', 'activate', second))).toMatchObject({
      ok: false,
      code: 'busy_in_another_session',
    });
    await host.stopActive();
  });

  it('allows overlapping reads, orders native mutations and cancels queued work on emergency stop', async () => {
    const { host, backend } = fixture();
    await host.handle(request('s1', 'activate', background(1)));
    await host.handle(request('s2', 'activate', background(2)));
    let finish!: () => void;
    const hold = () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      });
    vi.mocked(backend.observe).mockImplementationOnce(hold);
    const first = host.handle(request('s1', 'observe', { grantId: 'id-1' }));
    await vi.waitFor(() => expect(backend.observe).toHaveBeenCalledOnce());
    expect(await host.handle(request('s2', 'observe', { grantId: 'id-3' }))).toMatchObject({ ok: true });
    finish();
    await first;
    vi.mocked(backend.act).mockImplementationOnce(hold);
    const write = (n: number) =>
      host.handle(
        request(`s${n}`, 'act', {
          grantId: n === 1 ? 'id-1' : 'id-3',
          sequence: 1,
          action: { kind: 'expand', elementRef: '1', snapshotId: 'snap' },
        }),
      );
    const writing = write(1);
    await vi.waitFor(() => expect(backend.act).toHaveBeenCalledOnce());
    const waiting = write(2);
    const pending = host.handle(request('s3', 'activate', background(3)));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(backend.act).toHaveBeenCalledOnce();
    await host.stopActive();
    finish();
    expect(await Promise.all([writing, waiting, pending])).toMatchObject([{ ok: false }, { ok: false }, { ok: false }]);
    expect(backend.act).toHaveBeenCalledOnce();
    expect(backend.activate).toHaveBeenCalledTimes(2);
    expect(backend.stop).toHaveBeenCalledTimes(2);
  });

  it('refuses non-background effects before dispatch and keeps expiry per grant', async () => {
    const { host, backend, advance } = fixture();
    await host.handle(request('s1', 'activate', { ...background(1), durationSeconds: 30 }));
    await host.handle(request('s2', 'activate', background(2)));
    for (const input of [
      { kind: 'focus' },
      { kind: 'press' },
      { kind: 'type', text: 'ignored' },
      { kind: 'perform', action: 'AXRaise' },
      { kind: 'enter_fullscreen' },
      { kind: 'exit_fullscreen' },
      { kind: 'set_value', sensitiveBundleId: 'com.example.app1', value: 'private' },
    ]) {
      const action = { ...input, elementRef: '1', snapshotId: 'snap' };
      expect(await host.handle(request('s1', 'act', { grantId: 'id-1', sequence: 1, action }))).toMatchObject({
        ok: false,
        code: 'unsupported_action',
      });
    }
    expect(backend.act).not.toHaveBeenCalled();
    advance(31_000);
    expect(await host.handle(request('s1', 'status'))).toMatchObject({ result: { ownedBySession: false } });
    expect(await host.handle(request('s2', 'status'))).toMatchObject({ result: { ownedBySession: true } });
    await host.revoke('disabled');
    expect(backend.stop).toHaveBeenCalledTimes(2);
  });
});

describe('ComputerUseHost', () => {
  it('registers only for an active grant and ignores a stale shortcut callback', async () => {
    const { host, backend, registerEmergencyStop, unregister } = fixture();
    const availability = vi.fn();
    host.subscribeAvailability(availability);
    await host.handle(request('session-a', 'status'));
    expect(registerEmergencyStop).not.toHaveBeenCalled();
    await host.handle(request('session-a', 'activate', activation()));
    expect(registerEmergencyStop).toHaveBeenCalledOnce();
    expect(availability).not.toHaveBeenCalled();
    const [stop] = registerEmergencyStop.mock.calls[0]!;
    stop();
    expect(unregister).toHaveBeenCalledOnce();
    expect(backend.stop).toHaveBeenCalledWith(expect.objectContaining({ reason: 'desktop_emergency_stop' }));
    expect(host.enabled).toBe(true);
    expect(availability).toHaveBeenCalledOnce();

    await host.handle(request('session-a', 'activate', activation(60, 'confirmation-2')));
    stop();
    expect(backend.stop).toHaveBeenCalledOnce();
    await host.stopActive();
    expect(unregister).toHaveBeenCalledTimes(2);
  });

  it('preserves the menu stop path when the global shortcut is unavailable', async () => {
    const { host, backend, registerEmergencyStop, unregister, onNotice } = fixture();
    registerEmergencyStop.mockReturnValueOnce(undefined);
    expect(await host.handle(request('session-a', 'activate', activation()))).toMatchObject({ ok: true });
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('Stop Computer Use'));
    expect(await host.stopActive()).toBe(true);
    expect(backend.stop).toHaveBeenCalledOnce();
    expect(unregister).not.toHaveBeenCalled();
  });

  it.each(['requested', 'settings notification', 'settings discovered by IPC', 'disconnect', 'shutdown'])(
    'removes the shortcut on %s',
    async (path) => {
      const { host, unregister, setEnabled } = fixture();
      await host.handle(request('session-a', 'activate', activation()));
      if (path === 'requested') await host.handle(request('session-a', 'stop', { grantId: 'id-1' }));
      if (path === 'settings notification') {
        setEnabled(false);
        await host.refreshAvailability();
      }
      if (path === 'settings discovered by IPC') {
        setEnabled(false);
        await host.handle(request('session-a', 'status'));
      }
      if (path === 'disconnect') await host.revoke('headless_disconnected');
      if (path === 'shutdown') await host.revoke('desktop_stopping');
      expect(unregister).toHaveBeenCalledOnce();
      expect(await host.stopActive()).toBe(false);
      expect(unregister).toHaveBeenCalledOnce();
    },
  );

  it('preserves an uncertain action outcome in the Desktop response', async () => {
    const { host, backend } = fixture();
    vi.mocked(backend.act).mockRejectedValueOnce(
      new ComputerUseBackendError({ code: 'outcome_uncertain', message: 'Delivery unknown.' }),
    );
    await host.handle(request('session-a', 'activate', activation()));
    try {
      const action = { kind: 'press', snapshotId: 'snapshot-1', elementRef: 'button-1' };
      expect(await host.handle(request('session-a', 'act', { grantId: 'id-1', sequence: 1, action }))).toMatchObject({
        ok: false,
        code: 'outcome_uncertain',
        error: 'Delivery unknown.',
      });
    } finally {
      await host.stopActive();
    }
  });
  it('passes the private sensitive recipient only on bounded set_value actions', async () => {
    const { host, backend } = fixture();
    await host.handle(request('session-a', 'activate', activation()));
    try {
      const action = {
        kind: 'set_value',
        snapshotId: 'snapshot-1',
        elementRef: 'field-1',
        value: 'synthetic-secret',
        sensitiveBundleId: 'com.example.fixture',
      };
      expect(
        await host.handle(
          request('session-a', 'act', { grantId: 'id-1', sequence: 1, action: { ...action, sensitiveBundleId: 1 } }),
        ),
      ).toMatchObject({ ok: false });
      expect(backend.act).not.toHaveBeenCalled();
      expect(await host.handle(request('session-a', 'act', { grantId: 'id-1', sequence: 1, action }))).toMatchObject({
        ok: true,
      });
      expect(backend.act).toHaveBeenCalledWith(expect.objectContaining({ payload: action }));
      expect(
        await host.handle(
          request('session-a', 'act', {
            grantId: 'id-1',
            sequence: 2,
            action: {
              kind: 'press',
              snapshotId: 'snapshot-1',
              elementRef: 'button-1',
              sensitiveBundleId: 'com.example.fixture',
            },
          }),
        ),
      ).toMatchObject({ ok: false });
    } finally {
      await host.stopActive();
    }
  });
  it('activates an explicitly approved whole desktop without a local alert or window chooser', async () => {
    const { host, backend } = fixture();
    backend.selectTarget = vi.fn();
    expect(
      await host.handle(request('s1', 'activate', { ...activation(), target: { scope: 'desktop', processId: 1 } })),
    ).toMatchObject({ ok: false });
    expect(
      await host.handle(request('s1', 'activate', { ...activation(), target: { scope: 'desktop' } })),
    ).toMatchObject({ ok: true });
    expect(backend.selectTarget).not.toHaveBeenCalled();
    expect(backend.activate).toHaveBeenCalledWith(
      expect.objectContaining({ payload: expect.objectContaining({ target: { scope: 'desktop' } }) }),
    );
    await host.stopActive();
  });

  it('accepts trace consent only as a boolean on an approved window', async () => {
    const { host, backend } = fixture();
    expect(await host.handle(request('s1', 'activate', { ...activation(), traceConsent: 'yes' }))).toMatchObject({
      ok: false,
    });
    expect(
      await host.handle(
        request('s1', 'activate', { ...activation(60, 'c2'), target: { scope: 'desktop' }, traceConsent: true }),
      ),
    ).toMatchObject({ ok: false });
    expect(backend.activate).not.toHaveBeenCalled();
    expect(await host.handle(request('s1', 'activate', { ...activation(60, 'c3'), traceConsent: true }))).toMatchObject(
      { ok: true },
    );
    expect(backend.activate).toHaveBeenCalledWith(
      expect.objectContaining({ payload: expect.objectContaining({ traceConsent: true }) }),
    );
    await host.stopActive();
  });
  it('refuses actions when the person approved seeing only', async () => {
    const { host, backend } = fixture();
    const action = { kind: 'press', snapshotId: 'snapshot-1', elementRef: 'button-1' };
    expect(await host.handle(request('s1', 'activate', { ...activation(), access: ['see'] }))).toMatchObject({
      ok: true,
    });
    expect(await host.handle(request('s1', 'observe', { grantId: 'id-1' }))).toMatchObject({ ok: true });
    expect(await host.handle(request('s1', 'act', { grantId: 'id-1', sequence: 1, action }))).toMatchObject({
      ok: false,
      error: 'The person approved seeing only.',
    });
    expect(backend.act).not.toHaveBeenCalled();
    await host.stopActive();
    const control = { ...activation(60, 'c2'), access: ['see', 'control'] };
    expect(await host.handle(request('s1', 'activate', control))).toMatchObject({ ok: true });
    expect(await host.handle(request('s1', 'act', { grantId: 'id-3', sequence: 1, action }))).toMatchObject({
      ok: true,
    });
    await host.stopActive();
  });
  it('hears only when the person approved hearing', async () => {
    const { host, backend } = fixture();
    const hear = vi.fn(async () => ({ sound: 'UklGRg==' }));
    backend.hear = hear;
    await host.handle(request('s1', 'activate', { ...activation(), access: ['see', 'control'] }));
    expect(await host.handle(request('s1', 'observe', { grantId: 'id-1', hear: true }))).toMatchObject({
      ok: false,
      error: 'The person did not approve hearing this Mac.',
    });
    expect(hear).not.toHaveBeenCalled();
    await host.stopActive();
    await host.handle(request('s1', 'activate', { ...activation(60, 'c2'), access: ['see', 'control', 'hear'] }));
    expect(await host.handle(request('s1', 'observe', { grantId: 'id-3', hear: true }))).toMatchObject({
      ok: true,
      result: { snapshotId: 'snapshot-1', sound: 'UklGRg==' },
    });
    expect(hear).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', grantId: 'id-3', on: true });
    expect(await host.handle(request('s1', 'observe', { grantId: 'id-3' }))).not.toHaveProperty('result.sound');
    expect(hear).toHaveBeenCalledOnce();
    await host.stopActive();
  });
  it("refuses macOS security windows but not Po's own", async () => {
    const { host, backend } = fixture();
    for (const [index, bundleId] of ['com.apple.Passwords', 'com.apple.SecurityAgent'].entries()) {
      const base = activation(60, 'own-' + String(index));
      const outcome = await host.handle(
        request('s1', 'activate', { ...base, target: { ...base.target, bundleId }, access: ['see'] }),
      );
      expect(outcome).toMatchObject({ ok: false, error: expect.stringContaining('security windows') });
    }
    expect(backend.activate).not.toHaveBeenCalled();
    const own = activation(60, 'po');
    expect(
      await host.handle(
        request('s1', 'activate', { ...own, target: { ...own.target, bundleId: 'ai.agimon.po' }, access: ['see'] }),
      ),
    ).toMatchObject({ ok: true });
    await host.stopActive();
  });
  it('refuses an unclear access list and trace consent without a recording', async () => {
    const { host, backend } = fixture();
    for (const [index, access] of [[], 'see', ['control'], ['see', 'see'], ['see', 'admin']].entries())
      expect(
        await host.handle(request('s1', 'activate', { ...activation(60, 'bad-' + String(index)), access })),
      ).toMatchObject({ ok: false });
    expect(
      await host.handle(
        request('s1', 'activate', { ...activation(60, 'trace'), access: ['see', 'control'], traceConsent: true }),
      ),
    ).toMatchObject({ ok: false });
    expect(backend.activate).not.toHaveBeenCalled();
  });
  it('activates a window without trace consent when the field is absent', async () => {
    const { host, backend } = fixture();
    expect(await host.handle(request('s1', 'activate', activation()))).toMatchObject({ ok: true });
    expect(vi.mocked(backend.activate).mock.calls[0]![0].payload).not.toHaveProperty('traceConsent');
    await host.stopActive();
  });
  it('does not choose a target on the Mac for an approved request', async () => {
    const { host, backend } = fixture();
    backend.selectTarget = vi.fn();
    expect(await host.handle(request('s1', 'activate', { ...activation(), target: undefined }))).toMatchObject({
      ok: false,
    });
    expect(backend.selectTarget).not.toHaveBeenCalled();
    expect(backend.activate).not.toHaveBeenCalled();
  });

  it('publishes opt-in changes without polling and stops a grant immediately on disable', async () => {
    const { host, backend, setEnabled } = fixture();
    const listener = vi.fn();
    const unsubscribe = host.subscribeAvailability(listener);
    await host.refreshAvailability();
    expect(listener).not.toHaveBeenCalled();
    expect(host.enabled).toBe(true);
    await host.handle(request('session-a', 'activate', activation()));
    setEnabled(false);
    await host.refreshAvailability();
    expect(host.enabled).toBe(false);
    expect(listener).toHaveBeenCalled();
    expect(backend.stop).toHaveBeenCalledOnce();
    setEnabled(true);
    await host.refreshAvailability();
    expect(host.enabled).toBe(true);
    unsubscribe();
    listener.mockClear();
    await host.revoke('test-shutdown');
    await host.revoke('repeated-shutdown');
    expect(host.enabled).toBe(false);
    expect(listener).not.toHaveBeenCalled();
    expect(backend.stop).toHaveBeenCalledOnce();
  });

  it('fails closed when the global configuration cannot be read', () => {
    const { backend } = fixture();
    const host = new ComputerUseHost({
      backend,
      hostGeneration: 'host',
      now: () => 1000,
      newId: () => 'id',
      enabled: () => {
        throw new Error('Unreadable configuration');
      },
    });
    expect(host.enabled).toBe(false);
  });

  it('validates observation options before invoking the native backend', async () => {
    const { host, backend } = fixture();
    await host.handle(request('session-a', 'activate', activation()));
    expect(
      await host.handle(request('session-a', 'observe', { grantId: 'id-1', includeScreenshot: 'false' })),
    ).toMatchObject({ ok: false });
    expect(await host.handle(request('session-a', 'observe', { grantId: 'id-1', extra: true }))).toMatchObject({
      ok: false,
    });
    expect(backend.observe).not.toHaveBeenCalled();
    expect(
      await host.handle(request('session-a', 'observe', { grantId: 'id-1', includeScreenshot: false })),
    ).toMatchObject({ ok: true });
    expect(backend.observe).toHaveBeenCalledWith(
      expect.objectContaining({ payload: { grantId: 'id-1', includeScreenshot: false } }),
    );
    await host.stopActive();
  });

  it('binds one grant to the activating session and rejects a second session', async () => {
    const { host } = fixture();
    const activated = await host.handle(request('session-a', 'activate', activation()));
    expect(activated).toMatchObject({ ok: true, result: { grantId: 'id-1', runId: 'id-2' } });

    const busy = await host.handle(request('session-b', 'activate', activation(60, 'confirmation-2')));
    expect(busy).toMatchObject({ ok: false, code: 'busy_in_another_session' });
  });

  it('fails closed and stops an active grant when the global setting is disabled', async () => {
    const { backend, host, setEnabled } = fixture();
    expect(await host.handle(request('session-a', 'activate', activation()))).toMatchObject({ ok: true });

    setEnabled(false);

    expect(await host.handle(request('session-a', 'status'))).toMatchObject({
      ok: true,
      result: { available: false, busy: false },
    });
    expect(backend.stop).toHaveBeenCalledWith(expect.objectContaining({ reason: 'global_setting_disabled' }));
    expect(await host.handle(request('session-a', 'targets'))).toMatchObject({
      ok: false,
      code: 'desktop_unavailable',
    });
  });
  it('rejects stale and replayed activation confirmations', async () => {
    const { host } = fixture();
    const expired = { ...activation(), confirmationExpiresAt: 999 };
    expect(await host.handle(request('session-a', 'activate', expired))).toMatchObject({ ok: false });

    expect(await host.handle(request('session-a', 'activate', activation()))).toMatchObject({ ok: true });
    expect(await host.handle(request('session-a', 'stop', { grantId: 'id-1' }))).toMatchObject({ ok: true });
    expect(await host.handle(request('session-a', 'activate', activation()))).toMatchObject({
      ok: false,
      code: 'stale_request',
    });
  });

  it.each([
    ['missing payload', undefined],
    ['unsupported activation field', { ...activation(), extra: true }],
    ['missing approval', { ...activation(), confirmedAt: undefined }],
    ['approval before creation', { ...activation(), confirmedAt: 999 }],
    ['approval in the future', { ...activation(), confirmedAt: 7000 }],
    ['approval after expiry', { ...activation(), confirmedAt: 121_000 }],
    ['zero duration', activation(0)],
    ['excessive duration', activation(1801)],
    ['future confirmation', { ...activation(), createdAt: 7000 }],
    ['inverted confirmation window', { ...activation(), confirmationExpiresAt: 1000 }],
    ['oversized confirmation window', { ...activation(), confirmationExpiresAt: 122_001 }],
    ['missing target', { ...activation(), target: undefined }],
    ['invalid process', { ...activation(), target: { ...activation().target, processId: 0 } }],
    ['unsupported target field', { ...activation(), target: { ...activation().target, x: 1 } }],
    ['missing caller', { ...activation(), caller: undefined }],
    ['local caller', { ...activation(), caller: { locality: 'local', stepUp: 'not-required' } }],
    [
      'remote caller',
      { ...activation(), caller: { locality: 'remote', deviceId: 'device-1', stepUp: 'not-required' } },
    ],
    ['missing approval id', { ...activation(), caller: { locality: 'approval' } }],
  ])('rejects %s before native activation', async (_name, payload) => {
    const { backend, host } = fixture();
    expect(await host.handle(request('session-a', 'activate', payload))).toMatchObject({
      ok: false,
      code: 'invalid_request',
    });
    expect(backend.activate).not.toHaveBeenCalled();
  });

  it('accepts an approval-origin caller', async () => {
    const test = fixture();
    expect(await test.host.handle(request('session-a', 'activate', activation()))).toMatchObject({ ok: true });
    expect(test.backend.activate).toHaveBeenCalledOnce();
    await test.host.stopActive();
  });

  it('revokes an active grant immediately on a configuration notification', async () => {
    const test = fixture();
    await test.host.handle(request('session-a', 'activate', activation()));
    const changed = vi.fn();
    const unsubscribe = test.host.subscribeAvailability(changed);
    test.setEnabled(false);
    await test.host.refreshAvailability();
    expect(test.host.enabled).toBe(false);
    expect(test.backend.stop).toHaveBeenCalledWith(expect.objectContaining({ reason: 'global_setting_disabled' }));
    expect(changed).toHaveBeenCalled();
    test.setEnabled(true);
    await test.host.refreshAvailability();
    expect(test.host.enabled).toBe(true);
    expect(await test.host.handle(request('session-a', 'observe', { grantId: 'id-1' }))).toMatchObject({ ok: false });
    unsubscribe();
  });

  it('rejects an in-app approval that expired before reaching Desktop', async () => {
    const test = fixture();
    test.advance(120_001);
    expect(await test.host.handle(request('session-a', 'activate', activation()))).toMatchObject({ ok: false });
    expect(test.backend.activate).not.toHaveBeenCalled();
  });
  it('executes only validated semantic actions in sequence', async () => {
    const { backend, host } = fixture();
    await host.handle(request('session-a', 'activate', activation()));
    const actions = [
      { kind: 'press', snapshotId: 'snapshot-1', elementRef: 'button-1' },
      { kind: 'focus', snapshotId: 'snapshot-2', elementRef: 'field-1' },
      { kind: 'set_value', snapshotId: 'snapshot-3', elementRef: 'field-1', value: '' },
      {
        kind: 'scroll',
        snapshotId: 'snapshot-4',
        elementRef: 'list-1',
        direction: 'down',
        amount: 'page',
      },
    ];
    for (const [index, action] of actions.entries()) {
      expect(
        await host.handle(request('session-a', 'act', { grantId: 'id-1', sequence: index + 1, action })),
      ).toMatchObject({ ok: true });
    }
    expect(backend.act).toHaveBeenCalledTimes(4);
  });

  it('accepts perform and launch only in their exact shapes', async () => {
    const { backend, host } = fixture();
    await host.handle(request('session-a', 'activate', activation()));
    const act = (sequence: number, action: unknown) =>
      host.handle(request('session-a', 'act', { grantId: 'id-1', sequence, action }));
    expect(
      await act(1, { kind: 'perform', snapshotId: 'snapshot-1', elementRef: 'item-1', action: 'AXShowMenu' }),
    ).toMatchObject({ ok: true });
    expect(await act(2, { kind: 'launch', app: 'com.openai.chat' })).toMatchObject({ ok: true });
    expect(
      await act(3, { kind: 'perform', snapshotId: 'snapshot-1', elementRef: 'item-1', action: 'rm -rf' }),
    ).toMatchObject({ ok: false });
    expect(await act(3, { kind: 'launch', app: 'com.openai.chat', snapshotId: 'snapshot-1' })).toMatchObject({
      ok: false,
    });
    expect(backend.act).toHaveBeenCalledTimes(2);
  });

  it('keeps directional full screen actions on desktop grants and refuses extra payload fields', async () => {
    for (const desktop of [true, false]) {
      const { backend, host } = fixture();
      const grant = desktop ? { ...activation(), target: { scope: 'desktop' } } : activation();
      expect(await host.handle(request('session-a', 'activate', grant))).toMatchObject({ ok: true });
      const act = (sequence: number, action: unknown) =>
        host.handle(request('session-a', 'act', { grantId: 'id-1', sequence, action }));
      const ref = { snapshotId: 'snapshot-1', elementRef: 'item-1' };
      expect(await act(1, { kind: 'enter_fullscreen', ...ref, value: 'bad' })).toMatchObject({ ok: false });
      expect(await act(1, { kind: 'enter_fullscreen', ...ref })).toMatchObject({ ok: desktop });
      expect(await act(2, { kind: 'exit_fullscreen', ...ref })).toMatchObject({ ok: desktop });
      expect(backend.act).toHaveBeenCalledTimes(desktop ? 2 : 0);
    }
  });

  it('requires one observed input per key and forwards the assertion unchanged', async () => {
    const { backend, host } = fixture();
    await host.handle(request('session-a', 'activate', { ...activation(), target: { scope: 'desktop' } }));
    const action = { kind: 'key_press', snapshotId: 's', elementRef: 'field', key: 'Tab', text: '' };
    const send = (sequence: number, input: unknown) =>
      host.handle(request('session-a', 'act', { grantId: 'id-1', sequence, action: input }));
    expect(await send(1, action)).toMatchObject({ ok: false });
    vi.mocked(backend.observe).mockResolvedValueOnce({
      snapshotId: 's',
      elements: [
        {
          ref: 'field',
          role: 'AXTextArea',
          enabled: true,
          secure: false,
          focused: true,
          actions: ['key_press'],
          value: '',
        },
      ],
    });
    await host.handle(request('session-a', 'observe', { grantId: 'id-1' }));
    for (const change of [{ key: 'Return' }, { value: '' }, { text: ' ' }, { snapshotId: 'old' }])
      expect(await send(1, { ...action, ...change })).toMatchObject({ ok: false });
    expect(await send(1, action)).toMatchObject({ ok: true });
    expect(await send(2, action)).toMatchObject({ ok: false });
    expect(backend.act).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ payload: action }));
  });

  it('validates the outline snapshot flag and the extra semantic actions', async () => {
    const { backend, host } = fixture();
    await host.handle(request('session-a', 'activate', activation()));
    const act = (sequence: number, action: unknown) =>
      host.handle(request('session-a', 'act', { grantId: 'id-1', sequence, action }));
    const ref = { snapshotId: 'snapshot-1', elementRef: 'item-1' };
    expect(await host.handle(request('session-a', 'observe', { grantId: 'id-1', skeleton: true }))).toMatchObject({
      ok: true,
    });
    expect(await host.handle(request('session-a', 'observe', { grantId: 'id-1', skeleton: 'yes' }))).toMatchObject({
      ok: false,
    });
    let sequence = 0;
    for (const kind of ['expand', 'collapse', 'toggle', 'check', 'uncheck', 'scroll_to'])
      expect(await act(++sequence, { kind, ...ref })).toMatchObject({ ok: true });
    expect(await act(++sequence, { kind: 'select', ...ref, value: 'Two' })).toMatchObject({ ok: true });
    expect(await act(++sequence, { kind: 'type', ...ref, text: 'hi' })).toMatchObject({ ok: true });
    expect(await act(++sequence, { kind: 'scroll', ...ref, direction: 'down', amount: 25 })).toMatchObject({
      ok: true,
    });
    expect(backend.act).toHaveBeenCalledTimes(9);
    for (const bad of [
      { kind: 'type', ...ref, value: 'hi' },
      { kind: 'select', ...ref },
      { kind: 'toggle', ...ref, value: 'x' },
      { kind: 'scroll', ...ref, direction: 'down', amount: 101 },
      { kind: 'scroll', ...ref, direction: 'down', amount: 1.5 },
    ])
      expect(await act(sequence + 1, bad)).toMatchObject({ ok: false });
    expect(backend.act).toHaveBeenCalledTimes(9);
  });

  it('passes only bounded observation queries to the backend', async () => {
    const { backend, host } = fixture();
    await host.handle(request('session-a', 'activate', activation()));
    const query = { grantId: 'id-1', root: 'dock', label: 'chat', role: 'AXButton', offset: 0, limit: 50 };
    expect(await host.handle(request('session-a', 'observe', query))).toMatchObject({ ok: true });
    expect(backend.observe).toHaveBeenCalledWith(expect.objectContaining({ payload: query }));
    expect(await host.handle(request('session-a', 'observe', { grantId: 'id-1', offset: 1.5 }))).toMatchObject({
      ok: false,
    });
    expect(
      await host.handle(request('session-a', 'observe', { grantId: 'id-1', label: 'x'.repeat(257) })),
    ).toMatchObject({ ok: false });
  });
  it('reports native status and target enumeration', async () => {
    const { host } = fixture();
    expect(await host.handle(request('session-a', 'status'))).toMatchObject({ ok: true, result: { busy: false } });
    expect(await host.handle(request('session-a', 'targets'))).toMatchObject({ ok: true });
  });

  it('rejects cross-session observation and stale action sequences', async () => {
    const { host } = fixture();
    await host.handle(request('session-a', 'activate', activation()));

    const foreign = await host.handle(request('session-b', 'observe', { grantId: 'id-1' }));
    expect(foreign).toMatchObject({ ok: false });

    // A cancelled request can leave a gap, so 2 is fine. Repeating it is not.
    const action = { kind: 'press', snapshotId: 'snapshot-1', elementRef: 'button-1' };
    const act = () => host.handle(request('session-a', 'act', { grantId: 'id-1', sequence: 2, action }));
    expect(await act()).toMatchObject({ ok: true });
    const stale = await act();
    expect(stale).toMatchObject({ ok: false, code: 'invalid_request' });
  });

  it('rejects coordinate and unsupported action fields before reaching the backend', async () => {
    const { backend, host } = fixture();
    await host.handle(request('session-a', 'activate', activation()));

    const result = await host.handle(
      request('session-a', 'act', {
        grantId: 'id-1',
        sequence: 1,
        action: { kind: 'press', snapshotId: 'snapshot-1', elementRef: 'button-1', x: 10, y: 20 },
      }),
    );

    expect(result).toMatchObject({ ok: false, code: 'invalid_request' });
    expect(backend.act).not.toHaveBeenCalled();
  });
  it('keeps a grant without a duration until it is stopped', async () => {
    const { backend, host, advance } = fixture();
    const unlimited = { ...activation(), durationSeconds: undefined };
    expect(await host.handle(request('session-a', 'activate', unlimited))).toMatchObject({ ok: true });
    advance(45 * 60_000);
    expect(await host.handle(request('session-a', 'status'))).toMatchObject({
      ok: true,
      result: { busy: true, ownedBySession: true },
    });
    expect(backend.stop).not.toHaveBeenCalled();
    expect(await host.handle(request('session-a', 'stop', { grantId: 'id-1' }))).toMatchObject({
      ok: true,
      result: { stopped: true },
    });
  });

  it('expires and revokes the active grant before reporting status', async () => {
    const { backend, host, advance, unregister } = fixture();
    await host.handle(request('session-a', 'activate', activation(1)));
    advance(1001);

    const status = await host.handle(request('session-a', 'status'));
    expect(status).toMatchObject({ ok: true, result: { busy: false } });
    expect(backend.stop).toHaveBeenCalledWith(expect.objectContaining({ reason: 'expired' }));
    expect(unregister).toHaveBeenCalledOnce();
    expect(await host.handle(request('session-a', 'stop', { grantId: 'id-1' }))).toMatchObject({
      ok: true,
      result: { stopped: true },
    });
  });

  it('revokes an expired grant without waiting for another request', async () => {
    vi.useFakeTimers();
    try {
      const { backend, host, advance, unregister } = fixture();
      await host.handle(request('session-a', 'activate', activation(1)));
      advance(1001);
      await vi.advanceTimersByTimeAsync(1001);

      expect(backend.stop).toHaveBeenCalledWith(expect.objectContaining({ reason: 'expired' }));
      expect(unregister).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not execute a request cancelled before it reaches the host queue', async () => {
    const { backend, host } = fixture();
    const controller = new AbortController();
    controller.abort();

    const result = await host.handle(request('session-a', 'targets'), controller.signal);

    expect(result).toMatchObject({ ok: false, code: 'request_cancelled' });
    expect(backend.targets).not.toHaveBeenCalled();
  });

  it('stops an activation that completes after host revocation without relying on cancellation', async () => {
    const { backend, host, registerEmergencyStop } = fixture();
    let finishActivation: (() => void) | undefined;
    vi.mocked(backend.activate).mockImplementation(
      async () =>
        await new Promise<{ recording: boolean }>((resolve) => {
          finishActivation = () => resolve({ recording: true });
        }),
    );
    const pending = host.handle(request('session-a', 'activate', activation()));
    await vi.waitFor(() => expect(finishActivation).toBeTypeOf('function'));

    await host.revoke('headless_disconnected');
    finishActivation?.();

    expect(await pending).toMatchObject({ ok: false, code: 'request_cancelled' });
    expect(backend.stop).toHaveBeenCalledWith(expect.objectContaining({ reason: 'request_cancelled' }));
    expect(registerEmergencyStop).not.toHaveBeenCalled();
  });

  it('supports an idempotent Desktop emergency stop without revoking the host', async () => {
    const { backend, host } = fixture();
    await host.handle(request('session-a', 'activate', activation()));

    expect(await host.stopActive()).toBe(true);
    expect(await host.stopActive()).toBe(false);
    expect(backend.stop).toHaveBeenCalledTimes(1);
    expect(backend.stop).toHaveBeenCalledWith(expect.objectContaining({ reason: 'desktop_emergency_stop' }));
    expect(await host.handle(request('session-a', 'status'))).toMatchObject({
      ok: true,
      result: { busy: false },
    });
  });

  it('preempts an in-flight action during Desktop emergency stop', async () => {
    const { backend, host } = fixture();
    await host.handle(request('session-a', 'activate', activation()));
    let finishAction: (() => void) | undefined;
    vi.mocked(backend.act).mockImplementation(
      async () =>
        await new Promise<{ applied: boolean }>((resolve) => {
          finishAction = () => resolve({ applied: true });
        }),
    );
    const action = host.handle(
      request('session-a', 'act', {
        grantId: 'id-1',
        sequence: 1,
        action: { kind: 'press', snapshotId: 'snapshot-1', elementRef: 'button-1' },
      }),
    );
    await vi.waitFor(() => expect(finishAction).toBeTypeOf('function'));

    expect(await host.stopActive()).toBe(true);
    expect(backend.stop).toHaveBeenCalledWith(expect.objectContaining({ reason: 'desktop_emergency_stop' }));
    finishAction?.();
    expect(await action).toMatchObject({ ok: false, code: 'request_cancelled' });
  });
  it('keeps the host usable after emergency stop finalization fails', async () => {
    const { backend, host } = fixture();
    await host.handle(request('session-a', 'activate', activation()));
    vi.mocked(backend.stop).mockRejectedValueOnce(new Error('recorder failed'));

    await expect(host.stopActive()).rejects.toThrow('recorder failed');
    expect(await host.handle(request('session-a', 'status'))).toMatchObject({
      ok: true,
      result: { busy: false },
    });
  });

  it('revokes on host disconnect', async () => {
    const { backend, host } = fixture();
    await host.handle(request('session-a', 'activate', activation()));
    await host.revoke('headless_disconnected');

    expect(backend.stop).toHaveBeenCalledWith(expect.objectContaining({ reason: 'headless_disconnected' }));
    expect(await host.handle(request('session-a', 'status'))).toMatchObject({ ok: false, code: 'desktop_unavailable' });
  });
});
it.each([true, false])('validates legacy seal acknowledgments and pins the capture epoch: %s', async (valid) => {
  const { host, backend } = fixture();
  backend.control = vi.fn(async () => ({ event: 'seal_ack', epoch: valid ? 2 : 1 }));
  await host.handle(request('session-a', 'activate', activation()));
  const command = {
    ...request('session-a', 'seal', { grantId: 'id-1', minEpoch: 2, keepActiveForInput: true }),
    version: 2,
    type: 'po:computer-use:control',
  } as const;
  try {
    expect(await host.handle(command)).toMatchObject({ ok: valid });
    expect(await host.handle(command)).toMatchObject({ ok: false });
    expect(backend.control).toHaveBeenCalledOnce();
    expect(await host.handle(request('session-a', 'observe', { grantId: 'id-1' }))).toMatchObject({ ok: false });
    expect(backend.observe).not.toHaveBeenCalled();
  } finally {
    await host.stopActive();
  }
});
