import type { PoDirectEventBus, PoHubChannelHost, PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import { describe, expect, it } from 'vitest';

import { createSubagentsChannel } from '../../src/extensions/(backend)/channel/_lib/subagent-runs';
import { homeRuns, runPage } from '../../src/services/runHistory';
import type { SubagentRun } from '../../src/types/webSubagents';

interface FakeHost extends PoHubChannelHost {
  published: Array<{ sessionId: string; payload: unknown }>;
  emit(sessionId: string, payload: unknown): void;
}

function fakeHost(): FakeHost {
  const published: FakeHost['published'] = [];
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const latest = new Map<string, unknown>();
  const key = (frameType: string, sessionId: string): string => `${frameType}:${sessionId}`;
  const directEvents: PoDirectEventBus = {
    publish(frameType, sessionId, payload) {
      const eventKey = key(frameType, sessionId);
      latest.set(eventKey, payload);
      for (const listener of listeners.get(eventKey) ?? []) listener(payload);
    },
    subscribe(frameType, sessionId, listener, options) {
      const eventKey = key(frameType, sessionId);
      const current = listeners.get(eventKey) ?? new Set<(payload: unknown) => void>();
      current.add(listener);
      listeners.set(eventKey, current);
      if (options?.replayLatest && latest.has(eventKey)) listener(latest.get(eventKey));
      return () => {
        current.delete(listener);
        if (current.size === 0) listeners.delete(eventKey);
      };
    },
    clearSession(sessionId) {
      for (const eventKey of latest.keys()) if (eventKey.endsWith(`:${sessionId}`)) latest.delete(eventKey);
    },
    close: () => listeners.clear(),
  };
  return {
    published,
    emit: (sessionId, payload) => directEvents.publish('subagent_runs', sessionId, payload),
    sessions: () => [],
    directEvents,
    publish: (sessionId, payload) => published.push({ sessionId, payload }),
    requestSessionApi: () => Promise.resolve(Response.json({ error: 'must not be called' }, { status: 500 })),
    onNotice: () => undefined,
  };
}

const run = (runId: string): SubagentRun => ({
  runId,
  agent: 'reviewer',
  state: 'running',
  rawState: 'running',
  task: 'Review the diff.',
  cwd: '/workspace',
  startedAt: 1,
  lastUpdate: 2,
  tail: [],
});

const payload = (...runs: SubagentRun[]) => ({ runs });
const scope = (sessionId: string): PoHubSessionScope => ({ sessionId, cwd: '/workspace' });

describe('the subagents hub channel', () => {
  it('keeps Team pagination and replays eligible work behind a full page of reviews', () => {
    const host = fakeHost();
    const session = scope('s1');
    const reviews = Array.from({ length: 260 }, (_, i) => ({
      ...run(String(i)),
      purpose: 'background-review' as const,
      task: 'hidden prompt',
      startedAt: 100 + i,
      lastUpdate: 900,
    }));
    const ordinary = { ...run('manual'), agent: 'lint', inline: true, task: 'Manual review' };
    const mixed = [...reviews, ordinary];
    const page = runPage(mixed);
    expect(page.next).toBe(256);
    expect(runPage(mixed, page.next).runs.at(-1)).toEqual(ordinary);
    host.emit('s1', { ...page, home: homeRuns(mixed) });
    const source = createSubagentsChannel().start(host);
    source.sessionAdded!(session);
    expect(source.payloadFor(session)).toEqual(page);
    expect(host.published[0]?.payload).toEqual(page);
    const home = source.homeFor!(session);
    expect(home).toMatchObject({
      coverage: 'ready',
      entities: [{ title: 'Manual review', updatedAt: new Date(2).toISOString() }],
    });
    host.emit('s1', payload(ordinary));
    expect(source.homeFor!(session)).toEqual(home);
    host.emit('s1', page);
    expect(source.homeFor!(session)).toEqual({ coverage: 'partial', entities: [] });
    host.emit('s1', payload(...mixed));
    expect(source.homeFor!(session)).toEqual(home);
    for (const state of ['running', 'done', 'failed'] as const) {
      const only = [{ ...reviews[0]!, state }];
      host.emit('s1', { ...runPage(only), home: homeRuns(only) });
      source.sessionRemoved!('s1');
      source.sessionAdded!(session);
      expect(source.homeFor!(session)).toEqual({ coverage: 'ready', entities: [] });
    }
    source.close();
  });

  it('replays host-owned snapshots and keeps sessions isolated', () => {
    const host = fakeHost();
    host.emit('first', payload(run('run-a')));
    host.emit('second', payload(run('run-b')));
    const source = createSubagentsChannel().start(host);
    source.sessionAdded?.(scope('first'));
    source.sessionAdded?.(scope('second'));

    expect(source.payloadFor(scope('first'))).toEqual(payload(run('run-a')));
    expect(source.payloadFor(scope('second'))).toEqual(payload(run('run-b')));
    expect(host.published).toEqual([
      { sessionId: 'first', payload: payload(run('run-a')) },
      { sessionId: 'second', payload: payload(run('run-b')) },
    ]);

    host.emit('first', payload(run('run-a'), run('run-a-2')));
    expect(source.payloadFor(scope('first'))).toEqual(payload(run('run-a'), run('run-a-2')));
    expect(source.payloadFor(scope('second'))).toEqual(payload(run('run-b')));
  });

  it('publishes run details unchanged and rejects malformed events', () => {
    const host = fakeHost();
    const source = createSubagentsChannel().start(host);
    source.sessionAdded?.(scope('s1'));
    host.emit('s1', { runs: 'invalid' });
    expect(host.published).toEqual([]);

    const details: Partial<SubagentRun> = {
      agentDescription: 'Reviews changes.',
      agentFilePath: '/workspace/agents/reviewer.md',
      model: 'provider/model',
      modelSource: 'configured',
      thinking: 'high',
      task: '',
      promptWithheld: true,
      canSteer: false,
    };
    const visible = { ...run('run-j'), ...details };
    host.emit('s1', payload(visible, run('run-plain')));
    expect(host.published[0]?.payload).toEqual(payload(visible, run('run-plain')));
    expect(source.payloadFor(scope('s1'))).toEqual(payload(visible, run('run-plain')));

    source.close();
    host.emit('s1', payload(run('late')));
    expect(host.published).toHaveLength(1);
  });

  it('bounds 50 MiB of delegated prompts on replay, updates and reconnect', () => {
    const host = fakeHost();
    const task = 'x'.repeat(100 * 1024);
    const runs = Array.from({ length: 512 }, (_, index) => ({ ...run(String(index)), task, state: 'done' as const }));
    host.emit('s1', { runs });
    const source = createSubagentsChannel().start(host);
    const session = scope('s1');
    source.sessionAdded!(session);
    const bytes = () =>
      Buffer.byteLength(JSON.stringify(['b', 1, { latest: { subagent_runs: source.payloadFor(session) } }]));
    const first = bytes();
    host.emit('s1', { runs: [...runs, run('live')] });
    const updated = bytes();
    source.sessionRemoved!('s1');
    source.sessionAdded!(session);
    const rebound = bytes();
    console.info({ first, updated, rebound });
    expect(Math.max(first, updated, rebound)).toBeLessThan(1024 * 1024);
    source.close();
  });

  it('forgets a removed session', () => {
    const host = fakeHost();
    const source = createSubagentsChannel().start(host);
    source.sessionAdded?.(scope('s1'));
    host.emit('s1', payload(run('run-1')));
    source.sessionRemoved?.('s1');

    expect(source.payloadFor(scope('s1'))).toBeUndefined();
    host.emit('s1', payload(run('late')));
    expect(host.published).toHaveLength(1);
  });
});

it('Home preserves terminal failures and distinguishes missing from empty state', () => {
  const host = fakeHost();
  const source = createSubagentsChannel().start(host);
  const session = scope('home');
  source.sessionAdded!(session);
  expect(source.homeFor!(session)).toEqual({ coverage: 'unavailable', entities: [] });
  host.emit('home', payload({ ...run('failed'), state: 'failed', error: 'Failed' }));
  expect(source.homeFor!(session).entities[0]).toMatchObject({ kind: 'failure', detail: 'Failed', sessionId: 'home' });
  host.emit('home', payload());
  expect(source.homeFor!(session)).toEqual({ coverage: 'ready', entities: [] });
  source.close();
});
