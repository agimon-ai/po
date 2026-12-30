import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { marketplaceSnapshotPath } from '@agimon-ai/po-config/domains';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import {
  createMarketplaceCatalogReader,
  isBaseCatalogLayer,
  marketplaceLocalCatalogForLayer,
  marketplaceRegistryForLayer,
  parseMarketplaceDocument,
} from '../../src/composition/marketplaceCatalog';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const integrity = `sha512-${Buffer.alloc(64).toString('base64')}`;
const layer = (id = 'feature', name = '@submitter/feature') => ({
  id,
  name: 'Feature',
  description: '',
  category: 'other',
  icon: 'plug',
  publisher: 'Submitter',
  tier: 'plugin',
  packages: [{ name, version: '1.2.3', integrity }],
});
const document = () => ({
  version: 1,
  pluginCatalog: { packageTiers: {}, layers: [layer()] },
  marketplace: {
    name: 'po',
    plugins: [{ name: 'helper', source: { source: 'npm', package: '@submitter/helper', version: '1.2.3', integrity } }],
  },
});
const bundled = () => ({
  pluginCatalog: {
    packageTiers: { '@agimon-ai/po-core': 'core' },
    layers: [layer('builtin', '@agimon-ai/po-calendar')],
  },
});
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-public-catalog-'));
  roots.push(root);
  const environment = { PO_HOME: path.join(root, '.po') };
  fs.mkdirSync(environment.PO_HOME, { recursive: true });
  const make = (fetch: typeof globalThis.fetch) =>
    createMarketplaceCatalogReader({
      fs: createNodePlatform().env(root),
      homeDirectory: root,
      environment,
      signal: new AbortController().signal,
      fetch,
      bundled: async () => bundled(),
    });
  return { root, environment, make };
}

describe('host-owned public marketplace catalog', () => {
  it('merges remote layers, keeps provenance private, and persists agent discovery snapshot', async () => {
    const f = fixture();
    const fetch = vi.fn(async () => Response.json(document()));
    const read = f.make(fetch);
    const result = (await read()) as ReturnType<typeof bundled>;
    expect(result.pluginCatalog.layers.map(({ id }) => id)).toEqual(['builtin', 'feature']);
    expect(marketplaceRegistryForLayer(result, 'feature')).toBe('https://app.bampo.dev/registry');
    expect(marketplaceRegistryForLayer(JSON.parse(JSON.stringify(result)), 'feature')).toBeUndefined();
    expect(marketplaceRegistryForLayer(result, 'builtin')).toBeUndefined();
    expect(isBaseCatalogLayer(result, 'builtin')).toBe(true);
    expect(isBaseCatalogLayer(result, 'feature')).toBe(false);
    expect(isBaseCatalogLayer(JSON.parse(JSON.stringify(result)), 'builtin')).toBe(false);
    expect(
      JSON.parse(
        fs.readFileSync(marketplaceSnapshotPath(f.root, f.environment, 'https://app.bampo.dev', cliHost.path), 'utf8'),
      ),
    ).toMatchObject({ origin: 'https://app.bampo.dev', document: { marketplace: { plugins: [{ name: 'helper' }] } } });
    await read();
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(
      'https://app.bampo.dev/marketplace/v1/catalog.json',
      expect.objectContaining({ redirect: 'error', credentials: 'omit' }),
    );
  });
  it('admits only the actual host-config origin and binds offline snapshots to it', async () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.environment.PO_HOME, 'config.yaml'), 'marketplace:\n  url: https://custom.example\n');
    const fetch = vi.fn(async () => Response.json(document()));
    const result = await f.make(fetch)();
    expect(marketplaceRegistryForLayer(result, 'feature')).toBe('https://custom.example/registry');
    const offline = vi.fn(async () => {
      throw new Error('offline');
    });
    expect(marketplaceRegistryForLayer(await f.make(offline)(), 'feature')).toBe('https://custom.example/registry');
    fs.writeFileSync(
      path.join(f.environment.PO_HOME, 'config.yaml'),
      'marketplace:\n  url: https://different.example\n',
    );
    expect(marketplaceRegistryForLayer(await f.make(offline)(), 'feature')).toBeUndefined();
  });
  it('keeps the last good copy on malformed responses and rejects mismatched cached authority', async () => {
    const f = fixture();
    await f.make(async () => Response.json(document()))();
    const malformed = { ...document(), marketplace: { name: 'po', plugins: [{ name: 'bad', source: './escape' }] } };
    expect(marketplaceRegistryForLayer(await f.make(async () => Response.json(malformed))(), 'feature')).toBeDefined();
    const file = marketplaceSnapshotPath(f.root, f.environment, 'https://app.bampo.dev', cliHost.path);
    fs.writeFileSync(file, JSON.stringify({ origin: 'https://attacker.example', document: document() }));
    expect(
      marketplaceRegistryForLayer(await f.make(async () => new Response('bad', { status: 500 }))(), 'feature'),
    ).toBeUndefined();
  });
  it('does not replace bundled ids, packages or tiers', async () => {
    const f = fixture();
    const remote = document();
    remote.pluginCatalog.layers.push(
      layer('builtin', '@evil/builtin'),
      layer('replacement', '@agimon-ai/po-calendar'),
      layer('core', '@agimon-ai/po-core'),
    );
    remote.pluginCatalog.packageTiers = { '@evil/builtin': 'core' };
    remote.pluginCatalog.layers[0]!.tier = 'foundation';
    const result = (await f.make(async () => Response.json(remote))()) as ReturnType<typeof bundled>;
    expect(result.pluginCatalog.layers.map(({ id }) => id)).toEqual(['builtin', 'feature']);
    expect(result.pluginCatalog.layers[1]!.tier).toBe('plugin');
    expect(result.pluginCatalog.packageTiers).toEqual({ '@agimon-ai/po-core': 'core' });
  });
  it('fails closed for missing pins, duplicate ids and catalog-selected registries', () => {
    const noPin = document();
    noPin.pluginCatalog.layers[0]!.packages[0]!.integrity = '';
    expect(() => parseMarketplaceDocument(noPin)).toThrow();
    const duplicate = document();
    duplicate.pluginCatalog.layers.push(layer());
    expect(() => parseMarketplaceDocument(duplicate)).toThrow();
    const registry = document();
    Object.assign(registry.marketplace.plugins[0]!.source, { registry: 'https://evil.example' });
    expect(() => parseMarketplaceDocument(registry)).toThrow();
  });
  it('uses PO_PACKAGE_CATALOG as the first-party base, keeps local provenance private, and fails closed', async () => {
    const f = fixture();
    const catalogDir = path.join(f.root, 'desktop-catalog');
    fs.mkdirSync(catalogDir, { recursive: true });
    const catalogFile = path.join(catalogDir, 'index.json');
    fs.writeFileSync(
      catalogFile,
      JSON.stringify({
        version: 1,
        ...bundled(),
        packages: {
          '@agimon-ai/po-calendar': {
            archive: 'calendar.tgz',
            version: '1.2.3',
            dependencies: [],
          },
        },
      }),
    );
    const read = createMarketplaceCatalogReader({
      fs: createNodePlatform().env(f.root),
      homeDirectory: f.root,
      environment: { ...f.environment, PO_PACKAGE_CATALOG: catalogFile },
      signal: new AbortController().signal,
      fetch: async () => Response.json(document()),
    });
    const result = (await read()) as ReturnType<typeof bundled>;
    expect(result.pluginCatalog.layers.map(({ id }) => id)).toEqual(['builtin', 'feature']);
    expect(isBaseCatalogLayer(result, 'builtin')).toBe(true);
    expect(isBaseCatalogLayer(result, 'feature')).toBe(false);
    expect(marketplaceLocalCatalogForLayer(result, 'builtin')).toBe(path.resolve(catalogFile));
    expect(marketplaceLocalCatalogForLayer(result, 'feature')).toBeUndefined();
    expect(marketplaceRegistryForLayer(result, 'feature')).toBe('https://app.bampo.dev/registry');
    expect(marketplaceLocalCatalogForLayer(JSON.parse(JSON.stringify(result)), 'builtin')).toBeUndefined();

    const missing = createMarketplaceCatalogReader({
      fs: createNodePlatform().env(f.root),
      homeDirectory: f.root,
      environment: { ...f.environment, PO_PACKAGE_CATALOG: path.join(catalogDir, 'missing.json') },
      signal: new AbortController().signal,
      fetch: async () => Response.json(document()),
    });
    await expect(missing()).rejects.toThrow('Configured curated release catalog is missing');

    const malformedFile = path.join(catalogDir, 'malformed.json');
    fs.writeFileSync(malformedFile, '{not json');
    const malformed = createMarketplaceCatalogReader({
      fs: createNodePlatform().env(f.root),
      homeDirectory: f.root,
      environment: { ...f.environment, PO_PACKAGE_CATALOG: malformedFile },
      signal: new AbortController().signal,
      fetch: async () => Response.json(document()),
    });
    await expect(malformed()).rejects.toThrow();
  });
});
