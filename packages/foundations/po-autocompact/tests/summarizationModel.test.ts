import { describe, expect, it, vi } from 'vitest';

import type { AdmittedModes } from '../src/services/admittedModes/type';
import { autocompactRuntimeConfig } from '../src/services/autocompactRuntime';
import { parseModelReference } from '../src/services/summarizationModel';

describe('native summarization configuration', () => {
  it('splits provider, model, and the optional thinking suffix', () => {
    expect(parseModelReference('openai-codex/gpt-5.6-luna')).toEqual({
      provider: 'openai-codex',
      modelId: 'gpt-5.6-luna',
    });
    expect(parseModelReference(' openai-codex/gpt-5.6-luna:max ')).toEqual({
      provider: 'openai-codex',
      modelId: 'gpt-5.6-luna',
      thinking: 'max',
    });
    expect(parseModelReference('anthropic/claude/nested')).toEqual({
      provider: 'anthropic',
      modelId: 'claude/nested',
    });
    expect(parseModelReference('gpt-5.6-luna')).toBeUndefined();
    expect(parseModelReference('/gpt-5.6-luna')).toBeUndefined();
    expect(parseModelReference('openai-codex/')).toBeUndefined();
  });

  it('defaults to enabled with no overrides when no admitted modes reader is supplied', () => {
    expect(autocompactRuntimeConfig('/repo')).toEqual({ enabled: true, ratios: {}, overrides: [] });
  });

  describe('when the host admits the modes', () => {
    it('reads the enable flag, model, thinking, ratios and overrides from them', () => {
      const overrides = [{ model: 'claude-opus-4-[6-9]', tokens: { pass1: 75_000 } }];
      const admitted: AdmittedModes = () => ({
        autocompact: {
          enabled: false,
          model: 'openai/gpt-5',
          thinking: 'low',
          thresholds: { pass2: 0.7 },
          overrides,
        },
      });

      expect(autocompactRuntimeConfig('/repo', undefined, admitted)).toEqual({
        enabled: false,
        agent: { model: 'openai/gpt-5', thinking: 'low' },
        ratios: { 2: 0.7 },
        overrides,
      });
    });

    it('falls back to the planning subagent model, and defaults to on with none', () => {
      const planning = { subagents: { model: 'planner/summary', thinking: 'medium' as const } };

      expect(autocompactRuntimeConfig('/repo', undefined, () => ({ planning }))).toEqual({
        enabled: true,
        agent: planning.subagents,
        ratios: {},
        overrides: [],
      });
      expect(autocompactRuntimeConfig('/repo', undefined, () => undefined)).toEqual({
        enabled: true,
        ratios: {},
        overrides: [],
      });
    });

    it('prefers the autocompact model over the planning one', () => {
      const admitted: AdmittedModes = () => ({
        autocompact: { model: 'own/model' },
        planning: { subagents: { model: 'planner/summary' } },
      });

      expect(autocompactRuntimeConfig('/repo', undefined, admitted).agent).toEqual({ model: 'own/model' });
    });

    it('fails closed and reports why when they are unavailable, instead of defaulting to on', () => {
      const failure = new Error('Autocompact requires injected session configuration.');
      const onFailure = vi.fn();
      const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});

      expect(
        autocompactRuntimeConfig('/repo', onFailure, () => {
          throw failure;
        }),
      ).toEqual({ enabled: false, ratios: {}, overrides: [] });
      expect(onFailure).toHaveBeenCalledWith(failure);
      expect(warning).not.toHaveBeenCalled();
      warning.mockRestore();
    });
  });
});
