import { describe, expect, it } from 'vitest';

import {
  MODEL_CHOICE_THINKING_LEVELS,
  MODEL_CHOICE_TIERS,
  isModelChoiceThinkingLevel,
  isModelTierName,
  parseModelChoice,
} from '../../../src/exports/modelTiers';
import { parseModelChoice as webParseModelChoice } from '../../../src/exports/web';

describe('parseModelChoice', () => {
  it('reads tier names, trimmed and case-insensitive', () => {
    expect(parseModelChoice('fast')).toEqual({ kind: 'tier', tier: 'fast' });
    expect(parseModelChoice(' Standard ')).toEqual({ kind: 'tier', tier: 'standard' });
    expect(parseModelChoice('STRONG')).toEqual({ kind: 'tier', tier: 'strong' });
  });

  it('keeps a provider/model-id as a custom pin, suffix included', () => {
    expect(parseModelChoice('openai/gpt-5')).toEqual({ kind: 'custom', model: 'openai/gpt-5' });
    expect(parseModelChoice('vertex-gemini/gemini-helium:off')).toEqual({
      kind: 'custom',
      model: 'vertex-gemini/gemini-helium:off',
    });
  });

  it('rejects empty, bare or malformed values', () => {
    for (const value of [undefined, null, 42, '', '   ', 'gpt-5', '/gpt', 'openai/', 'open ai/gpt'])
      expect(parseModelChoice(value)).toBeUndefined();
  });

  it('is the same parser on the web entry', () => {
    expect(webParseModelChoice('fast')).toEqual({ kind: 'tier', tier: 'fast' });
  });
});

describe('model choice guards', () => {
  it('lists tiers lowest first and every thinking level', () => {
    expect(MODEL_CHOICE_TIERS).toEqual(['fast', 'standard', 'strong']);
    expect(MODEL_CHOICE_THINKING_LEVELS).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('guards tier names and thinking levels', () => {
    expect(isModelTierName('fast')).toBe(true);
    expect(isModelTierName('Fast')).toBe(false);
    expect(isModelTierName('session')).toBe(false);
    expect(isModelChoiceThinkingLevel('xhigh')).toBe(true);
    expect(isModelChoiceThinkingLevel('extreme')).toBe(false);
  });
});
