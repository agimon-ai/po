import { describe, expect, it } from 'vitest';

import { createModelHealth } from '../../src/services/modelHealth';
import { createModelTierService } from '../../src/services/modelTierResolver';

// The resolver and health cache use only timers-free Map state, so the Worker build runs them unchanged.
describe('model tiers on the edge build', () => {
  it('resolves tiers upward and skips a provider with no credit', async () => {
    const health = createModelHealth({ now: () => 0 });
    const service = createModelTierService({
      readTiers: async () => ({ fast: { models: ['a/fast'] }, strong: { models: ['b/strong'] } }),
      health,
    });
    service.report('a/fast', { error: 'credit balance is too low' });
    const result = await service.resolve({ consumer: 'edge', tier: 'fast', session: 'never' });
    expect(result.choices.map((choice) => choice.model)).toEqual(['b/strong']);
    expect(result.skipped).toMatchObject([{ model: 'a/fast', kind: 'billing' }]);
  });
});
