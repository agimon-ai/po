import type { PoLatentCatalog, PoLatentOfferReader } from '@agimon-ai/po-core/latentCatalog';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it } from 'vitest';

import type { ModeRecord } from '../../src/schemas/mode';
import { MODE_LATENT_SOURCE, modeLatentOffers, publishModeLatentOffers } from '../../src/services/latentOffers';

function fakeScope(present: boolean) {
  const readers = new Map<string, PoLatentOfferReader>();
  const catalog: PoLatentCatalog = {
    register(source, read) {
      readers.set(source, read);
      return () => readers.delete(source);
    },
    list: async () => [],
  };
  const scope = {
    follow: (_contract: unknown, attach: (value: PoLatentCatalog) => (() => void) | void) => {
      if (!present) return () => {};
      const cleanup = attach(catalog);
      return () => cleanup?.();
    },
  } as unknown as Pick<PoServerScopeService, 'follow'>;
  return { scope, readers };
}

const record = (id: string, activation: string, extra: Record<string, unknown> = {}) =>
  ({
    descriptor: { id, label: id, description: `${id} mode`, ...extra },
    state: { activation },
  }) as unknown as ModeRecord;

describe('mode latent offers', () => {
  it('maps modes to offers with approvability and activation hint', () => {
    const [help, plan] = modeLatentOffers([
      record('help', 'inactive', { agentRequestable: true, activationSummary: 'Adds admin namespaces.' }),
      record('plan', 'active'),
    ]);
    expect(help).toEqual({
      id: 'mode:help',
      kind: 'mode',
      label: 'help',
      description: 'help mode',
      source: MODE_LATENT_SOURCE,
      active: false,
      approvable: true,
      requestVia: 'modes.enable',
      activationHint: 'Adds admin namespaces.',
    });
    expect(plan).toMatchObject({ id: 'mode:plan', active: true, approvable: false });
    expect(plan).not.toHaveProperty('requestVia');
  });

  it('registers, disposes, and does nothing without the catalog', async () => {
    const present = fakeScope(true);
    const stop = publishModeLatentOffers(present.scope, () => [record('help', 'active')]);
    expect(await present.readers.get(MODE_LATENT_SOURCE)?.()).toHaveLength(1);
    stop();
    expect(present.readers.size).toBe(0);
    const absent = fakeScope(false);
    publishModeLatentOffers(absent.scope, () => [])();
    expect(absent.readers.size).toBe(0);
  });
});
