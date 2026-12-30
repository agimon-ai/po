import { FileAge } from '@agimon-ai/po-web-components';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  effects: [] as (() => (() => void) | undefined)[],
  dependencies: [] as readonly unknown[],
  setTemporary: vi.fn(),
  ageRef: { current: { firstChild: { nodeValue: 'now' } } },
}));
const transport = vi.hoisted(() => ({ fetchArtifacts: vi.fn(), refreshArtifacts: vi.fn() }));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: () => [undefined, hooks.setTemporary],
  useRef: () => hooks.ageRef,
  useEffect: (effect: () => (() => void) | undefined, dependencies: readonly unknown[]) => {
    if (dependencies.some((value, index) => value !== hooks.dependencies[index])) {
      hooks.effects.push(effect);
      hooks.dependencies = dependencies;
    }
  },
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsApi', () => transport);

vi.mock('@tanstack/react-store', () => ({
  useStore: (store: { state: unknown }, select: (state: unknown) => unknown) => select(store.state),
}));

import { useTemporaryFiles } from '../../src/extensions/workspaces/sessions/(frontend)/_components/ArtifactsPanel';
import { artifacts, artifactsChannel } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactsStore';
import type { ArtifactSnapshot } from '../../src/types/artifacts';

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  hooks.effects = [];
  hooks.dependencies = [];
  artifacts.update('s1', () => ({ items: [], loaded: false }));
});
afterEach(() => vi.useRealTimers());

function start(sessionId: string | null = 's1', enabled = true) {
  useTemporaryFiles(sessionId, enabled);
  return hooks.effects[0]!();
}

const snapshot: ArtifactSnapshot = { items: [{ path: 'notes.md', name: 'notes.md', size: 5, modifiedAt: 1 }] };

describe('temporary file pushed refresh lifecycle', () => {
  it('does not request temp files outside the Temporary location or without a session', () => {
    expect(start('s1', false)).toBeUndefined();
    hooks.effects = [];
    expect(start(null)).toBeUndefined();
    expect(transport.fetchArtifacts).not.toHaveBeenCalled();
  });

  it('fetches on open and a pushed snapshot, never on a timer, and aborts on exit', async () => {
    let finish!: (value: ArtifactSnapshot) => void;
    transport.fetchArtifacts.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    let cleanup = start()!;
    const subscription = artifacts.store.subscribe(() => {
      hooks.effects = [];
      useTemporaryFiles('s1', true);
      if (hooks.effects.length) {
        cleanup();
        cleanup = hooks.effects[0]!()!;
      }
    });
    expect(transport.fetchArtifacts).toHaveBeenCalledExactlyOnceWith('s1', expect.any(AbortSignal), 'temporary');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transport.fetchArtifacts).toHaveBeenCalledTimes(1);
    finish(snapshot);
    await vi.advanceTimersByTimeAsync(0);
    expect(hooks.setTemporary).toHaveBeenCalledExactlyOnceWith({ ...snapshot, sessionId: 's1' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transport.fetchArtifacts).toHaveBeenCalledTimes(1);
    artifactsChannel.apply('s1', { items: [] });
    expect(transport.fetchArtifacts).toHaveBeenCalledTimes(2);
    const signal = transport.fetchArtifacts.mock.calls[1]![1] as AbortSignal;
    cleanup();
    subscription.unsubscribe();
    expect(signal.aborted).toBe(true);
    finish({ items: [] });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hooks.setTemporary).toHaveBeenCalledTimes(1);
    expect(transport.fetchArtifacts).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports request failure without restoring another session inventory', async () => {
    transport.fetchArtifacts.mockRejectedValue(new Error('/Users/x/Folder unavailable'));
    const cleanup = start()!;
    await vi.advanceTimersByTimeAsync(0);
    const update = hooks.setTemporary.mock.calls[0]![0] as (
      before?: ArtifactSnapshot & { sessionId: string },
    ) => ArtifactSnapshot & { sessionId: string };
    expect(update({ ...snapshot, sessionId: 's1' })).toEqual({
      ...snapshot,
      sessionId: 's1',
      errorState: 'failed',
    });
    expect(update({ ...snapshot, sessionId: 's2' })).toEqual({
      items: [],
      sessionId: 's1',
      errorState: 'failed',
    });
    cleanup();
  });
});

describe('self-ageing artifact text', () => {
  it('updates only its text node and clears its clock on unmount', async () => {
    vi.setSystemTime(100_000);
    FileAge({ modifiedAt: 100_000, now: 100_000 });
    const cleanup = hooks.effects[0]!()!;
    await vi.advanceTimersByTimeAsync(180_000);
    expect(hooks.ageRef.current.firstChild.nodeValue).toBe('3m');
    expect(hooks.setTemporary).not.toHaveBeenCalled();
    cleanup();
    expect(vi.getTimerCount()).toBe(0);
  });
});
