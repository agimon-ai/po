import { sessionsStore, sessionStoreFor, resetSessionStores } from '@agimon-ai/po-web-dashboard/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createSessionTaps, pushAssistantAction, type SessionTapsOptions } from '../../src/app/controllers/sessionTaps';
import type { HostRuntimeState } from '../../src/app/hostRuntimes';
import { a, b, fakeHosts } from './fakeHosts';

const alert = vi.hoisted(() => vi.fn());
vi.mock('react-native', () => ({ Alert: { alert } }));

type Entry = (typeof sessionsStore.state.byId)[string];
const initial = sessionsStore.state;
const list = (id: string, entry: object) =>
  sessionsStore.setState((state) => ({
    ...state,
    byId: { ...state.byId, [id]: { canInteract: true, summary: { id }, ...entry } as unknown as Entry },
  }));
const online = (host: HostRuntimeState['host'], extra: Partial<HostRuntimeState> = {}): HostRuntimeState => ({
  host,
  status: 'connected',
  ...extra,
});

function setup(states: HostRuntimeState[] = [online(a), online(b)]) {
  const { connection, manager, fake } = fakeHosts();
  connection.attach(manager);
  fake.report(states);
  const app = { active: true };
  const presenter = { current: undefined as Parameters<SessionTapsOptions['setPresenter']>[0] };
  const stopRouting = vi.fn();
  const options = {
    connection,
    lifecycle: { active: () => app.active },
    openSession: vi.fn(),
    openObjectives: vi.fn(),
    onNotice: vi.fn(),
    setPresenter: vi.fn((next: typeof presenter.current) => {
      presenter.current = next;
    }),
    startRouting: vi.fn((_routing: Parameters<SessionTapsOptions['startRouting']>[0]) => ({ stop: stopRouting })),
  };
  const taps = createSessionTaps(options);
  return { ...options, app, fake, presenter, stopRouting, taps };
}

const sessionId = `${a.id}/same`;
const tap = { hostRef: a.id, sessionId: 'same', refId: 'req-42' };

beforeEach(() => {
  resetSessionStores();
  sessionsStore.setState(() => initial);
});

describe('createSessionTaps', () => {
  it('opens nothing until routing starts, and nothing after it stops', () => {
    const { openSession, presenter, startRouting, stopRouting, taps } = setup();
    list(sessionId, {});
    taps.open(tap);
    taps.review(tap);
    expect(openSession).not.toHaveBeenCalled();
    const routing = taps.start();
    expect(startRouting).toHaveBeenCalledOnce();
    startRouting.mock.calls[0]![0].openSession(tap);
    expect(openSession).toHaveBeenCalledExactlyOnceWith({ sessionId, title: 'Session' });
    routing.stop();
    expect(stopRouting).toHaveBeenCalledOnce();
    expect(presenter.current).toBeUndefined();
    taps.open(tap);
    expect(openSession).toHaveBeenCalledOnce();
  });

  it('routes a tap for A while B is still reconnecting, by the host that sent it', () => {
    const { openSession, startRouting, taps } = setup([
      { host: a, status: 'connecting' },
      { host: b, status: 'connecting' },
    ]);
    taps.start();
    const router = startRouting.mock.calls[0]![0];
    expect([a.id, b.id, 'unknown'].map((id) => router.hasHost(id))).toEqual([true, true, false]);
    taps.open({ hostRef: a.id, sessionId: 'same' });
    expect(openSession).toHaveBeenLastCalledWith({ sessionId, title: 'Session' });
    list(`${b.id}/same`, { summary: { name: 'Staging' } });
    taps.open({ hostRef: b.id, sessionId: 'same', refKind: 'message', refId: 'm1' });
    expect(openSession).toHaveBeenLastCalledWith({
      sessionId: `${b.id}/same`,
      title: 'Staging',
      refKind: 'message',
      refId: 'm1',
    });
    taps.open({ hostRef: 'unknown', sessionId: 'same' });
    expect(openSession).toHaveBeenCalledTimes(2);
  });

  it('rechecks the origin and session authority when opening exact notice references', () => {
    const { fake, openSession, taps } = setup();
    taps.start();
    list(sessionId, {});
    for (const refKind of ['question', 'approval', 'feedback', 'idle-feedback']) {
      taps.open({ ...tap, refKind });
      expect(openSession).toHaveBeenLastCalledWith({ sessionId, title: 'Session', refKind, refId: tap.refId });
    }
    openSession.mockClear();
    taps.open({ ...tap, sessionId: `${b.id}/same` });
    list(sessionId, { attach: 'refused' });
    taps.open({ ...tap, refKind: 'approval' });
    list(sessionId, { canInteract: false });
    taps.open({ ...tap, refKind: 'question' });
    // A live question opens only while it is still the one being asked.
    list(sessionId, { attach: 'attached' });
    taps.open({ ...tap, refKind: 'question' });
    expect(openSession).not.toHaveBeenCalled();
    sessionStoreFor(sessionId).setState((state) => ({ ...state, dialog: { id: 'req-42' } as typeof state.dialog }));
    taps.open({ ...tap, refKind: 'question' });
    expect(openSession).toHaveBeenCalledOnce();
    fake.report([online(a, { admissionLost: true })]);
    taps.open(tap);
    fake.report([online(a, { status: 'update_required' })]);
    taps.open(tap);
    expect(openSession).toHaveBeenCalledOnce();
  });

  it('opens an approval in Activity only when it is reviewed from an in-app notice', () => {
    const { openSession, taps } = setup();
    taps.start();
    list(sessionId, {});
    taps.review({ ...tap, refKind: 'approval' });
    expect(openSession).toHaveBeenLastCalledWith({ sessionId, title: 'Session', activity: 'approval' });
    taps.review({ ...tap, refKind: 'question' });
    expect(openSession).toHaveBeenLastCalledWith({ sessionId, title: 'Session', refKind: 'question', refId: 'req-42' });
  });

  it('presents in-app notices only in the foreground, for a listed session of the host that sent them', () => {
    const { app, fake, onNotice, presenter, taps } = setup();
    taps.start();
    const notice = { hostRef: a.id, sessionId: 'same', title: 'Input needed', body: 'Which one?' };
    expect(presenter.current!(notice)).toBe(false);
    list(sessionId, {});
    expect(presenter.current!(notice)).toBe(true);
    expect(onNotice).toHaveBeenCalledExactlyOnceWith(notice);
    expect(presenter.current!({ ...notice, sessionId: `${b.id}/same` })).toBe(false);
    app.active = false;
    expect(presenter.current!(notice)).toBe(false);
    app.active = true;
    list(sessionId, { canInteract: false });
    expect(presenter.current!(notice)).toBe(false);
    list(sessionId, {});
    fake.report([online(a, { admissionLost: true })]);
    expect(presenter.current!(notice)).toBe(false);
    expect(onNotice).toHaveBeenCalledOnce();
  });
});

describe('assistant progress navigation', () => {
  const ref = {
    kind: 'approval',
    id: 'r',
    sessionId: 'same',
    expectedRevision: 3,
    title: 'Publish?',
    canResolve: false,
  } as const;

  it('pushes exact reviews above the assistant without waking a dormant session', () => {
    const push = vi.fn();
    list(sessionId, { attach: 'detached', summary: { name: 'Mira', dormant: true } });
    for (const kind of ['approval', 'user_feedback'] as const) {
      pushAssistantAction({ push }, [online(a)], a.id, { ...ref, kind });
      expect(push).toHaveBeenLastCalledWith('Session', {
        sessionId,
        title: 'Mira',
        directReview: true,
        refKind: kind === 'approval' ? kind : 'feedback',
        refId: 'r',
        refRevision: 3,
      });
    }
    pushAssistantAction({ push }, [online(a)], a.id, { ...ref, kind: 'blocker' });
    expect(push).toHaveBeenLastCalledWith('HomeBlocker', {
      hostId: a.id,
      requestIntent: { sessionId: 'same', requestId: 'r', revision: 3 },
    });
    pushAssistantAction({ push }, [online(a)], a.id, { kind: 'delegation', sessionId: 'same', taskId: 'task' });
    expect(push).toHaveBeenLastCalledWith('Session', { sessionId, title: 'Mira' });
  });

  it('says when foreign, unknown, revoked and update-required requests cannot open', () => {
    const push = vi.fn();
    alert.mockClear();
    list(sessionId, {});
    pushAssistantAction({ push }, [online(a)], a.id, { ...ref, sessionId: b.id + '/same' });
    pushAssistantAction({ push }, [online(b)], a.id, ref);
    pushAssistantAction({ push }, [online(a, { admissionLost: true })], a.id, ref);
    pushAssistantAction({ push }, [online(a, { status: 'update_required' })], a.id, ref);
    pushAssistantAction({ push }, [online(a)], a.id, { kind: 'measurement_unavailable', positionId: 'p', count: 1 });
    expect(push).not.toHaveBeenCalled();
    expect(alert.mock.calls).toEqual(Array(4).fill(['This request is unavailable.']));
  });
});
