import { BACKGROUND_RUNNER_DEADLINE_MS, type BackgroundWorkItem } from '@agimon-ai/po-core/backgroundWork';
import type { PoHubSessionExecutionState } from '@agimon-ai/po-core/hubChannel';
import { describe, expect, it } from 'vitest';

import { decideSessionFinished, SESSION_FINISHED_COOLDOWN_MS } from '../../../src/services/completion';

function state(extra: Partial<PoHubSessionExecutionState> = {}): PoHubSessionExecutionState {
  return { isIdle: true, hasPendingMessages: false, backgroundWork: { items: [], errors: [] }, ...extra };
}
function work(provider: string, status?: string): PoHubSessionExecutionState {
  const item: BackgroundWorkItem = { id: 'w', sessionId: 'a', provider, ...(status ? { status } : {}) };
  return state({ backgroundWork: { items: [item], errors: [] } });
}

describe('decideSessionFinished', () => {
  it('finishes only with idle, empty, authoritative state', () => {
    expect(decideSessionFinished(state(), undefined, 1_000)).toEqual({ action: 'finished' });
    expect(SESSION_FINISHED_COOLDOWN_MS).toBe(5_000);
  });

  it('stands down for queued messages, even while not idle', () => {
    for (const isIdle of [true, false])
      expect(decideSessionFinished(state({ isIdle, hasPendingMessages: true }), undefined, 1_000)).toEqual({
        action: 'stand-down',
      });
  });

  it('polls a session that is still streaming', () => {
    expect(decideSessionFinished(state({ isIdle: false }), undefined, 1_000)).toEqual({
      action: 'recheck',
      delayMs: 100,
    });
  });

  it.each([undefined, state({ backgroundWork: undefined })])('fails closed for unavailable state', (snapshot) => {
    expect(decideSessionFinished(snapshot, undefined, 1_000)).toEqual({ action: 'unavailable' });
  });

  it.each([
    ['po-runner', 'running'],
    ['po-runner', undefined],
    ['team-direct-runs', undefined],
    ['po-task', undefined],
    ['po-codemode-background', undefined],
  ])('holds for %s with status %s and preserves the first hold time', (provider, status) => {
    expect(decideSessionFinished(work(provider!, status), undefined, 1_000)).toEqual({
      action: 'hold',
      delayMs: 5_000,
      holdingSince: 1_000,
    });
    expect(decideSessionFinished(work(provider!, status), 1_000, 6_000)).toEqual({
      action: 'hold',
      delayMs: 5_000,
      holdingSince: 1_000,
    });
  });

  it.each([
    ['po-runner', 'completed'],
    ['po-runner', 'failed'],
    ['workflow-mcp', 'running'],
  ])('ignores non-holding work %s/%s', (provider, status) => {
    expect(decideSessionFinished(work(provider, status), undefined, 1_000)).toEqual({ action: 'finished' });
  });

  it('holds for errors from holding providers, including after the deadline', () => {
    const snapshot = state({
      backgroundWork: { items: [], errors: [{ provider: 'po-runner', message: 'unavailable' }] },
    });
    expect(decideSessionFinished(snapshot, 0, BACKGROUND_RUNNER_DEADLINE_MS)).toEqual({
      action: 'hold',
      delayMs: 5_000,
      holdingSince: 0,
    });
    expect(
      decideSessionFinished(
        state({ backgroundWork: { items: [], errors: [{ provider: 'workflow-mcp', message: 'unavailable' }] } }),
        undefined,
        1_000,
      ),
    ).toEqual({ action: 'finished' });
  });

  it('expires running commands only at the deadline, not subagents or unknown runner state', () => {
    const running = work('po-runner', 'running');
    expect(decideSessionFinished(running, 0, BACKGROUND_RUNNER_DEADLINE_MS - 1).action).toBe('hold');
    expect(decideSessionFinished(running, 0, BACKGROUND_RUNNER_DEADLINE_MS)).toEqual({ action: 'finished' });
    expect(decideSessionFinished(work('team-direct-runs'), 0, BACKGROUND_RUNNER_DEADLINE_MS).action).toBe('hold');
    expect(decideSessionFinished(work('po-runner'), 0, BACKGROUND_RUNNER_DEADLINE_MS).action).toBe('hold');
  });
});
