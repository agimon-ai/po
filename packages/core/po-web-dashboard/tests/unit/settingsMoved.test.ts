import { defineWebPlugin, registerLocaleCatalog, resetLocaleForTests, setLocale } from '@agimon-ai/po-core/web';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setDefaultHostId } from '../../src/web/lib/hostIdentity';
import {
  activateWebPluginHost,
  activateWebPluginWorkspace,
  installWebPlugins,
  installWorkspaceWebPlugins,
  resetWebPlugins,
  webPluginRegistryForHost,
} from '../../src/web/lib/pluginRegistry';
import {
  fixedPackageSettingsSection,
  movedSettingsLayer,
  settingsScopeOf,
  settingsSection,
  settingsSectionGroups,
  settingsScopeTwin,
  settingsPluginPageId,
  settingsSections,
} from '../../src/web/lib/settingsSections';

// The host's catalog: po-team belongs to the curated `team` layer; po-voice is no layer at all.
vi.mock('../../src/web/lib/pluginMarketplaceApi', () => ({
  curatedLayerOf: (name?: string) => (name === '@agimon-ai/po-team' ? 'team' : undefined),
  packageTierOf: (name?: string) =>
    ({
      '@agimon-ai/po-notification': 'foundation',
      '@agimon-ai/po-plan': 'mode',
      '@agimon-ai/po-mcp': 'default',
      // A cached catalog from before Scaffold became a fixed foundation.
      '@agimon-ai/po-scaffold': 'default',
    })[name ?? ''],
}));

afterEach(() => {
  setDefaultHostId(undefined);
  resetWebPlugins();
  resetLocaleForTests();
});

describe('settings panel menu metadata', () => {
  it('uses live panel keys locally and for qualified owners without changing raw metadata or ids', () => {
    const panel = { id: 'remote', label: 'Remote control', detail: 'Reach this Po', component: () => null };
    const plugin = defineWebPlugin({ id: 'remote', settingsPanels: [panel] });
    const hostId = '11111111-1111-4111-8111-111111111111';
    installWebPlugins([plugin]);
    webPluginRegistryForHost(hostId).installWebPlugins([plugin]);
    expect(settingsSection('remote')).toMatchObject({ label: panel.label, detail: panel.detail });
    registerLocaleCatalog('zh-CN', {
      'plugin.remote.settingsPanels.remote.label': '远程控制',
      'plugin.remote.settingsPanels.remote.detail': '访问此 Po',
    });
    setLocale('zh-CN');
    for (const id of ['remote', `${hostId}/remote`]) {
      expect(settingsSection(id)).toMatchObject({
        id,
        label: '远程控制',
        detail: '访问此 Po',
        panel: { id: panel.id, label: panel.label, detail: panel.detail },
      });
    }
    setLocale('en');
    expect(settingsSection('remote')).toMatchObject({ label: panel.label, detail: panel.detail });
  });
});

describe('settings destinations', () => {
  it('moves an opted-in panel, but not its siblings or another computer’s settings', () => {
    const panel = { id: 'sign-in', label: 'Connection', detail: '', component: () => null };
    const plugin = defineWebPlugin({
      id: 'internal',
      packageName: '@local/internal',
      settingsPanels: [
        { ...panel, pluginPage: 'Internal' },
        { ...panel, id: 'other' },
      ],
    });
    installWebPlugins([plugin]);
    const host = '22222222-2222-4222-8222-222222222222';
    webPluginRegistryForHost(host).installWebPlugins([plugin]);
    activateWebPluginHost(host);
    expect(settingsSection('sign-in')).toBeUndefined();
    expect(movedSettingsLayer('sign-in')).toBe('local:internal');
    expect(settingsSection('other')).toBeDefined();
    expect(settingsSection(`${host}/sign-in`)).toBeDefined();
    expect(movedSettingsLayer(`${host}/sign-in`)).toBeUndefined();
    const ownHost = '33333333-3333-4333-8333-333333333333';
    setDefaultHostId(ownHost);
    expect(movedSettingsLayer(`${ownHost}/sign-in`)).toBe('local:internal');
  });

  it('resolves the old repository panel id only in the workspace that contributes it', () => {
    const panel = { label: 'Git remote', detail: '', pluginPage: 'Example', component: () => null };
    installWorkspaceWebPlugins('first', [
      defineWebPlugin({ id: 'example-plugin', workspace: { repositorySettingsPanel: panel } }),
    ]);
    activateWebPluginWorkspace('first');
    expect(movedSettingsLayer('repository-example-plugin')).toBe('local:example-plugin');
    expect(settingsSection('repository-example-plugin')).toBeUndefined();
    activateWebPluginWorkspace('second');
    expect(movedSettingsLayer('repository-example-plugin')).toBeUndefined();
  });
  it('moves a curated layer page to its plugin page and keeps every other page', () => {
    installWebPlugins([
      {
        ...defineWebPlugin({
          id: 'team',
          settingsSections: [{ id: 'team', label: 'team', detail: 'helpers', fields: [] }],
        }),
        packageName: '@agimon-ai/po-team',
      },
      {
        ...defineWebPlugin({
          id: 'voice',
          settingsSections: [{ id: 'voice', label: 'voice', detail: 'speech', fields: [] }],
        }),
        packageName: '@agimon-ai/po-voice',
      },
    ]);
    const ids = settingsSections().map((section) => section.id);
    expect(ids).toContain('voice');
    expect(ids).not.toContain('team');
    // Old links still resolve: to the plugin page, never to a missing Settings page.
    expect(settingsSection('team')).toBeUndefined();
    expect(movedSettingsLayer('team')).toBe('team');
    expect(movedSettingsLayer('voice')).toBeUndefined();
  });

  it('moves mode fields and default panels without per-page opt-in', () => {
    installWebPlugins([
      defineWebPlugin({
        id: 'plan',
        packageName: '@agimon-ai/po-plan',
        settingsSections: [{ id: 'planning', label: 'Planning', detail: '', fields: [] }],
      }),
      defineWebPlugin({
        id: 'mcp',
        packageName: '@agimon-ai/po-mcp',
        settingsPanels: [{ id: 'mcp-servers', label: 'MCP servers', detail: '', component: () => null }],
      }),
    ]);
    installWorkspaceWebPlugins('first', [
      defineWebPlugin({
        id: 'mcp',
        packageName: '@agimon-ai/po-mcp',
        workspace: { repositorySettingsPanel: { label: 'MCP servers', detail: '', component: () => null } },
      }),
    ]);
    activateWebPluginWorkspace('first');
    for (const [id, page] of [
      ['planning', 'local:plan'],
      ['mcp-servers', 'local:mcp'],
      ['repository-mcp', 'local:mcp'],
    ]) {
      expect(settingsSection(id)).toBeUndefined();
      expect(movedSettingsLayer(id)).toBe(page);
    }
  });

  it('keeps one Notifications destination with the foundation settings attached', () => {
    const section = { id: 'notifications', label: 'Notifications', detail: '', fields: [] };
    installWebPlugins([
      defineWebPlugin({
        id: 'notification',
        packageName: '@agimon-ai/po-notification',
        settingsSections: [section],
      }),
    ]);
    expect(settingsSections('general').filter(({ id }) => id === section.id)).toHaveLength(1);
    expect(settingsSection(section.id)).toMatchObject({ contribution: section });
    expect(movedSettingsLayer(section.id)).toBeUndefined();
  });

  it('pairs Reviews by owner and places it after Templates in both scopes', () => {
    const panel = { detail: '', component: () => null };
    const reviews = { ...panel, label: 'Reviews' };
    const templates = { ...panel, label: 'Templates' };
    const owner = { id: 'review', packageName: '@agimon-ai/po-review' };
    installWebPlugins([
      defineWebPlugin({ id: 'remote', settingsPanels: [{ ...panel, id: 'remote', label: 'Remote control' }] }),
      defineWebPlugin({ ...owner, settingsPanels: [{ ...reviews, id: 'reviews', order: 150 }] }),
      defineWebPlugin({ id: 'scaffold', settingsPanels: [{ ...templates, id: 'scaffolds', order: 140 }] }),
    ]);
    installWorkspaceWebPlugins('first', [
      defineWebPlugin({ ...owner, workspace: { repositorySettingsPanel: { ...reviews, order: 130 } } }),
      defineWebPlugin({ id: 'scaffold', workspace: { repositorySettingsPanel: { ...templates, order: 120 } } }),
    ]);
    activateWebPluginWorkspace('first');
    const groups = settingsSectionGroups([{ id: 'local', name: 'This host' }], false);
    const ids = (id: string) => groups.find((group) => group.id === id)?.sections.map((section) => section.id) ?? [];
    expect(ids('host').slice(-3)).toEqual(['scaffolds', 'reviews', 'remote']);
    expect(ids('workspace')).not.toContain('repository-review');
    expect(
      settingsSections('repository')
        .filter((section) => section.repositoryPanel)
        .map((section) => section.id),
    ).toEqual(['repository-scaffold', 'repository-review']);
    expect(settingsScopeTwin('reviews')?.id).toBe('repository-review');
    expect(settingsScopeTwin('repository-review')?.id).toBe('reviews');
  });

  it('lists a page offered in both scopes once, under Host, and pairs the two copies', () => {
    const plugin = defineWebPlugin({
      id: 'voice',
      settingsSections: [{ id: 'voice', label: 'Voice', detail: '', fields: [] }],
    });
    installWebPlugins([plugin]);
    installWorkspaceWebPlugins('first', [
      defineWebPlugin({
        id: 'voice',
        workspace: { settingsSections: [{ id: 'voice', label: 'Voice', detail: '', fields: [] }] },
      }),
    ]);
    activateWebPluginWorkspace('first');
    expect(settingsSection('repository-voice')).toBeDefined();
    const groups = settingsSectionGroups([{ id: 'local', name: 'This host' }], false);
    const ids = (id: string) => groups.find((group) => group.id === id)?.sections.map((section) => section.id) ?? [];
    expect(ids('host')).toContain('voice');
    expect(ids('workspace')).not.toContain('repository-voice');
    expect(ids('workspace')).toContain('repositories');
    expect(settingsScopeTwin('voice')?.id).toBe('repository-voice');
    expect(settingsScopeTwin('repository-voice')?.id).toBe('voice');
    // Listed one side at a time, Host and Workspace never share the menu, and Workspace keeps its copy.
    const scoped = (scope: 'host' | 'workspace') =>
      settingsSectionGroups([{ id: 'local', name: 'This host' }], false, 'general', { scope });
    expect(scoped('host').map((group) => group.id)).not.toContain('workspace');
    expect(scoped('host').flatMap((group) => group.sections.map((section) => section.id))).toContain('voice');
    expect(scoped('workspace').map((group) => group.id)).toEqual(['workspace']);
    expect(scoped('workspace')[0]?.sections.map((section) => section.id)).toContain('repository-voice');
    expect(settingsScopeOf(settingsSection('repository-voice'))).toBe('workspace');
    expect(settingsScopeOf(settingsSection('voice'))).toBe('host');
  });

  it('folds presets and extension panels into one Extensions page, keeping old links and the workspace twin', () => {
    const panel = { label: 'Codex and Claude plugins', detail: '', component: () => null };
    const plugin = defineWebPlugin({
      id: 'domain',
      settingsPanels: [{ ...panel, id: 'plugins', menuGroup: 'extensions' }],
    });
    installWebPlugins([plugin]);
    installWorkspaceWebPlugins('first', [
      defineWebPlugin({ id: 'domain', workspace: { repositorySettingsPanel: panel } }),
    ]);
    activateWebPluginWorkspace('first');
    const groups = settingsSectionGroups([{ id: 'local', name: 'This host' }], false);
    const host = groups.find((group) => group.id === 'host')?.sections.map((section) => section.id) ?? [];
    expect(host).toContain('extensions');
    expect(host).not.toContain('presets');
    expect(host).not.toContain('plugins');
    expect(settingsSection('extensions')?.panels?.map(({ id }) => id)).toEqual(['plugins']);
    // An old link to the folded panel opens Extensions.
    expect(settingsSection('plugins')?.id).toBe('extensions');
    expect(settingsScopeTwin('extensions')?.id).toBe('repository-extensions');
    expect(settingsScopeTwin('repository-domain')?.id).toBe('extensions');
  });

  it('folds a workspace extension panel into the workspace Extensions page, keeping its old link', () => {
    const panel = { label: 'Codex and Claude plugins', detail: '', component: () => null };
    installWebPlugins([
      defineWebPlugin({ id: 'domain', settingsPanels: [{ ...panel, id: 'plugins', menuGroup: 'extensions' }] }),
    ]);
    installWorkspaceWebPlugins('first', [
      defineWebPlugin({ id: 'domain', workspace: { repositorySettingsPanel: { ...panel, menuGroup: 'extensions' } } }),
    ]);
    activateWebPluginWorkspace('first');
    const groups = settingsSectionGroups([{ id: 'local', name: 'This host' }], false, 'general', {
      scope: 'workspace',
    });
    const workspace = groups.find((group) => group.id === 'workspace')?.sections.map((section) => section.id) ?? [];
    expect(workspace).toContain('repository-extensions');
    expect(workspace).not.toContain('repository-domain');
    expect(settingsSection('repository-extensions')?.repositoryPanels?.map(({ pluginId }) => pluginId)).toEqual([
      'domain',
    ]);
    // An old link to the folded workspace panel opens the workspace Extensions page.
    expect(settingsSection('repository-domain')?.id).toBe('repository-extensions');
    expect(settingsScopeTwin('extensions')?.id).toBe('repository-extensions');
    expect(settingsScopeTwin('repository-extensions')?.id).toBe('extensions');
  });

  it('lists an extension panel on its own page for a paired computer, which has no Extensions page', () => {
    const remote = '44444444-4444-4444-8444-444444444444';
    webPluginRegistryForHost(remote).installWebPlugins([
      defineWebPlugin({
        id: 'domain',
        settingsPanels: [
          {
            id: 'plugins',
            label: 'Codex and Claude plugins',
            detail: '',
            menuGroup: 'extensions',
            component: () => null,
          },
        ],
      }),
    ]);
    expect(settingsSection(`${remote}/plugins`)).toMatchObject({ id: `${remote}/plugins`, hostId: remote });
    expect(settingsSection(`${remote}/extensions`)).toBeUndefined();
  });
});

it.each(['desktop', 'self-hosted web', 'Cloud'])(
  'filters local-only panels for %s navigation and direct routes',
  (host) => {
    installWebPlugins([
      defineWebPlugin({
        id: 'plan',
        settingsPanels: [
          { id: 'plan-modes', label: 'Plan modes', detail: '', localOnly: true, component: () => null },
          { id: 'other', label: 'Other', detail: '', component: () => null },
        ],
      }),
    ]);
    const cloud = host === 'Cloud';
    expect(settingsSections(undefined, { isSignedInWorkerOrigin: cloud }).some(({ id }) => id === 'plan-modes')).toBe(
      !cloud,
    );
    const navigation = settingsSectionGroups([{ id: 'local', name: 'This host' }], cloud);
    expect(navigation.flatMap(({ sections }) => sections).some(({ id }) => id === 'plan-modes')).toBe(!cloud);
    expect(settingsSection('plan-modes', cloud) !== undefined).toBe(!cloud);
    expect(settingsSection('other', cloud)).toBeDefined();
  },
);

it('keeps Desktop host labels localized when signed in', () => {
  registerLocaleCatalog('vi', { 'webDashboard.home.thisHost': 'Máy chủ này' });
  setLocale('vi');
  const groups = settingsSectionGroups([{ id: 'local', name: 'This host' }], false, 'general', {
    scope: 'host',
    signedIn: true,
  });
  expect(groups[0]?.hosts).toEqual([{ id: 'local', label: 'Máy chủ này' }]);
  expect(settingsScopeOf(settingsSection('providers'), true)).toBe('host');
});

it('selects Global for cloud panels and keeps a connected Desktop separate', () => {
  const desktop = '22222222-2222-4222-8222-222222222222';
  const hosts = [
    { id: 'local', name: 'This host' },
    { id: desktop, name: 'Studio' },
  ];
  const panel = { id: 'autocompact', label: 'Autocompact', detail: '', component: () => null };
  installWebPlugins([defineWebPlugin({ id: 'compact', settingsPanels: [panel] })]);
  webPluginRegistryForHost(desktop).installHostWebPlugins([{ id: 'compact', host: { settingsPanels: [panel] } }]);
  const global = settingsSectionGroups(hosts, true, 'general', { scope: 'global' });
  expect(global.map((group) => group.id)).toEqual(['global', 'browser']);
  expect(global[0]?.sections.map((section) => section.id)).toContain('autocompact');
  expect(settingsScopeOf(settingsSection('autocompact', true), true, true)).toBe('global');
  expect(settingsScopeOf(undefined, true, true)).toBe('global');
  const [host] = settingsSectionGroups(hosts, true, 'general', { scope: 'host' });
  expect(host?.hosts).toEqual([{ id: desktop, label: 'Studio' }]);
  expect(host?.sections.map((section) => section.id)).toContain(desktop + '/autocompact');
  expect(settingsScopeOf(settingsSection(desktop + '/autocompact', true), true, true)).toBe('host');
  expect(settingsSectionGroups(hosts, true, 'general', { scope: 'workspace' })[0]?.id).toBe('workspace');
});

describe('a fixed package that a catalog still calls a plugin', () => {
  const owner = { id: 'scaffold', packageName: '@agimon-ai/po-scaffold' };
  const panel = { id: 'scaffolds', label: 'Templates', detail: '', component: () => null };
  const layer = { id: 'scaffold', tier: 'default', installed: true, packages: [owner.packageName] };

  it.each([
    ['a missing catalog', undefined],
    ['a fresh catalog', { layers: [], packageTiers: { [owner.packageName]: 'foundation' } }],
    ['a stale catalog tier', { layers: [], packageTiers: { [owner.packageName]: 'default' } }],
    ['a stale installed layer', { layers: [layer], packageTiers: {} }],
  ])('keeps Templates in Settings with %s', (_name, catalog) => {
    expect(settingsPluginPageId(owner, undefined, catalog as never)).toBeUndefined();
    installWebPlugins([defineWebPlugin({ ...owner, settingsPanels: [panel] })]);
    expect(settingsSections('general').filter(({ id }) => id === panel.id)).toHaveLength(1);
    expect(movedSettingsLayer(panel.id)).toBeUndefined();
  });

  it('sends a cold old plugin link to the Settings page, and leaves real plugin pages alone', () => {
    installWebPlugins([
      defineWebPlugin({ ...owner, settingsPanels: [panel] }),
      defineWebPlugin({
        id: 'mcp',
        packageName: '@agimon-ai/po-mcp',
        settingsPanels: [{ ...panel, id: 'mcp-servers' }],
      }),
    ]);
    expect(fixedPackageSettingsSection('local:scaffold')).toBe('scaffolds');
    expect(fixedPackageSettingsSection('local:mcp')).toBeUndefined();
    expect(fixedPackageSettingsSection('local:missing')).toBeUndefined();
  });
});
