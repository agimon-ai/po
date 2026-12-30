import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SubagentRun } from '../../src/types/webSubagents';

const clock = vi.hoisted(() => ({
  node: { nodeValue: '' },
  effects: [] as (() => void | (() => void))[],
  setState: vi.fn(),
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useRef: () => ({ current: { firstChild: clock.node } }),
  useState: (initial: () => unknown) => [initial(), clock.setState],
  useEffect: (effect: () => void | (() => void)) => clock.effects.push(effect),
}));
vi.mock('@agimon-ai/po-core/web', async (original) => {
  const actual = await original<typeof import('@agimon-ai/po-core/web')>();
  return { ...actual, useT: () => actual.t };
});
vi.mock('@agimon-ai/po-web-components', () => ({ Button: 'button' }));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/subagentsStore', () => ({
  isTerminalRun: (run: SubagentRun) => ['done', 'failed', 'stopped'].includes(run.state),
}));
import { RunElapsed } from '../../src/extensions/workspaces/sessions/(frontend)/_components/RunControl';

afterEach(() => {
  clock.effects.length = 0;
  clock.setState.mockClear();
  vi.useRealTimers();
});

describe('self-ageing web run text', () => {
  const run: SubagentRun = {
    runId: 'r',
    agent: 'reviewer',
    state: 'running',
    rawState: 'running',
    task: '',
    cwd: '/',
    startedAt: 0,
    lastUpdate: 60_000,
    tail: [],
  };
  it('writes each minute without a React state update and cleans up on unmount', () => {
    vi.useFakeTimers();
    vi.setSystemTime(59_000);
    RunElapsed({ run });
    const cleanup = clock.effects.pop()!();
    expect(clock.node.nodeValue).toBe('<1m');
    vi.advanceTimersByTime(1_000);
    expect(clock.node.nodeValue).toBe('1m');
    vi.advanceTimersByTime(60_000);
    expect(clock.node.nodeValue).toBe('2m');
    expect(clock.setState).not.toHaveBeenCalled();
    if (typeof cleanup === 'function') cleanup();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('freezes terminal and explicitly ended runs without scheduling a timer', () => {
    vi.useFakeTimers();
    vi.setSystemTime(600_000);
    for (const ended of [
      { ...run, state: 'done' as const },
      { ...run, endedAt: 60_000 },
    ]) {
      RunElapsed({ run: ended });
      clock.effects.pop()!();
      expect(clock.node.nodeValue).toBe('1m');
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});
