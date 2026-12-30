import type { CatalogLayer } from '@agimon-ai/po-web-dashboard/types';
import { describe, expect, it } from 'vitest';

import { localEntries, type LocalPluginSources, pluginPageOf } from '../src/screens/localPlugins';

const HOST = '0d5b7f9e-3c1a-4b6e-8f2d-1a2b3c4d5e6f';

const panel = (plugin: string, id: string, pluginPage?: string) => ({
  id,
  label: id,
  pluginId: `${HOST}/${plugin}`,
  detail: `${id} detail`,
  ...(pluginPage === undefined ? {} : { pluginPage }),
});

const layer = (id: string, packages: string[], installed = true): CatalogLayer =>
  ({
    id,
    name: id,
    description: '',
    category: '',
    icon: 'puzzle',
    publisher: 'Po',
    packages,
    installed,
  }) as CatalogLayer;

const sources: LocalPluginSources = {
  panels: [
    panel('notes', 'notes-panel', 'Notes'),
    panel('notes', 'notes-advanced'),
    panel('tools', 'tools-panel'),
    panel('team', 'team-panel', 'Team'),
  ],
  installed: [
    { id: `${HOST}/notes`, packageName: '@me/notes' },
    { id: `${HOST}/tools`, packageName: '@me/tools' },
    { id: `${HOST}/team`, packageName: '@agimon-ai/po-team' },
  ],
};
const catalog = [layer('team', ['@agimon-ai/po-team'])];

describe('localEntries', () => {
  it('waits for the catalog, since only it tells a local plugin from a curated one', () => {
    expect(localEntries(sources, undefined)).toEqual([]);
  });

  it('lists an opted-in plugin by the name it gives, with no publisher to show', () => {
    const [entry, ...rest] = localEntries(sources, catalog);
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      id: 'local:notes',
      localPluginId: `${HOST}/notes`,
      name: 'Notes',
      description: 'notes-panel detail',
      publisher: '',
      source: 'po',
      install: 'installed',
    });
  });
});

describe('pluginPageOf', () => {
  it('sends an opted-in page of a local plugin to that plugin, and a curated one to its installed layer', () => {
    expect(pluginPageOf(sources.panels[0]!, sources.installed, catalog)).toBe('local:notes');
    expect(pluginPageOf(sources.panels[3]!, sources.installed, catalog)).toBe('team');
  });

  it('sends a package of a layer that is not installed to a local plugin page, never to the layer', () => {
    expect(pluginPageOf(sources.panels[3]!, sources.installed, [layer('team', ['@agimon-ai/po-team'], false)])).toBe(
      'local:team',
    );
  });

  it('leaves a page that has not opted in where it is', () => {
    expect(pluginPageOf(sources.panels[1]!, sources.installed, catalog)).toBeUndefined();
    expect(pluginPageOf(sources.panels[2]!, sources.installed, catalog)).toBeUndefined();
  });

  it('keeps every page where it is until the catalog answers or the plugin is installed', () => {
    expect(pluginPageOf(sources.panels[0]!, sources.installed, undefined)).toBeUndefined();
    expect(pluginPageOf(sources.panels[0]!, [], catalog)).toBeUndefined();
  });

  it('names a page the Plugins screen actually lists', () => {
    const listed = localEntries(sources, catalog).map((entry) => entry.id);
    for (const candidate of sources.panels) {
      const page = pluginPageOf(candidate, sources.installed, catalog);
      if (page !== undefined && page !== 'team') expect(listed).toContain(page);
    }
  });
});
