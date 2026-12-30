import type { SessionLifecycle, SessionRef } from '@agimon-ai/po-core/sessionProtocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { dismissSettingsSwitchCommand, stopAllCommand } from '../../src/web/lib/commands';
import { createReconnectSupervisor, resumeReconnects } from '../../src/web/lib/reconnectSupervisor';
import { isSessionBusy, selectEffectiveSettings } from '../../src/web/lib/sessionLifecycleSelectors';
import { initialSessionState, type SessionState } from '../../src/web/lib/sessionModel';
import { bindSessionProtocol, sendSessionProtocolFrame } from '../../src/web/lib/sessionProtocolCommands';
import {
  abortRun,
  answerDialogValue,
  applySessionFrame,
  applySessionLifecycle,
  sessionStoreFor,
  stopAllRuns,
  submitMessageWithAck,
} from '../../src/web/stores/sessionStore';

const releases: (() => void)[] = [];
afterEach(() => {
  releases.splice(0).forEach((release) => release());
  vi.useRealTimers();
});

function bind(sessionId: string, overrides: Record<string, unknown>): void {
  releases.push(bindSessionProtocol(sessionId, overrides as unknown as SessionRef, vi.fn()));
}

const flush = async (): Promise<void> => {
  for (let index = 0; index < 5; index++) await Promise.resolve();
};

function lifecycle(revision: number, running: boolean): SessionLifecycle {
  return {
    revision,
    paused: false,
    operation: running ? { id: `op-${String(revision)}`, kind: 'prompt', status: 'running' } : null,
    queue: [],
  } as unknown as SessionLifecycle;
}

describe('session protocol encoding', () => {
  it('runs queue edits beside a blocked serial command', async () => {
    let unblock!: () => void;
    const clearQueue = vi.fn(async () => undefined);
    const removeQueued = vi.fn(async () => 'removed');
    const enqueueAutomatic = vi.fn(async () => undefined);
    bind('p1', {
      getState: () => new Promise<void>((resolve) => (unblock = resolve)),
      clearQueue,
      removeQueued,
      enqueueAutomatic,
    });
    sendSessionProtocolFrame('p1', { type: 'get_state' });
    sendSessionProtocolFrame('p1', { type: 'clear_queue' });
    sendSessionProtocolFrame('p1', { type: 'remove_queued', id: 'q1' });
    sendSessionProtocolFrame('p1', { type: 'enqueue_automatic', message: 'later' });
    await flush();
    expect(clearQueue).toHaveBeenCalledOnce();
    expect(removeQueued).toHaveBeenCalledOnce();
    expect(enqueueAutomatic).toHaveBeenCalledOnce();
    unblock();
  });

  it('tunnels dismiss as a cancelled switch answer and Stop all as a reserved abort operation', async () => {
    const extensionUiResponse = vi.fn(async () => undefined);
    const abortOperation = vi.fn(async () => undefined);
    bind('p2', { extensionUiResponse, abortOperation });
    sendSessionProtocolFrame('p2', dismissSettingsSwitchCommand('sw1'));
    sendSessionProtocolFrame('p2', stopAllCommand());
    await flush();
    expect(extensionUiResponse).toHaveBeenCalledWith({ id: 'settings-switch:sw1', cancelled: true });
    expect(abortOperation).toHaveBeenCalledWith({ operationId: 'po.stop_all' });
  });

  it('sends one client request id per action and reuses it on retry', async () => {
    const prompt = vi.fn(async () => undefined);
    bind('p3', { prompt });
    await submitMessageWithAck('hello', [], 'p3');
    await submitMessageWithAck('hello', [], 'p3');
    await submitMessageWithAck('hello', [], 'p3', 'client:retry');
    await submitMessageWithAck('hello', [], 'p3', 'client:retry');
    const ids = prompt.mock.calls.map((call) => (call as unknown as [{ requestId?: string }])[0].requestId);
    expect(ids[0]).toMatch(/^client:/);
    expect(ids[1]).not.toBe(ids[0]);
    expect(ids.slice(2)).toEqual(['client:retry', 'client:retry']);
  });
});

describe('session store lifecycle actions', () => {
  it('abortRun and stopAllRuns return false offline instead of throwing', () => {
    expect(abortRun('offline')).toBe(false);
    expect(stopAllRuns('offline')).toBe(false);
    const abort = vi.fn(async () => undefined);
    bind('online', { abort, abortOperation: vi.fn(async () => undefined) });
    expect(abortRun('online')).toBe(true);
    expect(stopAllRuns('online')).toBe(true);
  });

  it('keeps a dialog open until the answer is acknowledged and surfaces a refusal', async () => {
    let answer!: (value: unknown) => void;
    const extensionUiResponse = vi.fn(
      () =>
        new Promise((resolve, reject) => {
          answer = (value) => (value instanceof Error ? reject(value) : resolve(value));
        }),
    );
    bind('d1', { extensionUiResponse });
    const store = sessionStoreFor('d1');
    store.setState((state) => ({
      ...state,
      dialog: { id: 'ask', method: 'input', title: 'Name' } as SessionState['dialog'],
    }));
    answerDialogValue('ask', 'x', 'd1');
    await flush();
    expect(store.state.dialog?.id).toBe('ask');
    expect(store.state.dialogPendingId).toBe('ask');
    answer(new Error('refused'));
    await flush();
    expect(store.state.dialog?.id).toBe('ask');
    expect(store.state.dialogPendingId).toBeUndefined();
    expect(store.state.dialogError).toBe('refused');
    answerDialogValue('ask', 'y', 'd1');
    await flush();
    answer(undefined);
    await flush();
    expect(store.state.dialog).toBeNull();
    expect(store.state.dialogError).toBeUndefined();
  });

  it('closes a pending dialog when another tab answers it', async () => {
    bind('d2', { extensionUiResponse: () => new Promise(() => undefined) });
    const store = sessionStoreFor('d2');
    store.setState((state) => ({
      ...state,
      dialog: { id: 'ask', method: 'input', title: 'Name' } as SessionState['dialog'],
    }));
    answerDialogValue('ask', 'x', 'd2');
    await flush();
    applySessionFrame('d2', { type: 'extension_ui_answered', id: 'ask' });
    expect(store.state.dialog).toBeNull();
    expect(store.state.dialogPendingId).toBeUndefined();
  });

  it('accepts a lower revision after a restart only on a new binding', () => {
    applySessionLifecycle('r1', lifecycle(42, true));
    expect(sessionStoreFor('r1').state.lifecycle?.revision).toBe(42);
    applySessionLifecycle('r1', lifecycle(1, false));
    expect(sessionStoreFor('r1').state.lifecycle?.revision).toBe(42);
    applySessionLifecycle('r1', lifecycle(1, false), true);
    expect(sessionStoreFor('r1').state.lifecycle?.revision).toBe(1);
    expect(sessionStoreFor('r1').state.streaming).toBe(false);
    applySessionLifecycle('r1', lifecycle(2, true));
    expect(sessionStoreFor('r1').state.lifecycle?.revision).toBe(2);
  });
});

describe('lifecycle selectors', () => {
  it('isSessionBusy prefers the lifecycle operation and falls back to streaming', () => {
    expect(isSessionBusy({ lifecycle: null, streaming: true })).toBe(true);
    expect(isSessionBusy({ lifecycle: lifecycle(1, false), streaming: true })).toBe(false);
    expect(isSessionBusy({ lifecycle: lifecycle(1, true), streaming: false })).toBe(true);
  });

  it('merges committed, pending switch target, and local edits into full-set requests', () => {
    const state: SessionState = {
      ...initialSessionState,
      settingsSwitch: {
        id: 's',
        phase: 'waiting',
        from: { mode: ['plan'], fast: ['false'] },
        to: { mode: [] },
        retryable: true,
      },
    };
    const result = selectEffectiveSettings(state, { mode: [], fast: ['true'] });
    expect(result.values).toEqual({ mode: [], fast: ['true'] });
    expect(result.requests).toEqual([{ axis: 'fast', kind: 'set', values: ['true'] }]);
    const idle = selectEffectiveSettings({ ...initialSessionState, fastMode: true }, { mode: ['goal'] });
    expect(idle.values).toEqual({ fast: ['true'], mode: ['goal'] });
    expect(idle.requests).toEqual([{ axis: 'mode', kind: 'set', values: ['goal'] }]);
  });
});

describe('reconnect supervisor', () => {
  it('backs off with jitter between 700 ms and 30 s, resets on success, and stops for update_required', () => {
    vi.useFakeTimers();
    const attempt = vi.fn();
    const supervisor = createReconnectSupervisor({ attempt, random: () => 0.999 });
    const delays: number[] = [];
    for (let index = 0; index < 8; index++) {
      const before = Date.now();
      supervisor.schedule();
      vi.advanceTimersToNextTimer();
      delays.push(Date.now() - before);
    }
    expect(delays[0]).toBe(700);
    expect(delays.every((delay) => delay >= 700 && delay <= 30_000)).toBe(true);
    expect(delays[1]!).toBeLessThan(1_400);
    supervisor.succeeded();
    const before = Date.now();
    supervisor.schedule();
    vi.advanceTimersToNextTimer();
    expect(Date.now() - before).toBe(700);
    supervisor.schedule();
    supervisor.updateRequired();
    vi.advanceTimersByTime(60_000);
    expect(supervisor.schedule()).toBe(false);
    expect(attempt).toHaveBeenCalledTimes(9);
  });

  it('retries a waiting attempt at once when the app returns to the foreground', () => {
    vi.useFakeTimers();
    const attempt = vi.fn();
    const supervisor = createReconnectSupervisor({ attempt, random: () => 0 });
    supervisor.schedule();
    resumeReconnects();
    expect(attempt).toHaveBeenCalledOnce();
    expect(supervisor.pending).toBe(false);
    supervisor.dispose();
  });
});
