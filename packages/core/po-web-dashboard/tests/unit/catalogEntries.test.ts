import type { WebPluginDefinition } from '@agimon-ai/po-core/web';
import { describe, expect, it } from 'vitest';

import type { CatalogLayer, PluginEntry } from '../../src/types/plugins';
import {
  catalogEntries,
  destinationOf,
  externalServerRows,
  filterEntries,
  formatCategoryLabel,
  groupInstalledEntries,
  INSTALL_LOST_AFTER,
  installReadLost,
  installedStorefront,
  isInstalledTabEntry,
  localPluginEntries,
  matchesShowcase,
  presetSummaries,
} from '../../src/web/lib/catalogEntries';
import { matchPluginDiagnostics, summarizePluginCapabilities } from '../../src/web/lib/pluginCapabilities';

const layer = (id: string, overrides: Partial<CatalogLayer> = {}): CatalogLayer => ({
  id,
  name: id,
  description: `${id} plugin`,
  category: 'Create',
  icon: 'image',
  publisher: 'Agimon',
  tier: 'plugin',
  packages: [`@agimon-ai/po-${id}`],
  installable: true,
  installed: false,
  ...overrides,
});

const presets = {
  defaultPreset: 'Everyday',
  presets: [{ name: 'Everyday', description: '', layers: [{ name: 'image-gen', packages: [] }] }],
  alwaysIncluded: [],
  hash: 'h',
};

describe('local plugin pages', () => {
  it('lists a mounted owner once, only for opted-in panels without an installed catalog page', () => {
    const installed = [{ id: 'acme', packageName: '@internal/acme' }, { id: 'voice' }];
    const panel = { pluginId: 'acme', pluginPage: 'Acme', detail: 'Connect Acme', logo: '/acme.webp' };
    const panels = [panel, panel, { pluginId: 'voice', detail: 'Voice' }, { ...panel, pluginId: 'not-loaded' }];
    const catalog = layer('public-acme', { packages: ['@internal/acme'] });
    expect(localPluginEntries(panels, installed, [catalog])[0]?.logo).toBe('/acme.webp');
    expect(localPluginEntries(panels, installed, [catalog])).toEqual([
      expect.objectContaining({ id: 'local:acme', name: 'Acme', localPluginId: 'acme', install: 'installed' }),
    ]);
    expect(localPluginEntries(panels, installed, [{ ...catalog, installed: true }])).toEqual([]);
  });

  it("draws the panel's own icon as the plugin mark, and the generic icon without one", () => {
    const AcmeLogo = () => null;
    const installed = [{ id: 'acme' }, { id: 'plain' }];
    const panels = [
      { pluginId: 'acme', pluginPage: 'Acme', detail: 'Connect Acme', icon: AcmeLogo },
      { pluginId: 'plain', pluginPage: 'Plain', detail: 'Plain' },
    ];
    const [acme, plain] = localPluginEntries(panels, installed, []);
    expect(acme).toMatchObject({ icon: 'puzzle', mark: AcmeLogo });
    expect(plain).not.toHaveProperty('mark');
  });
});
describe('matchesShowcase', () => {
  const sample = { id: 'coding', packages: ['one', 'two'] };
  const mapped = (card: CatalogLayer) =>
    catalogEntries({ catalog: [card], presets, external: undefined, setups: {}, installs: {} })[0]!;
  const card = layer(sample.id, { baseCatalog: true, packages: ['two', 'one'] });

  it('requires an exact card ID and a complete, unordered package group', () => {
    expect(matchesShowcase(mapped(card), sample)).toBe(true);
    expect(matchesShowcase(mapped({ ...card, id: 'lookalike' }), sample)).toBe(false);
    for (const packages of [[], ['one'], ['one', 'other'], ['two', 'two'], ['one', 'two', 'three']]) {
      expect(matchesShowcase(mapped({ ...card, packages }), sample)).toBe(false);
    }
  });

  it('falls back to text for older hosts, remote entries, reviewed runtime cards, local and external plugins', () => {
    const oldOrRemote = layer(sample.id, { packages: sample.packages });
    const reviewed = { ...card, reviewedRuntime: { release: 'release' } };
    expect(matchesShowcase(mapped(oldOrRemote), sample)).toBe(false);
    expect(matchesShowcase(mapped(reviewed), sample)).toBe(false);
    expect(matchesShowcase({ ...mapped(card), localPluginId: 'local' }, sample)).toBe(false);
    expect(matchesShowcase({ ...mapped(card), source: 'external' }, sample)).toBe(false);
  });
});

describe('catalogEntries', () => {
  it('derives install state, presets and setup, and hides layers that can neither install nor run', () => {
    const entries = catalogEntries({
      catalog: [
        layer('image-gen', { installed: true }),
        layer('calendar'),
        layer('unpinned', { installable: false }),
        layer('browser', { icon: 'not-an-icon' }),
        layer('git'),
      ],
      presets,
      external: undefined,
      setups: { 'image-gen': 'needs-setup' },
      installs: {
        browser: { id: 'op1', layer: 'browser', state: 'verifying', membershipCommitted: false },
        git: { id: 'op2', layer: 'git', state: 'failed', membershipCommitted: false, error: 'offline' },
      },
    });
    expect(entries.map((entry) => [entry.id, entry.install])).toEqual([
      ['image-gen', 'installed'],
      ['calendar', 'available'],
      ['browser', 'installing'],
      ['git', 'failed'],
    ]);
    expect(entries[0]).toMatchObject({ inPresets: ['Everyday'], setup: 'needs-setup' });
    expect(entries[0]!.outsideDefault).toBeUndefined();
    // In a preset that is not the default: a new session will not start with it, and the card must say so.
    const elsewhere = catalogEntries({
      catalog: [layer('image-gen', { installed: true }), layer('calendar', { installed: true })],
      presets: { ...presets, defaultPreset: 'Empty' },
      external: undefined,
      setups: {},
      installs: {},
    });
    expect(elsewhere.map((entry) => entry.outsideDefault)).toEqual([true, undefined]);
    expect(entries[2]!.icon).toBe('puzzle');
  });

  it('passes on a plugin logo only when it is an embedded image', () => {
    const logoOf = (logo: string) =>
      catalogEntries({
        catalog: [layer('browser', { logo })],
        presets,
        external: undefined,
        setups: {},
        installs: {},
      })[0]!.logo;
    expect(logoOf('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA');
    expect(logoOf('https://evil.test/logo.png')).toBeUndefined();
  });

  it('marks an install as finishing once the files are in and only turning on remains', () => {
    const stage = (state: 'installing' | 'committing' | 'reconciling' | 'succeeded') =>
      catalogEntries({
        catalog: [layer('browser')],
        presets,
        external: undefined,
        setups: {},
        installs: { browser: { id: 'op1', layer: 'browser', state, membershipCommitted: false } },
      })[0]!.finishing;
    expect(stage('installing')).toBeUndefined();
    expect(stage('committing')).toBe(true);
    expect(stage('reconciling')).toBe(true);
    expect(stage('succeeded')).toBeUndefined();
  });

  it('keeps Codex and Claude Code plugins on domain activation, apart from curated ids', () => {
    const [entry] = catalogEntries({
      catalog: [],
      presets: undefined,
      external: {
        domains: [],
        plugins: [
          {
            name: 'superpowers',
            origin: { kind: 'marketplace', marketplace: 'superpowers-marketplace' },
            skills: [],
            mcpServers: [],
            hooks: 0,
            domains: ['coding'],
            enabled: false,
          },
        ],
      },
      setups: {},
      installs: {},
    });
    // Switched off, though still listed in a domain: it loads nowhere.
    expect(entry).toMatchObject({ id: 'ext:superpowers', source: 'external', domains: [], inPresets: [] });
    const domainsOf = (enabled: boolean, domains: string[]) =>
      catalogEntries({
        catalog: [],
        presets: undefined,
        external: {
          domains: [],
          plugins: [
            { name: 'p', origin: { kind: 'uploaded' }, skills: [], mcpServers: [], hooks: 0, domains, enabled },
          ],
        },
        setups: {},
        installs: {},
      })[0]!.domains;
    expect(domainsOf(true, ['research'])).toEqual(['research']);
    expect(domainsOf(true, [])).toBe('everywhere');
    expect(domainsOf(false, [])).toEqual([]);
    expect(filterEntries([entry!], 'super', 'From Codex', 'All', 'From Codex')).toHaveLength(1);
    expect(filterEntries([entry!], 'nothing', 'All', 'All', 'From Codex')).toHaveLength(0);
  });

  it('names where Turn on lands for each scope', () => {
    expect(destinationOf(presets, { kind: 'host', label: 'Mac', host: 'Mac' })).toBe('Joins Everyday (host default)');
    expect(destinationOf(presets, { kind: 'workspace', label: 'repo', host: 'Mac' })).toBe(
      'Joins Everyday (this workspace)',
    );
    // The workspace has no default of its own: Turn on changes the host's preset, and the line says so.
    expect(
      destinationOf(
        { ...presets, hash: 'workspace', defaultHash: 'host' },
        { kind: 'workspace', label: 'repo', host: 'Mac' },
      ),
    ).toBe('Joins Everyday (host default)');
  });

  it('gives up on an install only after eight status reads in a row fail', () => {
    const missed = new Map<string, number>();
    for (let read = 1; read < INSTALL_LOST_AFTER; read++) expect(installReadLost(missed, 'op')).toBe(false);
    // A read that succeeds clears the count (the callers delete the id), so the wait starts over.
    missed.delete('op');
    for (let read = 1; read < INSTALL_LOST_AFTER; read++) expect(installReadLost(missed, 'op')).toBe(false);
    expect(installReadLost(missed, 'other')).toBe(false);
    expect(installReadLost(missed, 'op')).toBe(true);
    expect(missed.has('op')).toBe(false);
    expect(missed.get('other')).toBe(1);
  });
});

describe('externalServerRows', () => {
  it('puts a missing key before sign-in, and reads an unknown state or name as not checked', () => {
    const catalog = {
      servers: [
        {
          name: 'linear',
          state: 'needs-auth',
          management: { kind: 'remote' as const, target: 'https://linear.app/mcp' },
        },
        { name: 'sentry', state: 'failed', error: 'exited 3', missingSecrets: ['SENTRY_AUTH_TOKEN'] },
        { name: 'search', state: 'degraded' },
        { name: 'broken', state: 'failed', error: 'exited' },
        { name: 'idle', state: 'not-connected' },
      ],
    };
    const rows = externalServerRows(['linear', 'sentry', 'search', 'broken', 'idle', 'elsewhere'], catalog);
    expect(rows.map((row) => row.status)).toEqual([
      'needs-sign-in',
      'needs-key',
      'connected',
      'failed',
      'not-checked',
      'not-checked',
    ]);
    expect(rows[0]).toMatchObject({ kind: 'remote', target: 'https://linear.app/mcp' });
    expect(rows[1]).toMatchObject({ missingKeys: ['SENTRY_AUTH_TOKEN'] });
    expect(rows[1]!.error).toBeUndefined();
    expect(rows[3]!.error).toBe('exited');
    expect(externalServerRows(['linear'], undefined)[0]!.status).toBe('not-checked');
  });
});

describe('installed grouping, category formatting, presets, and capabilities', () => {
  const entry = (id: string, overrides: Partial<PluginEntry> = {}): PluginEntry => ({
    id,
    name: id,
    description: `${id} description`,
    category: 'creative',
    icon: 'puzzle',
    publisher: 'Po',
    source: 'po',
    install: 'installed',
    setup: 'none',
    inPresets: [],
    ...overrides,
  });

  it('partitions installed entries into attention, installing, on, off, and built-in buckets', () => {
    const items: PluginEntry[] = [
      entry('avail', { install: 'available' }),
      entry('local-ok', { localPluginId: 'layouts', inPresets: [] }),
      entry('local-alert', { localPluginId: 'voice', attention: 1 }),
      entry('po-off', { inPresets: [] }),
      entry('po-on', { inPresets: ['Everyday'] }),
      entry('ext-on', { source: 'external', domains: 'everywhere' }),
      entry('ext-off', { source: 'external', domains: [] }),
      entry('busy', { install: 'installing' }),
      entry('broken', { install: 'failed' }),
    ];
    expect(items.filter(isInstalledTabEntry).map((item) => item.id)).toEqual([
      'local-ok',
      'local-alert',
      'po-off',
      'po-on',
      'ext-on',
      'ext-off',
      'busy',
      'broken',
    ]);
    const storefront = installedStorefront(items);
    expect(storefront.builtIn).toEqual(items.filter((item) => item.localPluginId !== undefined));
    expect(storefront.external).toEqual(items.filter((item) => item.source !== 'po'));
    expect(storefront.groups.map(({ key }) => key)).toEqual(['attention', 'installing', 'on', 'off']);
    const groups = groupInstalledEntries(items);
    expect(groups.map((group) => [group.key, group.entries.map((item) => item.id)])).toEqual([
      ['attention', ['local-alert', 'broken']],
      ['installing', ['busy']],
      ['on', ['po-on', 'ext-on']],
      ['off', ['po-off', 'ext-off']],
      ['builtin', ['local-ok']],
    ]);
  });

  it('sentence-cases raw categories while preserving localized labels and matches publisher/category in search', () => {
    expect(formatCategoryLabel('creative')).toBe('Creative');
    expect(formatCategoryLabel('Built in')).toBe('Built in');
    expect(formatCategoryLabel('Codex and Claude')).toBe('Codex and Claude');
    const items = [
      entry('img', { name: 'Image maker', publisher: 'Agimon Studio', category: 'creative' }),
      entry('git', { name: 'Git helper', publisher: 'Core', category: 'development' }),
    ];
    expect(filterEntries(items, 'agimon', 'All', 'All', 'Ext').map((item) => item.id)).toEqual(['img']);
    expect(filterEntries(items, 'Development', 'All', 'All', 'Ext').map((item) => item.id)).toEqual(['git']);
  });

  it('preserves inherited flag on presetSummaries and uses origin.source as external publisher fallback', () => {
    const summaries = presetSummaries({
      defaultPreset: 'Everyday',
      presets: [
        { name: 'Everyday', description: 'Host', layers: [], inherited: true },
        { name: 'Custom', description: 'Local', layers: [], overridesHost: true },
      ],
      alwaysIncluded: [],
      hash: 'h',
    });
    expect(summaries[0]).toMatchObject({ name: 'Everyday', inherited: true });
    expect(summaries[1]).toMatchObject({ name: 'Custom', overridesHost: true });
    expect(summaries[1]).not.toHaveProperty('inherited');

    const [remote] = catalogEntries({
      catalog: [],
      presets: undefined,
      external: {
        domains: [],
        plugins: [
          {
            name: 'remote-kit',
            origin: { kind: 'git', source: 'github.com/acme/kit' },
            skills: [],
            mcpServers: [],
            hooks: 0,
            domains: [],
            enabled: true,
          },
        ],
      },
      setups: {},
      installs: {},
    });
    expect(remote?.publisher).toBe('github.com/acme/kit');
  });

  it('summarizes deduplicated runtime web capabilities across scopes and matches diagnostics by plugin/layer IDs', () => {
    const stub = () => null;
    const defs: WebPluginDefinition[] = [
      {
        id: 'image-gen',
        tabs: [{ id: 'gallery', label: 'Gallery', panel: stub }],
        host: {
          settingsPanels: [{ id: 'image', label: 'Images', detail: 'Image config', component: stub }],
          themes: [{ name: 'studio', label: 'Studio', scheme: 'dark', tokens: {} }],
        },
        session: {
          toolRenderers: [{ tools: ['generate_image'], message: stub }],
          paletteCommands: [{ id: 'gen', title: 'Generate image', run: () => {} }],
        },
      },
      {
        // Duplicate definition from another scope should deduplicate cleanly
        id: 'image-gen',
        tabs: [{ id: 'gallery', label: 'Gallery', panel: stub }],
      },
    ];
    expect(summarizePluginCapabilities(defs)).toEqual([
      'Tab: Gallery',
      'Theme: Studio',
      'Settings: Images',
      'Command: Generate image',
      'Tool view: generate_image',
    ]);
    const matched = matchPluginDiagnostics(
      [
        { pluginId: 'image-gen', kind: 'render-failed', message: 'Boom' },
        { pluginId: 'image-gen', kind: 'render-failed', message: 'Boom' },
        { pluginId: '@agimon-ai/po-image-gen', kind: 'slot-load-failed', message: 'Failed to load bundle' },
        { pluginId: 'other-plugin', kind: 'render-failed', message: 'Unrelated' },
      ],
      new Set(['image-gen', '@agimon-ai/po-image-gen']),
    );
    expect(matched).toHaveLength(2);
    expect(matched.map((d) => d.kind)).toEqual(['render-failed', 'slot-load-failed']);
  });
});

it('keeps offered metadata independent of setup and distinguishes absent fields from known empty lists', () => {
  const metadata = {
    developer: 'Example',
    requirements: ['Sign in'],
    tools: [{ packageName: 'demo', kind: 'namespace' as const, name: 'images', members: ['generate'] }],
    skills: [],
  };
  const [legacy, current] = catalogEntries({
    catalog: [layer('legacy'), layer('new', { ...metadata, version: '2.0.0' })],
    presets,
    external: undefined,
    installs: {},
    setups: {},
  });
  expect(legacy).not.toHaveProperty('skills');
  expect(current).toMatchObject({ ...metadata, offeredVersion: '2.0.0', publisher: 'Agimon', setup: 'none' });
});
