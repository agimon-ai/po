import type { PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createCalendarDispatcher } from '../../../src/services/calendarDispatcher';
import { createCalendarExecutors } from '../../../src/services/calendarExecutor';
import { createCalendarOutbox } from '../../../src/services/calendarOutbox';
import { createCalendarOwnerCleanup, readOwnerState } from '../../../src/services/calendarOwnerCleanup';
import type { CalendarOwnerState } from '../../../src/services/calendarOwnerCleanup/type';
import type { CalendarRoot } from '../../../src/services/calendarRoot/type';
import { eventInput, fixtureStore } from './calendarTestSupport';

const owner = { level: 'session' as const, workspaceId: 'ws', sessionId: 'gone' };
const sessionEvent = (patch = {}) =>
  eventInput({ owner, target: { kind: 'existingSession', sessionId: 'gone' }, ...patch });

describe('calendar owner cleanup', () => {
  it('cancels active and paused events of the exact owner, keeps history and others, and repeats safely', async () => {
    const { store, now } = await fixtureStore();
    const onError = vi.fn();
    const cleanup = createCalendarOwnerCleanup({ store, onError });
    const active = await store.create(sessionEvent());
    const paused = await store.update((await store.create(sessionEvent())).id, { status: 'paused' });
    const other = await store.create(sessionEvent({ owner: { ...owner, sessionId: 'kept' } }));
    const workspaceOwned = await store.create(eventInput({ owner: { level: 'workspace', workspaceId: 'ws' } }));
    const claim = (await store.claim(active.id, now()))!;
    await cleanup.ownerDeleted(owner);
    await cleanup.ownerDeleted(owner);
    expect((await store.get(active.id))?.status).toBe('cancelled');
    expect((await store.get(paused.id))?.status).toBe('cancelled');
    expect((await store.get(other.id))?.status).toBe('active');
    expect((await store.get(workspaceOwned.id))?.status).toBe('active');
    expect((await store.getOccurrence(claim.occurrence.id))?.id).toBe(claim.occurrence.id);
    expect(await store.history(active.id)).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();
    await cleanup.workspaceDeleted('ws');
    expect((await store.get(other.id))?.status).toBe('cancelled');
    expect((await store.get(workspaceOwned.id))?.status).toBe('cancelled');
  });

  it('reports failed cleanup and drain waits for it', async () => {
    const { store } = await fixtureStore();
    const onError = vi.fn();
    const event = await store.create(sessionEvent());
    const failing = {
      ...store,
      hostId: store.hostId,
      list: store.list,
      get: store.get,
      update: vi.fn(async () => {
        throw new Error('disk');
      }),
    };
    const cleanup = createCalendarOwnerCleanup({ store: failing, onError });
    void cleanup.ownerDeleted(owner);
    await cleanup.drain();
    expect(onError).toHaveBeenCalled();
    expect((await store.get(event.id))?.status).toBe('active');
  });
});

describe('calendar dispatcher owner guard', () => {
  async function run(state: () => CalendarOwnerState | Promise<CalendarOwnerState>) {
    const { store, now } = await fixtureStore();
    const sessions = {
      create: vi.fn(),
      close: vi.fn(),
      isLive: vi.fn(() => true),
      scopes: vi.fn(() => [{ sessionId: 'gone', workspaceId: 'ws', cwd: '/ws' }]),
      dormant: vi.fn(() => []),
      revive: vi.fn(),
      prompt: vi.fn(async () => ({ settled: Promise.resolve() })),
      release: vi.fn(),
      readExecutionState: vi.fn(async () => ({ isIdle: true, hasPendingMessages: false })),
    } as unknown as PoHubSessionService;
    const onError = vi.fn();
    const cleanup = createCalendarOwnerCleanup({ store, onError });
    const dispatcher = createCalendarDispatcher({
      store,
      sessions,
      executors: createCalendarExecutors(),
      onError,
      ownerState: state,
      cleanup,
    });
    const event = await store.create(sessionEvent());
    const claim = (await store.claim(event.id, now()))!;
    await dispatcher.dispatch(claim.event, claim.occurrence);
    return { store, sessions, dispatcher, claim, event, onError };
  }

  it('cancels the event and skips the work when the owner is deleted, with no launch or prompt', async () => {
    const { store, sessions, dispatcher, claim, event } = await run(() => 'missing');
    expect((await store.get(event.id))?.status).toBe('cancelled');
    expect((await store.getOccurrence(claim.occurrence.id))?.state).not.toBe('succeeded');
    expect(sessions.prompt).not.toHaveBeenCalled();
    expect(sessions.create).not.toHaveBeenCalled();
    expect(dispatcher.hasPending()).toBe(false);
  });

  it('keeps work queued and the event active when the directory is unknown or unreadable', async () => {
    for (const state of [() => 'unknown' as const, () => Promise.reject(new Error('down'))]) {
      const { store, sessions, dispatcher, claim, event } = await run(state);
      expect((await store.get(event.id))?.status).toBe('active');
      expect((await store.getOccurrence(claim.occurrence.id))?.state).toBe('queued');
      expect(sessions.prompt).not.toHaveBeenCalled();
      expect(dispatcher.hasPending()).toBe(true);
    }
  });

  it('runs normally when the owner exists', async () => {
    const { sessions } = await run(() => 'exists');
    expect(sessions.prompt).toHaveBeenCalledTimes(1);
  });
});

describe('owner directory read', () => {
  const dir = (live: string[], asleep: string[], ready?: boolean) => ({
    scopes: () => live.map((sessionId) => ({ sessionId })),
    dormant: () => asleep.map((sessionId) => ({ sessionId })),
    ...(ready === undefined ? {} : { directoryReady: (workspaceId: string) => ready && workspaceId === 'ws' }),
  });
  it('counts sleeping as existing and never calls absence deleted before the directory is ready', () => {
    expect(readOwnerState(dir([], ['gone']), owner, 'h')).toBe('exists');
    expect(readOwnerState(dir(['gone'], []), owner, 'h')).toBe('exists');
    expect(readOwnerState(dir([], []), owner, 'h')).toBe('unknown');
    expect(readOwnerState(dir([], [], false), owner, 'h')).toBe('unknown');
    expect(readOwnerState(dir([], [], true), owner, 'h')).toBe('missing');
    expect(readOwnerState(dir([], [], true), { ...owner, hostId: 'other' }, 'h')).toBe('unknown');
    const broken = {
      scopes: () => {
        throw new Error('x');
      },
      dormant: () => [],
    };
    expect(readOwnerState(broken, owner, 'h')).toBe('unknown');
  });
  it('sessionDeleted cancels only that session id', async () => {
    const { store } = await fixtureStore();
    const cleanup = createCalendarOwnerCleanup({ store, onError: vi.fn() });
    const a = await store.create(sessionEvent());
    const b = await store.create(sessionEvent({ owner: { ...owner, sessionId: 'kept' } }));
    await cleanup.sessionDeleted('gone');
    await cleanup.sessionDeleted('gone');
    expect((await store.get(a.id))?.status).toBe('cancelled');
    expect((await store.get(b.id))?.status).toBe('active');
  });
});

describe('outbox owner guard', () => {
  async function drain(state: 'missing' | 'unknown' | 'exists') {
    const { store, now } = await fixtureStore(':memory:', undefined, { hostId: 'home' });
    const fire = vi.fn(async () => ({
      ok: true as const,
      receipt: { receiptId: 'r', firstAdmission: true, admittedAt: 1, sessionId: 's' },
    }));
    const cleanup = createCalendarOwnerCleanup({ store, onError: vi.fn() });
    const event = await store.create(
      sessionEvent({ target: { kind: 'existingSession', sessionId: 's', hostId: 'dest' } }),
    );
    const claim = (await store.claim(event.id, now()))!;
    const outbox = createCalendarOutbox({
      store,
      client: { hostId: () => 'home', saveGrant: vi.fn(), fire } as never,
      now,
      ownerGone: async (e) => {
        if (state === 'missing') await cleanup.cancelMissing(e);
        return state;
      },
    });
    await outbox.dispatch(claim.event, claim.occurrence);
    return { store, fire, event, claim };
  }
  it('cancels and drops the row when the owner is missing, with no remote fire', async () => {
    const { store, fire, event } = await drain('missing');
    expect(fire).not.toHaveBeenCalled();
    expect((await store.get(event.id))?.status).toBe('cancelled');
    expect(await store.outbox()).toHaveLength(0);
  });
  it('keeps the row and event when the owner is unknown, and fires when it exists', async () => {
    const unknown = await drain('unknown');
    expect(unknown.fire).not.toHaveBeenCalled();
    expect((await unknown.store.get(unknown.event.id))?.status).toBe('active');
    expect(await unknown.store.outbox()).toHaveLength(1);
    expect((await drain('exists')).fire).toHaveBeenCalledTimes(1);
  });
});

describe('lifecycle channel', () => {
  it('cancels through the root only on permanent deletion, never on the generic removal notice', async () => {
    const { default: file } = await import('../../../src/extensions/(backend)/channel/calendar-lifecycle.server');
    const { default: hostRoot } = await import('../../../src/extensions/(backend)/root.server');
    const { store } = await fixtureStore();
    const cleanup = createCalendarOwnerCleanup({ store, onError: vi.fn() });
    const root = {
      sessionDeleted: (id: string) => cleanup.sessionDeleted(id),
      workspaceDeleted: (id: string) => cleanup.workspaceDeleted(id),
    };
    const channel = Effect.runSync(Effect.provideService(file.make, hostRoot.tag, root as unknown as CalendarRoot));
    const source = (channel.start as unknown as () => Record<string, ((id: string) => void) | undefined>)();
    const event = await store.create(sessionEvent());
    expect(source.sessionDeleted).toBeUndefined();
    source.sessionPermanentlyDeleted!('gone');
    await cleanup.drain();
    expect((await store.get(event.id))?.status).toBe('cancelled');
    const workspaceOwned = await store.create(eventInput({ owner: { level: 'workspace', workspaceId: 'ws' } }));
    source.workspaceDeleted!('ws');
    await cleanup.drain();
    expect((await store.get(workspaceOwned.id))?.status).toBe('cancelled');
  });
});
