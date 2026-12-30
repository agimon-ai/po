import type { PoHubChannelHost, PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import type { PoDbHandle } from '@agimon-ai/po-db';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEnvironmentChannel } from '../../src/services/environmentChannel';
import { createEnvironmentStore, type EnvironmentStore } from '../../src/services/environmentStore';
import { ENVIRONMENT_SESSION_CHANNEL, type EnvironmentSessionView } from '../../src/types/environmentSettings';
import { environmentNamespace } from '../support/database';
import { environmentDatabase } from '../support/database';

const S1: PoHubSessionScope = { sessionId: 's1', cwd: '/repo' };
const S2: PoHubSessionScope = { sessionId: 's2', cwd: '/repo' };

let db: PoDbHandle;
let store: EnvironmentStore;

beforeEach(async () => {
  db = await environmentDatabase();
  store = createEnvironmentStore({ db: () => environmentNamespace(db) });
});

afterEach(async () => {
  await db.close();
});

function harness(options: { source?: EnvironmentStore } = { source: store }) {
  const { source } = options;
  const published: { sessionId: string; payload: EnvironmentSessionView }[] = [];
  const host = {
    sessions: () => [S1, S2],
    directEvents: { publish: vi.fn(), subscribe: vi.fn(), close: vi.fn() },
    publish: (sessionId: string, payload: unknown) =>
      published.push({ sessionId, payload: payload as EnvironmentSessionView }),
    requestSessionApi: vi.fn(),
    onNotice: vi.fn(),
  } as unknown as PoHubChannelHost;
  const channel = createEnvironmentChannel(() => source, { runExit: Effect.runPromiseExit });
  const running = channel.start(host);
  const last = (sessionId: string) => published.filter((entry) => entry.sessionId === sessionId).at(-1)?.payload;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  return { channel, running, published, last, settle };
}

describe('environment session channel', () => {
  it('names its frame type and starts each session with the effective profile', async () => {
    const h = harness();
    expect(h.channel.frameType).toBe(ENVIRONMENT_SESSION_CHANNEL);
    expect(h.running.payloadFor(S1)).toEqual({ profiles: [] });
    await h.settle();
    expect(h.last('s1')).toMatchObject({
      active: { key: 'default' },
      source: 'default',
      default: { key: 'default' },
      profiles: [{ key: 'default' }],
    });
    expect(h.running.payloadFor(S1)).toEqual(h.last('s1'));
    h.running.close();
  });

  it('scopes recovery to the admitted host and person, never observers or the shared snapshot', async () => {
    const h = harness();
    h.running.payloadFor(S1);
    await h.settle();
    const connection = {
      connectionId: 'one',
      canInteract: (id: string) => id === 's1',
      humanActor: { kind: 'member' as const, issuer: 'synthetic', subject: 'person' },
    };
    expect(h.channel.perConnection).toBe(true);
    expect(h.last('s1')?.recoveryScope).toBeUndefined();
    expect(h.running.payloadFor(S1, { ...connection, canInteract: () => false })).not.toHaveProperty('recoveryScope');
    const view = h.running.payloadFor(S1, connection) as EnvironmentSessionView;
    expect(view.recoveryScope).toContain(await store.hostIdentity());
    expect(
      h.running.payloadFor(S1, { ...connection, humanActor: { ...connection.humanActor, subject: 'other' } }),
    ).not.toEqual(view);
    h.running.close();
  });

  it('does not publish again when Po asks for the payload after a publish', async () => {
    const h = harness();
    h.running.payloadFor(S1);
    await h.settle();
    const before = h.published.length;
    // Po reads payloadFor for every connection after each publish; publishing there would loop.
    for (let ask = 0; ask < 5; ask++) h.running.payloadFor(S1);
    await h.settle();
    expect(h.published.length).toBe(before);
    h.running.close();
  });

  it('switches only the session the person picked from, then follows the default again', async () => {
    await store.createProfile({
      key: 'production',
      label: 'Production',
      expectedRevision: (await store.snapshot()).revision,
    });
    const h = harness();
    h.running.sessionAdded?.(S1);
    h.running.sessionAdded?.(S2);
    await h.settle();
    const view = h.last('s1')!;
    const production = view.profiles.find((profile) => profile.key === 'production')!;
    expect(h.channel.receive).toBeUndefined();
    await store.switchSession({
      sessionId: 's1',
      requestId: 'one',
      profileId: production.id,
      expectedGeneration: view.generation!,
    });
    await h.settle();
    expect(h.last('s1')).toMatchObject({ active: { key: 'production' }, source: 'session' });
    expect(h.last('s1')!.pending).toBeUndefined();
    expect(h.last('s2')).toMatchObject({ active: { key: 'default' }, source: 'default' });
    await store.switchSession({
      sessionId: 's1',
      requestId: 'two',
      profileId: null,
      expectedGeneration: h.last('s1')!.generation!,
    });
    await h.settle();
    expect(h.last('s1')).toMatchObject({ active: { key: 'default' }, source: 'default' });
    h.running.close();
  });

  it('does not overwrite a new publication with a slow earlier read', async () => {
    const oldView = await store.resolveView('s1');
    let resolveOld!: (value: typeof oldView) => void;
    vi.spyOn(store, 'resolveView').mockReturnValueOnce(
      new Promise((resolve) => {
        resolveOld = resolve;
      }),
    );
    const h = harness();
    h.running.sessionAdded?.(S1);
    await store.switchSession({
      sessionId: 's1',
      requestId: 'pin',
      profileId: oldView.effective.profile.id,
      expectedGeneration: oldView.effective.generation,
    });
    await vi.waitFor(() => expect(h.last('s1')?.source).toBe('session'));
    resolveOld(oldView);
    await h.settle();
    expect(h.published).toHaveLength(1);
    h.running.close();
  });

  it('never regresses published generation even when an older read finishes un-aborted', async () => {
    const oldView = await store.resolveView('s1');
    const h = harness();
    const resolveViewSpy = vi.spyOn(store, 'resolveView');
    let resolveOld!: (value: typeof oldView) => void;
    resolveViewSpy.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveOld = resolve;
      }),
    );
    h.running.sessionAdded?.(S1);
    await store.switchSession({
      sessionId: 's1',
      requestId: 'pin',
      profileId: oldView.effective.profile.id,
      expectedGeneration: oldView.effective.generation,
    });
    await vi.waitFor(() => expect(h.last('s1')?.generation).toBe(oldView.effective.generation + 1));
    const currentCount = h.published.length;
    resolveOld(oldView);
    await h.settle();
    expect(h.last('s1')?.generation).toBe(oldView.effective.generation + 1);
    expect(h.published).toHaveLength(currentCount);
    h.running.close();
  });
  it('republishes tracked sessions when Settings changes the default', async () => {
    await store.createProfile({
      key: 'production',
      label: 'Production',
      expectedRevision: (await store.snapshot()).revision,
    });
    const h = harness();
    h.running.sessionAdded?.(S1);
    await h.settle();
    const snapshot = await store.snapshot();
    const production = snapshot.profiles.find((profile) => profile.key === 'production')!;
    await store.setDefault(production.id, snapshot.revision);
    await h.settle();
    expect(h.last('s1')).toMatchObject({ active: { key: 'production' }, source: 'default' });
    h.running.sessionRemoved?.('s1');
    await store.setDefault(snapshot.default.id, snapshot.revision + 1);
    await h.settle();
    expect(h.last('s1')).toMatchObject({ active: { key: 'production' } });
    h.running.close();
  });

  it('reports an unavailable store instead of a profile', async () => {
    const h = harness({});
    h.running.sessionAdded?.(S1);
    await h.settle();
    expect(h.last('s1')).toEqual({ profiles: [], error: expect.stringMatching(/unavailable/) });
    h.running.close();
  });

  it('bounds session reads and cancels running and queued work on removal and close', async () => {
    const signals: AbortSignal[] = [];
    vi.spyOn(store, 'resolveView').mockImplementation((_sessionId, signal) => {
      signals.push(signal!);
      return new Promise(() => {});
    });
    const h = harness();
    for (let i = 0; i < 12; i++) h.running.sessionAdded?.({ ...S1, sessionId: String(i) });
    await vi.waitFor(() => expect(signals).toHaveLength(8));
    h.running.sessionRemoved?.('0');
    await vi.waitFor(() => expect(signals).toHaveLength(9));
    expect(signals[0]?.aborted).toBe(true);
    h.running.close();
    await vi.waitFor(() => expect(signals.every((signal) => signal.aborted)).toBe(true));
    expect(signals).toHaveLength(9);
    expect(h.published).toEqual([]);
  });

  it('stops answering after close', async () => {
    const h = harness();
    h.running.close();
    h.running.sessionAdded?.(S1);
    await h.settle();
    expect(h.published).toEqual([]);
  });
});
