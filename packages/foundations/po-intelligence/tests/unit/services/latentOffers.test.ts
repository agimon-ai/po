import { PO_LATENT_CATALOG_CONTRACT, type PoLatentOfferReader } from '@agimon-ai/po-core/latentCatalog';
import { expect, it, vi } from 'vitest';

import {
  objectiveAvailability,
  objectiveLatentOffers,
  OBJECTIVES_LATENT_SOURCE,
  publishObjectiveLatentOffers,
} from '../../../src/services/latentOffers';
import { OBJECTIVE_PROFILE, OBJECTIVE_REGISTRY } from '../../../src/services/objectives/type';

const owner = { workspaceId: 'w', sessionId: 's' };
const scopeOf = (active: boolean | undefined, objectives?: readonly unknown[]) =>
  ({
    resolve: ({ key }: { key: string }) => {
      if (key === OBJECTIVE_REGISTRY.key) return active === undefined ? undefined : { active: () => active };
      if (key === OBJECTIVE_PROFILE.key) return { readApplied: () => ({ settings: { objectives } }) };
      return undefined;
    },
  }) as unknown as Parameters<typeof objectiveAvailability>[0];

it('says why this session cannot record progress', () => {
  expect(objectiveAvailability(scopeOf(true, [{}]), owner, 's')).toBe('ready');
  expect(objectiveAvailability(scopeOf(true, []), owner, 's')).toBe('no-objectives');
  expect(objectiveAvailability(scopeOf(false, [{}]), owner, 's')).toBe('not-assistant');
  expect(objectiveAvailability(scopeOf(undefined), owner, 's')).toBe('no-registry');
  expect(objectiveAvailability(scopeOf(true, [{}]), owner, 'child')).toBe('child');
  expect(objectiveAvailability(scopeOf(true, [{}]), undefined, 's')).toBe('child');
});

it('names the guide and a reason until recording works', () => {
  expect(objectiveLatentOffers('ready')[0]).toMatchObject({
    id: 'namespace:objectives',
    active: true,
    guide: 'codemode-how-to-objectives',
  });
  expect(objectiveLatentOffers('ready')[0]).not.toHaveProperty('unavailableReason');
  for (const state of ['child', 'no-registry', 'not-assistant', 'no-objectives'] as const) {
    const [offer] = objectiveLatentOffers(state);
    expect(offer?.guide).toBe('codemode-how-to-profile-objectives');
    expect(offer?.unavailableReason).toMatch(/\.$/);
    expect(offer?.approvable).toBeUndefined();
  }
});

it('offers setup in every session, and says that Help mode turns it on', () => {
  for (const active of [false, true])
    expect(objectiveLatentOffers('not-assistant', active)[1]).toMatchObject({
      id: 'namespace:objectiveAdmin',
      active,
      guide: 'codemode-how-to-objective-admin',
      requestVia: 'modes.enable',
    });
});

it('publishes one live reader and withdraws it', async () => {
  const dispose = vi.fn();
  let read: PoLatentOfferReader | undefined;
  const register = vi.fn((_source: string, reader: PoLatentOfferReader) => {
    read = reader;
    return dispose;
  });
  let state: 'ready' | 'not-assistant' = 'not-assistant';
  const stop = publishObjectiveLatentOffers(
    {
      follow: (contract: { key: string }, bind: (value: unknown) => () => void) =>
        contract.key === PO_LATENT_CATALOG_CONTRACT.key ? bind({ register }) : () => undefined,
    } as unknown as Parameters<typeof publishObjectiveLatentOffers>[0],
    () => state,
  );
  expect(register).toHaveBeenCalledWith(OBJECTIVES_LATENT_SOURCE, expect.any(Function));
  expect(await read?.()).toMatchObject([
    { active: false },
    { active: false },
    { id: 'namespace:intelligenceDoctor', active: false },
  ]);
  state = 'ready';
  expect(await read?.()).toMatchObject([
    { active: true },
    { active: false },
    { id: 'namespace:intelligenceDoctor', active: false },
  ]);
  stop();
  expect(dispose).toHaveBeenCalledOnce();
});
