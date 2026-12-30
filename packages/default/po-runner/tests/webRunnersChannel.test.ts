import type { PoDirectEventBus, PoHubChannelHost } from '@agimon-ai/po-core/hubChannel';
import { describe, expect, it } from 'vitest';

import { createRunnersChannel } from '../src/services/runnersChannel';
import type { RunnerRunView } from '../src/types/webRunners';

interface FakeHost extends PoHubChannelHost {
  published: Array<{ sessionId: string; payload: unknown }>;
  emit(sessionId: string, payload: unknown): void;
}

function fakeHost(): FakeHost {
  const published: FakeHost['published'] = [];
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const key = (frameType: string, sessionId: string): string => `${frameType}:${sessionId}`;
  const directEvents: PoDirectEventBus = {
    publish(frameType, sessionId, payload) {
      for (const listener of listeners.get(key(frameType, sessionId)) ?? []) listener(payload);
    },
    subscribe(frameType, sessionId, listener) {
      const current = listeners.get(key(frameType, sessionId)) ?? new Set<(payload: unknown) => void>();
      current.add(listener);
      listeners.set(key(frameType, sessionId), current);
      return () => {
        current.delete(listener);
        if (current.size === 0) listeners.delete(key(frameType, sessionId));
      };
    },
    close() {
      listeners.clear();
    },
  };
  return {
    published,
    emit(sessionId, payload) {
      directEvents.publish('runner_runs', sessionId, payload);
    },
    directEvents,
    sessions: () => [],
    publish: (sessionId, payload) => published.push({ sessionId, payload }),
    requestSessionApi: () => Promise.resolve(Response.json({ error: 'not implemented' }, { status: 501 })),
    onNotice: () => undefined,
  };
}

const run = (id: string): RunnerRunView => ({
  id,
  name: id,
  pid: 42,
  command: 'pnpm dev',
  cwd: '/repo',
  interactive: false,
  backend: 'native',
  state: 'running',
  promoted: true,
  startedAt: '2026-08-07T00:00:00.000Z',
  logPath: '/tmp/server.log',
});

describe('the runners hub channel', () => {
  it('subscribes to lifecycle-owned snapshots and answers per-session snapshots', () => {
    const host = fakeHost();
    const source = createRunnersChannel().start(host);
    const s1 = { sessionId: 's1', cwd: '/repo' };
    const s2 = { sessionId: 's2', cwd: '/repo' };

    expect(source.payloadFor(s1)).toBeUndefined();
    source.sessionAdded?.(s1);
    source.sessionAdded?.(s2);
    host.emit('s1', { runs: [run('runner-a')] });
    expect(source.payloadFor(s1)).toEqual({ runs: [run('runner-a')] });
    expect(source.payloadFor(s2)).toBeUndefined();
    expect(host.published).toEqual([{ sessionId: 's1', payload: { runs: [run('runner-a')] } }]);

    host.emit('s2', { runs: [run('runner-b')] });
    expect(source.payloadFor(s2)).toEqual({ runs: [run('runner-b')] });
    expect(host.published.at(-1)).toEqual({ sessionId: 's2', payload: { runs: [run('runner-b')] } });

    source.sessionRemoved?.('s1');
    host.emit('s1', { runs: [] });
    expect(source.payloadFor(s1)).toBeUndefined();
    expect(host.published).toHaveLength(2);
  });

  it('ignores malformed snapshots and closes every subscription', () => {
    const host = fakeHost();
    const source = createRunnersChannel().start(host);
    source.sessionAdded?.({ sessionId: 's1', cwd: '/repo' });
    source.sessionAdded?.({ sessionId: 's2', cwd: '/repo' });
    host.emit('s1', { runs: 'invalid' });
    expect(host.published).toEqual([]);
    source.close();
    host.emit('s1', { runs: [run('runner-a')] });
    host.emit('s2', { runs: [run('runner-b')] });
    expect(host.published).toEqual([]);
  });

  it('reports only running Codemode scripts as busy in their own session', () => {
    const host = fakeHost();
    const source = createRunnersChannel().start(host);
    const owner = { sessionId: 'owner', cwd: '/repo' };
    const other = { sessionId: 'other', cwd: '/repo' };
    source.sessionAdded?.(owner);
    source.sessionAdded?.(other);
    host.emit(owner.sessionId, { runs: [], sessionDirectory: '/repo' });
    const publishScripts = (scripts: Array<{ status: string }>) =>
      host.directEvents.publish('codemode_background', owner.sessionId, { scripts });
    publishScripts([{ status: 'running' }]);
    expect(host.published.at(-1)?.payload).toEqual({
      runs: [],
      sessionDirectory: '/repo',
      scriptsActive: true,
      scriptsPresent: true,
    });
    expect(source.payloadFor(owner)).toEqual(host.published.at(-1)?.payload);
    expect(source.payloadFor(other)).toBeUndefined();
    publishScripts([{ status: 'reporting' }]);
    expect(host.published.at(-1)?.payload).toEqual({
      runs: [],
      sessionDirectory: '/repo',
      scriptsPresent: true,
    });
    publishScripts([]);
    expect(host.published.at(-1)?.payload).toEqual({ runs: [], sessionDirectory: '/repo' });
  });

  it('claims the frame type the plugin manifest declares', () => {
    expect(createRunnersChannel().frameType).toBe('runner_runs');
  });
});
