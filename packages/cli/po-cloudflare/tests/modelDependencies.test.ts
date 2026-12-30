import type { PoProviderAuth, PoProviderAuthSnapshot } from '@agimon-ai/po-core/platform';
import { describe, expect, it } from 'vitest';

import { createEdgeModelDependencies } from '../src/composition/modelDependencies';

function fakeOwner(snapshot: PoProviderAuthSnapshot): PoProviderAuth {
  return {
    abiVersion: 1,
    resolveAuth: async () => ({ version: snapshot.version }),
    snapshot: async () => snapshot,
    refresh: async () => ({ version: snapshot.version, errors: {} }),
  };
}

const baseSnapshot: PoProviderAuthSnapshot = {
  version: 1,
  providers: [{ id: 'openai', type: 'api_key', source: 'stored', subscription: false }],
  available: [{ provider: 'openai', id: 'gpt-4o-mini', type: 'chat' }],
  models: {},
  customProviders: [],
  defaultModel: 'openai/gpt-4o-mini',
};

describe('createEdgeModelDependencies defaultThinking', () => {
  it('applies snapshot defaultThinking when no thinking level is requested', async () => {
    const owner = fakeOwner({ ...baseSnapshot, defaultThinking: 'high' });
    const deps = await createEdgeModelDependencies({}, owner)();

    const defaultResolved = await deps.resolveModel({});
    expect(defaultResolved.model.id).toBe('gpt-4o-mini');
    expect(defaultResolved.thinkingLevel).toBe('high');

    const explicitModel = await deps.resolveModel({ provider: 'openai', model: 'gpt-4o-mini' });
    expect(explicitModel.model.id).toBe('gpt-4o-mini');
    expect(explicitModel.thinkingLevel).toBe('high');
  });

  it('prefers an explicit thinking selection over snapshot defaultThinking', async () => {
    const owner = fakeOwner({ ...baseSnapshot, defaultThinking: 'high' });
    const deps = await createEdgeModelDependencies({}, owner)();

    const resolved = await deps.resolveModel({ thinking: 'low' });
    expect(resolved.thinkingLevel).toBe('low');
  });

  it('omits thinkingLevel when defaultThinking is unset or invalid', async () => {
    const unsetDeps = await createEdgeModelDependencies({}, fakeOwner(baseSnapshot))();
    expect(await unsetDeps.resolveModel({})).not.toHaveProperty('thinkingLevel');

    const invalidDeps = await createEdgeModelDependencies(
      {},
      fakeOwner({ ...baseSnapshot, defaultThinking: 'huge' }),
    )();
    expect(await invalidDeps.resolveModel({})).not.toHaveProperty('thinkingLevel');
  });
});
