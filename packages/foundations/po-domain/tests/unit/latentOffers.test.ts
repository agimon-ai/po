import type { PoHeadlessSelection } from '@agimon-ai/po-core/headless';
import type { PoLatentCatalog, PoLatentOfferReader } from '@agimon-ai/po-core/latentCatalog';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it } from 'vitest';

import { domainLatentOffers, publishDomainLatentOffers } from '../../src/services/latentOffers';
import { PLUGIN_NAMESPACE_SOURCE, type PluginSearchResult } from '../../src/services/pluginNamespace';
import type { PluginSettingsHost } from '../../src/services/pluginSettings';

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

const plugin = (name: string, extra: Partial<PluginSearchResult> = {}): PluginSearchResult => ({
  name,
  skills: ['a'],
  mcpServers: [],
  hooks: 0,
  domains: [],
  enabled: true,
  active: false,
  approvable: true,
  ...extra,
});

describe('domain latent offers', () => {
  it('maps catalog plugins and domains', () => {
    const offers = domainLatentOffers(
      [plugin('po-git'), plugin('po-off', { approvable: false, unavailableReason: 'Turned off.' })],
      [
        { name: 'web', plugins: ['po-git'] },
        { name: 'ios', plugins: [] },
      ],
      sel(),
    );
    expect(offers.find((offer) => offer.id === 'catalog-plugin:po-git')).toMatchObject({
      kind: 'catalog-plugin',
      source: PLUGIN_NAMESPACE_SOURCE,
      approvable: true,
      requestVia: 'plugins.enable',
    });
    expect(offers.find((offer) => offer.id === 'catalog-plugin:po-off')).toMatchObject({
      approvable: false,
      unavailableReason: 'Turned off.',
    });
    expect(offers.find((offer) => offer.id === 'domain:web')).toMatchObject({
      kind: 'domain',
      active: true,
      approvable: false,
    });
    expect(offers.find((offer) => offer.id === 'domain:ios')?.active).toBe(false);
  });

  it('does nothing without the catalog', () => {
    const absent = fakeScope(false);
    publishDomainLatentOffers(absent.scope, {} as PluginSettingsHost, () => sel())();
    expect(absent.readers.size).toBe(0);
  });
});
