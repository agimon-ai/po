import { describe, expect, it, vi } from 'vitest';

import { ModelTierUnavailableError } from '../../src/schemas/modelTiers';
import { createModelHealth, MODEL_HEALTH_COOLDOWNS } from '../../src/services/modelHealth';
import { buildTierChain, createModelTierService } from '../../src/services/modelTierResolver';

const catalog = ['own/a', 'own/b', 'fast/x', 'std/y', 'strong/z', 'session/s', 'p2/m'].map((ref) => {
  const [provider, id] = ref.split('/');
  return { provider: provider!, id: id! };
});
const tiers = {
  fast: { models: ['fast/x'], thinking: 'low' as const },
  standard: { models: ['std/y:high', 'own/a'] },
  strong: { models: ['strong/z'] },
};

function service(overrides: { now?: () => number; tiers?: typeof tiers | {} } = {}) {
  const health = createModelHealth(overrides.now ? { now: overrides.now } : {});
  return {
    health,
    service: createModelTierService({
      readTiers: async () => overrides.tiers ?? tiers,
      availableModels: async () => catalog,
      sessionModel: () => ({ model: 'session/s' }),
      health,
    }),
  };
}

describe('model tier order', () => {
  it('tries own models, then the tier, then higher tiers, then the session model', async () => {
    const { service: tierService } = service();
    const { choices } = await tierService.resolve({ consumer: 'test', tier: 'standard', own: ['own/b'] });
    expect(choices.map((choice) => [choice.model, choice.thinking, choice.source])).toEqual([
      ['own/b', undefined, { kind: 'own' }],
      ['std/y', 'high', { kind: 'tier', tier: 'standard' }],
      ['own/a', undefined, { kind: 'tier', tier: 'standard' }],
      ['strong/z', undefined, { kind: 'tier', tier: 'strong' }],
      ['session/s', undefined, { kind: 'session' }],
    ]);
  });

  it('never falls back to a lower tier', async () => {
    const { service: tierService } = service();
    const { choices } = await tierService.resolve({ consumer: 'test', tier: 'strong' });
    expect(choices.map((choice) => choice.model)).toEqual(['strong/z', 'session/s']);
  });

  it('applies the tier effort unless an entry names its own', async () => {
    const { service: tierService } = service();
    const { choices } = await tierService.resolve({ consumer: 'test', tier: 'fast', session: 'never' });
    expect(choices.slice(0, 2).map((choice) => [choice.model, choice.thinking])).toEqual([
      ['fast/x', 'low'],
      ['std/y', 'high'],
    ]);
  });

  it('honors exclusive and session never', async () => {
    const { service: tierService } = service();
    const exclusive = await tierService.resolve({ consumer: 'test', tier: 'fast', own: ['own/a'], exclusive: true });
    expect(exclusive.choices.map((choice) => choice.model)).toEqual(['own/a']);
    const never = await tierService.resolve({ consumer: 'test', tier: 'strong', session: 'never' });
    expect(never.choices.map((choice) => choice.model)).toEqual(['strong/z']);
  });

  it('keeps the existing order with no tiers: own models then the session model', async () => {
    const { service: tierService } = service({ tiers: {} });
    const { choices } = await tierService.resolve({ consumer: 'test', tier: 'fast', own: ['own/a', 'own/b'] });
    expect(choices.map((choice) => choice.model)).toEqual(['own/a', 'own/b', 'session/s']);
  });

  it('drops unavailable and duplicate models and applies the consumer filter', async () => {
    const { service: tierService } = service();
    const { choices } = await tierService.resolve({
      consumer: 'test',
      tier: 'standard',
      own: ['own/a', 'gone/q', 'own/a'],
      accept: (model) => model !== 'strong/z',
    });
    expect(choices.map((choice) => choice.model)).toEqual(['own/a', 'std/y', 'session/s']);
  });

  it('builds the raw chain without a catalog', () => {
    expect(
      buildTierChain({ consumer: 't', tier: 'strong', own: ['own/a:max'] }, tiers).map((entry) => entry.model),
    ).toEqual(['own/a', 'strong/z']);
  });
});

describe('model health', () => {
  it('marks the provider on a billing failure and makes no call until the cooldown ends', async () => {
    let now = 1_000;
    const { service: tierService } = service({ now: () => now });
    const calls: string[] = [];
    const attempt = async (choice: { model: string }) => {
      calls.push(choice.model);
      if (choice.model.startsWith('own/')) throw new Error('Your credit balance is too low');
      return choice.model;
    };
    const request = { consumer: 'test', tier: 'strong' as const, own: ['own/a', 'own/b'], exclusive: true };
    await expect(tierService.run(request, attempt)).rejects.toThrow(/credit balance/);
    // own/b shares the provider, so it is skipped too after own/a fails.
    expect(calls).toEqual(['own/a']);
    await expect(tierService.run(request, attempt)).rejects.toBeInstanceOf(ModelTierUnavailableError);
    expect(calls).toEqual(['own/a']);
    expect(tierService.health().entries).toMatchObject([{ key: 'own', scope: 'provider', kind: 'billing' }]);
    now += MODEL_HEALTH_COOLDOWNS.billing + 1;
    await expect(tierService.run(request, attempt)).rejects.toThrow(/credit balance/);
    expect(calls).toEqual(['own/a', 'own/a']);
  });

  it('forgets a provider failure when credentials change', async () => {
    const now = 1_000;
    const { service: tierService, health } = service({ now: () => now });
    tierService.report('own/a', { error: '401 Unauthorized' });
    expect(
      (await tierService.resolve({ consumer: 'test', tier: 'strong', own: ['own/a'], exclusive: true })).skipped,
    ).toEqual([{ model: 'own/a', kind: 'auth', until: now + MODEL_HEALTH_COOLDOWNS.auth }]);
    health.clearProvider('own');
    const { choices } = await tierService.resolve({
      consumer: 'test',
      tier: 'strong',
      own: ['own/a'],
      exclusive: true,
    });
    expect(choices.map((choice) => choice.model)).toEqual(['own/a']);
  });

  it('falls through a rate-limited model to the next and remembers the one that worked', async () => {
    const { service: tierService } = service();
    const attempt = vi.fn(async (choice: { model: string }) => {
      if (choice.model === 'std/y') throw new Error('429 Too Many Requests');
      return choice.model;
    });
    const result = await tierService.run({ consumer: 'test', tier: 'standard' }, attempt);
    expect(result.choice.model).toBe('own/a');
    expect(result.attempts).toMatchObject([{ model: 'std/y', kind: 'rate_limit' }, { model: 'own/a' }]);
    const next = await tierService.resolve({ consumer: 'test', tier: 'standard' });
    expect(next.choices[0]?.model).toBe('own/a');
    expect(next.skipped).toMatchObject([{ model: 'std/y', kind: 'rate_limit' }]);
  });

  it('throws an unrecognized failure without trying another model or cooling down', async () => {
    const { service: tierService } = service();
    const attempt = vi.fn(async () => {
      throw new Error('SUMMARY_INPUT_TOO_LARGE');
    });
    await expect(tierService.run({ consumer: 'test', tier: 'standard' }, attempt)).rejects.toThrow(
      'SUMMARY_INPUT_TOO_LARGE',
    );
    expect(attempt).toHaveBeenCalledOnce();
    expect(tierService.health().entries).toEqual([]);
  });

  it('cools a model down only after two transient failures in a row, honoring rate-limit reset times', () => {
    let now = 0;
    const health = createModelHealth({ now: () => now });
    health.report('p2/m', { error: 'fetch failed' });
    expect(health.check('p2/m')).toBeUndefined();
    health.report('p2/m', { error: 'fetch failed' });
    expect(health.check('p2/m')).toMatchObject({ kind: 'transient', until: MODEL_HEALTH_COOLDOWNS.transient });
    health.report('p2/m', { ok: true });
    expect(health.check('p2/m')).toBeUndefined();
    health.report('p2/m', { error: 'rate limit', resetsAt: 5_000 });
    expect(health.check('p2/m:high')?.until).toBe(5_000);
    now = 5_001;
    expect(health.check('p2/m')).toBeUndefined();
  });

  it('records every reported failure, naming it without the provider text', () => {
    const record = vi.fn();
    const tierService = createModelTierService({ record });
    tierService.report('own/a', { error: '400 {"type":"invalid_request_error"} Bearer secret-fixture' });
    tierService.report('own/a', { error: 'something odd with secret-fixture' });
    tierService.report('own/a', { error: 'fetch failed' });
    tierService.report('own/a', { ok: true });
    expect(record.mock.calls).toEqual([
      [
        'model_tier.failure',
        {
          'model_tier.model': 'own/a',
          'model_tier.failure_kind': 'unrecognized',
          'model_tier.failure_status': 400,
          'model_tier.failure_code': 'invalid_request_error',
        },
      ],
      ['model_tier.failure', { 'model_tier.model': 'own/a', 'model_tier.failure_kind': 'unrecognized' }],
      ['model_tier.failure', { 'model_tier.model': 'own/a', 'model_tier.failure_kind': 'transient' }],
    ]);
    expect(tierService.health().entries).toEqual([]);
  });

  it('try again now clears a model and its provider', async () => {
    const { service: tierService } = service();
    tierService.report('own/a', { error: 'insufficient_quota' });
    tierService.clearHealth('own/a');
    expect(tierService.health().entries).toEqual([]);
  });
});
