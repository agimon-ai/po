import type { Api, Model } from '@earendil-works/pi-ai';
import { describe, expect, test } from 'vitest';

import { QueryContext, QueryState } from '../query-state.js';

const MODEL = {
  id: 'm1',
  api: 'anthropic-messages',
  provider: 'claude-bridge',
} as unknown as Model<Api>;

describe('QueryContext', () => {
  test('resetTurnState builds a fresh assistant message and clears turn flags', () => {
    const c = new QueryContext();
    c.turnStarted = true;
    c.turnSawStreamEvent = true;
    c.turnSawToolCall = true;
    c.resetTurnState(MODEL);
    expect(c.turnOutput).toMatchObject({
      role: 'assistant',
      content: [],
      model: 'm1',
      provider: 'claude-bridge',
      stopReason: 'stop',
    });
    expect(c.turnStarted).toBe(false);
    expect(c.turnSawStreamEvent).toBe(false);
    expect(c.turnSawToolCall).toBe(false);
  });

  test('turnBlocks throws before resetTurnState and aliases content after', () => {
    const c = new QueryContext();
    expect(() => c.turnBlocks).toThrow();
    c.resetTurnState(MODEL);
    c.turnBlocks.push({ type: 'text', text: 'x' });
    expect(c.turnOutput!.content).toEqual([{ type: 'text', text: 'x' }]);
  });
});

describe('context stack', () => {
  test('pushContext isolates state; popContext restores the parent', () => {
    const state = new QueryState();
    const parent = state.ctx();
    parent.activeQuery = {};
    parent.latestCursor = 7;

    state.pushContext();
    expect(state.stackDepth()).toBe(1);
    expect(state.ctx()).not.toBe(parent);
    expect(state.ctx().latestCursor).toBe(0);

    state.popContext();
    expect(state.stackDepth()).toBe(0);
    expect(state.ctx()).toBe(parent);
    expect(state.ctx().latestCursor).toBe(7);
  });

  test('pushContext requires an active query; popContext requires a stack', () => {
    const state = new QueryState();
    expect(() => state.pushContext()).toThrow();
    expect(() => state.popContext()).toThrow();
  });
});
