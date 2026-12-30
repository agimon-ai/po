import { describe, expect, it, vi } from 'vitest';

import {
  createModelTierAdminNamespace,
  createModelTiersNamespace,
  parseTiers,
} from '../../../src/services/modelTiersNamespace';

function setup(help = true) {
  let saved: Record<string, unknown> = { fast: { models: ['a/fast'] } };
  const store = {
    read: vi.fn(async () => saved),
    write: vi.fn(async (tiers: Record<string, unknown>) => void (saved = tiers)),
  };
  const agent = {
    assertActive: () => undefined,
    context: { selection: { state: help ? { mode: ['help'] } : {} } },
  };
  const service = {
    tiers: async () => saved,
    resolve: vi.fn(async () => ({
      choices: [{ model: 'a/fast', source: { kind: 'tier', tier: 'fast' } }],
      skipped: [],
    })),
    health: () => ({ now: 1, entries: [] }),
  };
  const options = {
    sessionId: 's1',
    agent: agent as never,
    service: () => service as never,
    store: () => store as never,
  };
  const run = (approvedCall = false) =>
    ({
      sessionId: 's1',
      caller: 'main',
      approvedCall,
      signal: new AbortController().signal,
      onDispose: () => undefined,
    }) as never;
  return { options, store, service, run };
}

describe('modelTiers namespace', () => {
  it('reads every tier, health and an explained order', async () => {
    const { options, service, run } = setup(false);
    const api = createModelTiersNamespace(options).bind(run()) as Record<string, (input?: unknown) => Promise<unknown>>;
    expect(await api.tiers!()).toEqual({
      fast: { models: ['a/fast'] },
      standard: { models: [] },
      strong: { models: [] },
    });
    expect(await api.health!()).toEqual({ now: 1, entries: [] });
    await api.explain!({ consumer: 'po-review', tier: 'standard', own: ['x/y'] });
    expect(service.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ consumer: 'po-review', tier: 'standard', own: ['x/y'] }),
    );
  });
});

describe('modelTierAdmin namespace', () => {
  it('asks the host owner and shows every tier before and after', async () => {
    const { options } = setup();
    const namespace = createModelTierAdminNamespace(options);
    expect(namespace.when).toBeDefined();
    const policy = namespace.approval!.set!;
    expect(policy).toMatchObject({ requirement: 'human', ownerOnly: true });
    const [write] = await policy.resolve!([{ tiers: { standard: { models: ['b/std'], thinking: 'low' } } }]);
    const card = await policy.describe!(write, { arguments: [write] } as never);
    expect(card.details).toEqual([
      { label: 'Fast', value: 'a/fast → None' },
      { label: 'Standard', value: 'None → b/std (low)' },
      { label: 'Strong', value: 'None → None' },
    ]);
  });

  it('writes only an approved call, and refuses when tiers changed since the review', async () => {
    const { options, store, run } = setup();
    const namespace = createModelTierAdminNamespace(options);
    const [write] = await namespace.approval!.set!.resolve!([{ tiers: { fast: { models: ['c/new'] } } }]);
    await expect(
      (namespace.bind(run(false)) as Record<string, (input: unknown) => Promise<unknown>>).set!(write),
    ).rejects.toThrow(/approves/);
    await (namespace.bind(run(true)) as Record<string, (input: unknown) => Promise<unknown>>).set!(write);
    expect(store.write).toHaveBeenCalledOnce();
    await expect(
      (namespace.bind(run(true)) as Record<string, (input: unknown) => Promise<unknown>>).set!(write),
    ).rejects.toThrow(/changed since the review/);
  });

  it('needs Help mode and validates tiers', async () => {
    const { options } = setup(false);
    await expect(createModelTierAdminNamespace(options).approval!.set!.resolve!([{ tiers: {} }])).rejects.toThrow(
      /Help mode/,
    );
    expect(() => parseTiers({ tiers: { huge: { models: [] } } })).toThrow(/Unknown tiers/);
    expect(() => parseTiers({ tiers: { fast: { models: ['a/b', 'a/b'] } } })).toThrow(/twice/);
    expect(() => parseTiers({ tiers: { fast: { models: ['nope'] } } })).toThrow(/provider\/id/);
  });
});
