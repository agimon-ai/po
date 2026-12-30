import { describe, expect, it } from 'vitest';

import { resolveEvaluatorConfig } from '../../../src/services/wakeSession';

const defaults = { maxTurns: 4, timeoutMs: 60_000 };
const models = (config: ReturnType<typeof resolveEvaluatorConfig>) =>
  config.ok
    ? config.models.map((model) =>
        model ? `${model.provider}/${model.id}${model.thinkingLevel ? ':' + model.thinkingLevel : ''}` : 'session',
      )
    : undefined;

describe('wake evaluator model order', () => {
  it('keeps the planner model, or the session model, when no tiers are set', () => {
    expect(models(resolveEvaluatorConfig({}, { model: 'p/planner' }, defaults))).toEqual(['p/planner']);
    expect(models(resolveEvaluatorConfig({}, {}, defaults))).toEqual(['session']);
  });

  it('ignores a saved wake model list and uses the fast tier instead', () => {
    expect(
      models(
        resolveEvaluatorConfig({ models: ['p/a', 'p/b'] }, { model: 'p/planner' }, defaults, [{ model: 't/fast' }]),
      ),
    ).toEqual(['t/fast', 'p/planner', 'session']);
    expect(models(resolveEvaluatorConfig({ models: ['p/a'] }, {}, defaults))).toEqual(['session']);
  });

  it('tries the fast tier with each entry effort, then the planner model, then the session model', () => {
    expect(
      models(
        resolveEvaluatorConfig({}, { model: 'p/planner' }, defaults, [
          { model: 't/fast', thinking: 'minimal' },
          { model: 't/strong' },
        ]),
      ),
    ).toEqual(['t/fast:minimal', 't/strong', 'p/planner', 'session']);
    expect(models(resolveEvaluatorConfig({}, {}, defaults, [{ model: 't/fast' }]))).toEqual(['t/fast', 'session']);
  });
});
