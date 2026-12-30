import type { PoHeadlessSelection } from '@agimon-ai/po-core/headless';
import type { PoLatentCatalog, PoLatentOfferReader } from '@agimon-ai/po-core/latentCatalog';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it } from 'vitest';

import { publishTeamLatentOffers, TEAM_LATENT_SOURCE, teamLatentOffers } from '../../../src/services/latentOffers';
import type { TeamAgentSummary } from '../../../src/services/teamConfig/type';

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

const sel = (modes: string[] = []): PoHeadlessSelection =>
  ({ domains: ['web'], state: { mode: modes } }) as unknown as PoHeadlessSelection;

const agent: TeamAgentSummary = {
  name: 'reviewer',
  description: 'Reviews code',
  source: 'user',
  path: '/secret/path.md',
  editable: true,
};

describe('team latent offers', () => {
  it('lists agent definitions without paths and the teamConfig namespace', () => {
    const offers = teamLatentOffers([agent], sel());
    expect(offers[0]).toMatchObject({ id: 'agent:reviewer', kind: 'settled-artifact', active: true });
    expect(JSON.stringify(offers)).not.toContain('/secret');
    expect(offers[1]).toMatchObject({ id: 'namespace:teamConfig', active: false });
  });

  it('registers, disposes, and does nothing without the catalog', async () => {
    const present = fakeScope(true);
    const stop = publishTeamLatentOffers(present.scope, { agents: async () => [agent] }, () => sel());
    expect(await present.readers.get(TEAM_LATENT_SOURCE)?.()).toHaveLength(2);
    stop();
    expect(present.readers.size).toBe(0);
    const absent = fakeScope(false);
    publishTeamLatentOffers(absent.scope, { agents: async () => [] }, () => sel())();
    expect(absent.readers.size).toBe(0);
  });
});
