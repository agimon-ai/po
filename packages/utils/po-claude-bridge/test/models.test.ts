import { describe, expect, test } from 'vitest';

import { MODELS, applyLongContext, claudeCodeModelId, resolveClaudeCodeRuntimeModel, resolveModel } from '../models.js';

const PRO = { plan: 'pro' as const, longContextExtraUsage: false };
const MAX = { plan: 'max' as const, longContextExtraUsage: false };
const PRO_EXTRA = { plan: 'pro' as const, longContextExtraUsage: true };

describe('thinking level metadata', () => {
  test('registers xhigh and max for Claude models that support them', () => {
    for (const id of [
      'claude-fable-5-2',
      'claude-fable-5-1',
      'claude-fable-5',
      'claude-opus-5-6',
      'claude-opus-5-5',
      'claude-opus-5',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-sonnet-5-6',
      'claude-sonnet-5-5',
      'claude-sonnet-5',
      'claude-haiku-5-5',
    ]) {
      const model = MODELS.find((candidate) => candidate.id === id)!;
      expect(model.thinkingLevelMap?.xhigh).toBe('xhigh');
      expect(model.thinkingLevelMap?.max).toBe('max');
    }
  });

  test('registers model-specific extended thinking aliases', () => {
    const opus46 = MODELS.find((model) => model.id === 'claude-opus-4-6')!;
    expect(opus46.thinkingLevelMap?.xhigh).toBeUndefined();
    expect(opus46.thinkingLevelMap?.max).toBe('max');

    const sonnet46 = MODELS.find((model) => model.id === 'claude-sonnet-4-6')!;
    expect(sonnet46.thinkingLevelMap).toMatchObject({ xhigh: 'max', max: 'max' });

    const haiku = MODELS.find((model) => model.id === 'claude-haiku-4-5')!;
    expect(haiku.thinkingLevelMap?.xhigh).toBe('xhigh');
    expect(haiku.thinkingLevelMap?.max).toBeUndefined();
  });
});

describe('resolveModel', () => {
  test('matches exact ids', () => {
    expect(resolveModel(MODELS, 'claude-fable-5-2')?.id).toBe('claude-fable-5-2');
    expect(resolveModel(MODELS, 'claude-fable-5-1')?.id).toBe('claude-fable-5-1');
    expect(resolveModel(MODELS, 'claude-haiku-4-5')?.id).toBe('claude-haiku-4-5');
    expect(resolveModel(MODELS, 'claude-haiku-5-5')?.id).toBe('claude-haiku-5-5');
    expect(resolveModel(MODELS, 'claude-sonnet-5-5')?.id).toBe('claude-sonnet-5-5');
    expect(resolveModel(MODELS, 'claude-sonnet-5')?.id).toBe('claude-sonnet-5');
  });

  test('partial match returns the first model in display order', () => {
    expect(resolveModel(MODELS, 'opus')?.id).toBe('claude-opus-5-6');
    expect(resolveModel(MODELS, 'fable')?.id).toBe('claude-fable-5-2');
    expect(resolveModel(MODELS, 'sonnet')?.id).toBe('claude-sonnet-5-6');
    expect(resolveModel(MODELS, 'haiku')?.id).toBe('claude-haiku-5-5');
  });

  test('is case-insensitive and returns undefined on miss', () => {
    expect(resolveModel(MODELS, 'HAIKU')?.id).toBe('claude-haiku-5-5');
    expect(resolveModel(MODELS, 'gpt-4')).toBeUndefined();
  });
});

// Pins the *measured* SDK behavior table — intentionally not derived from the
// catalog's advertised contextWindow (see models.ts).
describe('resolveClaudeCodeRuntimeModel', () => {
  test('Fable 5.2 uses current pricing and requests 1M on every plan', () => {
    const previous = MODELS.find((m) => m.id === 'claude-fable-5-1')!;
    expect(MODELS[0]).toEqual({
      ...previous,
      id: 'claude-fable-5-2',
      name: 'Claude Fable 5.2',
      cost: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
    });
    for (const settings of [PRO, MAX, PRO_EXTRA]) {
      expect(resolveClaudeCodeRuntimeModel('claude-fable-5-2', settings)).toEqual({
        cliModelId: 'claude-fable-5-2[1m]',
        contextWindow: 1_000_000,
      });
    }
  });

  test.each(['claude-opus-5-6', 'claude-sonnet-5-6'])('%s requests 1M on every plan', (id) => {
    for (const settings of [PRO, MAX, PRO_EXTRA]) {
      expect(resolveClaudeCodeRuntimeModel(id, settings)).toEqual({
        cliModelId: `${id}[1m]`,
        contextWindow: 1_000_000,
      });
    }
  });

  test('Sonnet 5.5 requests the catalog 1M window with its explicit CLI id', () => {
    for (const settings of [PRO, MAX, PRO_EXTRA]) {
      expect(resolveClaudeCodeRuntimeModel('claude-sonnet-5-5', settings)).toEqual({
        cliModelId: 'claude-sonnet-5-5[1m]',
        contextWindow: 1_000_000,
      });
    }
    expect(MODELS.find((m) => m.id === 'claude-sonnet-5-5')).toMatchObject({
      name: 'Claude Sonnet 5.5',
      reasoning: true,
      input: ['text', 'image'],
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
    });
  });

  test('bare opus-4-7 serves 1M; opus-5 and opus-4-8 need the [1m] suffix', () => {
    expect(resolveClaudeCodeRuntimeModel('claude-opus-5', PRO)).toEqual({
      cliModelId: 'claude-opus-5[1m]',
      contextWindow: 1_000_000,
    });
    expect(resolveClaudeCodeRuntimeModel('claude-opus-4-7', PRO)).toEqual({
      cliModelId: 'claude-opus-4-7',
      contextWindow: 1_000_000,
    });
    expect(resolveClaudeCodeRuntimeModel('claude-opus-4-8', PRO)).toEqual({
      cliModelId: 'claude-opus-4-8[1m]',
      contextWindow: 1_000_000,
    });
  });

  test('opus-5-5 and fable-5-1 request 1M on every plan', () => {
    expect(resolveClaudeCodeRuntimeModel('claude-opus-5-5', PRO)).toEqual({
      cliModelId: 'claude-opus-5-5[1m]',
      contextWindow: 1_000_000,
    });
    expect(resolveClaudeCodeRuntimeModel('claude-fable-5-1', PRO)).toEqual({
      cliModelId: 'claude-fable-5-1[1m]',
      contextWindow: 1_000_000,
    });
  });

  test('opus-4-6 1M is gated by plan or extra usage', () => {
    expect(resolveClaudeCodeRuntimeModel('claude-opus-4-6', PRO)).toEqual({
      cliModelId: 'claude-opus-4-6',
      contextWindow: 200_000,
    });
    expect(resolveClaudeCodeRuntimeModel('claude-opus-4-6', MAX).cliModelId).toBe('claude-opus-4-6[1m]');
    expect(resolveClaudeCodeRuntimeModel('claude-opus-4-6', PRO_EXTRA).cliModelId).toBe('claude-opus-4-6[1m]');
  });

  test('sonnet-4-6 1M is gated by extra usage only', () => {
    expect(resolveClaudeCodeRuntimeModel('claude-sonnet-4-6', MAX).contextWindow).toBe(200_000);
    expect(resolveClaudeCodeRuntimeModel('claude-sonnet-4-6', PRO_EXTRA).cliModelId).toBe('claude-sonnet-4-6[1m]');
  });

  test('haiku-5-5 requests 1M on every plan; haiku-4-5 stays at 200K; unknown models default to 200K passthrough', () => {
    for (const settings of [PRO, MAX, PRO_EXTRA]) {
      expect(resolveClaudeCodeRuntimeModel('claude-haiku-5-5', settings)).toEqual({
        cliModelId: 'claude-haiku-5-5[1m]',
        contextWindow: 1_000_000,
      });
    }
    expect(resolveClaudeCodeRuntimeModel('claude-haiku-4-5', MAX)).toEqual({
      cliModelId: 'claude-haiku-4-5',
      contextWindow: 200_000,
    });
    expect(resolveClaudeCodeRuntimeModel('mystery-model', PRO)).toEqual({
      cliModelId: 'mystery-model',
      contextWindow: 200_000,
    });
  });
});

describe('claudeCodeModelId', () => {
  test('returns the CLI model id for the settings', () => {
    expect(claudeCodeModelId({ id: 'claude-sonnet-5' }, PRO)).toBe('claude-sonnet-5[1m]');
    expect(claudeCodeModelId({ id: 'claude-opus-4-6' }, PRO)).toBe('claude-opus-4-6');
  });
});

describe('applyLongContext', () => {
  test('registered contextWindow matches the served window and 1M names are suffixed', () => {
    const models = applyLongContext(MODELS, PRO);
    const opus46 = models.find((m) => m.id === 'claude-opus-4-6')!;
    expect(opus46.contextWindow).toBe(200_000);
    expect(opus46.name).toBe('Claude Opus 4.6');

    const sonnet5 = models.find((m) => m.id === 'claude-sonnet-5')!;
    expect(sonnet5.contextWindow).toBe(1_000_000);
    expect(sonnet5.name).toMatch(/1M$/);
  });

  test('returns the same object when nothing changes', () => {
    const haiku = MODELS.find((m) => m.id === 'claude-haiku-4-5')!;
    const mapped = applyLongContext(MODELS, PRO).find((m) => m.id === 'claude-haiku-4-5')!;
    expect(mapped).toBe(haiku);
  });

  test('does not double-suffix 1M names', () => {
    const once = applyLongContext(MODELS, PRO);
    const twice = applyLongContext(once, PRO);
    const sonnet5 = twice.find((m) => m.id === 'claude-sonnet-5')!;
    expect(sonnet5.name.match(/1M/g)).toHaveLength(1);
  });
});
