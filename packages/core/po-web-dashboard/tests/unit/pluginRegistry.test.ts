import {
  type TransientTab,
  defineSessionChannel,
  defineSlot,
  defineWebPlugin,
  registerLocaleCatalog,
  setLocale,
} from '@agimon-ai/po-core/web';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setDefaultHostId } from '../../src/web/lib/hostIdentity';
import { leaderGroup } from '../../src/web/lib/leaderTree';
import {
  createWebPluginRegistry,
  hostPluginProviders,
  activateWebPluginSession,
  activateWebPluginHost,
  webPluginRegistryForHost,
  installedWebPlugins,
  activityGroupSlot,
  bindSessionWebWorkspace,
  dispatchChannelFrame,
  dropPluginSessionData,
  HOST_SLOTS,
  installHostWebPlugins,
  installWorkspaceWebPlugins,
  activateWebPluginWorkspace,
  installSessionWebPlugins,
  installWebPlugins,
  paletteCommands,
  pluginHomeContributions,
  dashboardTileFills,
  dashboardTileFillsAcrossHosts,
  hostSlotFillsAcrossHosts,
  legacyHomeAppFills,
  parseDashboardTileData,
  removeWorkspaceWebPlugins,
  pluginActivityGroups,
  pluginContextActions,
  pluginDockFaces,
  pluginLeaderBindings,
  pluginUserMessageActions,
  pluginModes,
  pluginRepositorySettingsPanels,
  pluginSelectionAxes,
  pluginToolRenderer,
  removeSessionWebPlugins,
  replaceWebPluginSlot,
  resetWebPlugins,
  sessionToolRenderer,
  setWebPluginLoadDiagnostics,
  slotFills,
  startPluginDefinitions,
  startWebPlugins,
  subscribeWebPluginRegistry,
  webPluginDiagnostics,
  webPluginRegistryRevision,
  webTabs,
  workspaceSlotFills,
  hostSlotFills,
} from '../../src/web/lib/pluginRegistry';
import { pluginSlotFills } from '../../src/web/lib/pluginSlotProps';
import { setShellBridge } from '../../src/web/lib/selfHostShell';
import { settingsSection, settingsSections } from '../../src/web/lib/settingsSections';
import {
  closeTransientTab,
  openTransientTab,
  resetTransientTabs,
  transientTabsStore,
} from '../../src/web/stores/transientTabsStore';

it('selects a host global registry without inventing a focused session', () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  webPluginRegistryForHost(hostId).installHostWebPlugins([defineWebPlugin({ id: 'host-plugin', host: {} })]);
  let changes = 0;
  const stop = subscribeWebPluginRegistry(() => {
    changes += 1;
  });
  activateWebPluginHost(hostId);
  expect(installedWebPlugins().map((plugin) => plugin.id)).toEqual([`${hostId}/host-plugin`]);
  const notified = changes;
  activateWebPluginHost(hostId);
  expect(changes).toBe(notified);
  activateWebPluginHost(undefined);
  expect(installedWebPlugins()).toEqual([]);
  stop();
});

it('joins two host registries and deduplicates shared tiles without joining host-local tiles', () => {
  const hosts = [
    { id: '11111111-1111-4111-8111-111111111111', connected: false },
    { id: '22222222-2222-4222-8222-222222222222', connected: true },
  ];
  for (const host of hosts)
    webPluginRegistryForHost(host.id).installHostWebPlugins([
      defineWebPlugin({
        id: 'apps',
        host: {
          fills: [
            {
              slot: HOST_SLOTS.dashboardTiles,
              id: 'shared',
              component: Panel,
              data: { version: 1, title: 'Shared', dataScope: 'global' },
            },
            {
              slot: HOST_SLOTS.dashboardTiles,
              id: 'local',
              component: Panel,
              data: { version: 1, title: 'Local', dataScope: 'host', combinesComputers: true },
            },
          ],
        },
      }),
    ]);
  const joined = dashboardTileFillsAcrossHosts(hosts);
  expect(joined.map(({ hostId, fill }) => [hostId, fill.id])).toEqual([
    [hosts[0]!.id, 'local'],
    [hosts[1]!.id, 'local'],
    [hosts[1]!.id, 'shared'],
  ]);
  expect(joined.find(({ fill }) => fill.id === 'shared')?.global).toBe(true);
  expect(hostSlotFillsAcrossHosts(hosts, HOST_SLOTS.dashboardTiles)).toEqual(joined);
  activateWebPluginHost(hosts[0]!.id);
  expect(dashboardTileFillsAcrossHosts(hosts)).toEqual(joined);
});

interface ItemsPayload {
  items: string[];
}

function Panel(): null {
  return null;
}

function Other(): null {
  return null;
}

function itemsChannel(log: string[], channel = 'demo_items', tag = channel) {
  return defineSessionChannel<ItemsPayload>({
    channel,
    parse(input) {
      if (typeof input !== 'object' || input === null) return null;
      const items = (input as { items?: unknown }).items;
      return Array.isArray(items) ? { items: items.filter((item) => typeof item === 'string') as string[] } : null;
    },
    apply(sessionId, payload) {
      log.push(`apply:${tag}:${sessionId}:${payload.items.join(',')}`);
    },
    drop(sessionId) {
      log.push(`drop:${tag}:${sessionId}`);
    },
  });
}

const kinds = () => webPluginDiagnostics().map((entry) => [entry.pluginId, entry.kind]);

afterEach(() => resetWebPlugins());

it('discovers nonblocking attention and session sources without claiming a dialog', () => {
  const subscribe = () => () => {};
  const attentionCountSource = { subscribe, getSnapshot: (sessionId: string) => Number(sessionId === 'a') };
  const inlineRetentionSource = { subscribe, shouldRetainInline: () => true };
  installWebPlugins([
    defineWebPlugin({
      id: 'attention',
      fills: [{ id: 'notice', slot: HOST_SLOTS.composerAttention, component: Panel }],
      activityGroups: [{ name: 'review', keys: 'a r', order: 1, attentionCountSource }],
      toolRenderers: [
        { tools: ['review'], message: Panel, inlineRetentionSource },
        { tools: ['legacy'], message: Panel },
      ],
    }),
  ]);
  expect(slotFills('composer-attention').map((fill) => fill.id)).toEqual(['notice']);
  expect(slotFills(HOST_SLOTS.dialogPrompt)).toEqual([]);
  expect(pluginToolRenderer('legacy')?.inlineRetentionSource).toBeUndefined();
  expect(pluginToolRenderer('review')?.inlineRetentionSource).toBe(inlineRetentionSource);
  const counts = pluginActivityGroups()[0]?.attentionCountSource;
  expect(counts?.getSnapshot('a')).toBe(1);
  expect(counts?.getSnapshot('b')).toBe(0);
});

describe('slot load diagnostics', () => {
  const failed = (pluginId: string) => ({ pluginId, kind: 'slot-load-failed' as const, message: 'could not load' });

  it('reports the failed slots of the visible global, workspace and session mounts', () => {
    setWebPluginLoadDiagnostics({ scope: 'host' }, [failed('g')]);
    setWebPluginLoadDiagnostics({ scope: 'workspace', workspaceId: 'w1' }, [failed('w1')]);
    setWebPluginLoadDiagnostics({ scope: 'workspace', workspaceId: 'w2' }, [failed('w2')]);
    setWebPluginLoadDiagnostics({ scope: 'session', workspaceId: 'w1', sessionId: 's1' }, [failed('s1')]);
    expect(kinds()).toEqual([['g', 'slot-load-failed']]);
    activateWebPluginWorkspace('w2');
    expect(kinds().map(([id]) => id)).toEqual(['g', 'w2']);
    bindSessionWebWorkspace('s1', 'w1');
    installSessionWebPlugins('s1', []);
    activateWebPluginSession('s1');
    expect(kinds().map(([id]) => id)).toEqual(['g', 'w1', 's1']);

    const before = webPluginRegistryRevision();
    setWebPluginLoadDiagnostics({ scope: 'session', workspaceId: 'w1', sessionId: 's1' }, []);
    expect(webPluginRegistryRevision()).toBeGreaterThan(before);
    expect(kinds().map(([id]) => id)).toEqual(['g', 'w1']);
    setWebPluginLoadDiagnostics({ scope: 'session', workspaceId: 'w1', sessionId: 's1' }, [failed('s1')]);
    removeSessionWebPlugins('s1');
    activateWebPluginSession(null);
    activateWebPluginWorkspace('w1');
    expect(kinds().map(([id]) => id)).toEqual(['g', 'w1']);
  });

  it('skips one malformed live plugin and keeps the rest of the mount', () => {
    const renderer = { tools: ['bash'], message: Panel };
    installHostWebPlugins([
      defineWebPlugin({ id: 'activity', host: {} }),
      defineWebPlugin({
        id: 'twice',
        host: {
          tabs: [
            { id: 't', label: 'one', panel: Panel },
            { id: 't', label: 'two', panel: Panel },
          ],
        },
      }),
      defineWebPlugin({ id: 'good', host: { toolRenderers: [renderer] } }),
    ]);
    expect(pluginToolRenderer('bash')).toBe(renderer);
    expect(kinds()).toEqual([
      ['activity', 'invalid-plugin'],
      ['twice', 'invalid-plugin'],
    ]);
  });
});

describe('the web plugin registry', () => {
  it('resolves retained diagnostics from the current catalog without reinstalling plugins', () => {
    const unregister = registerLocaleCatalog('zh-CN', {
      'webDashboard.diagnostic.duplicatePlugin': "Web 插件 ID '{pluginId}' 重复声明，保留第一个定义。",
    });
    const registry = createWebPluginRegistry();
    registry.installWebPlugins([defineWebPlugin({ id: 'same' }), defineWebPlugin({ id: 'same' })]);
    try {
      for (const [locale, expected] of [
        ['en', "Web plugin id 'same' is declared twice; keeping the first definition."],
        ['zh-CN', "Web 插件 ID 'same' 重复声明，保留第一个定义。"],
        ['en', "Web plugin id 'same' is declared twice; keeping the first definition."],
      ]) {
        setLocale(locale);
        const diagnostic = registry.webPluginDiagnostics().find((entry) => entry.kind === 'duplicate-plugin')!;
        expect(diagnostic.message).toBe(expected);
        expect(diagnostic.pluginId).toBe('same');
      }
    } finally {
      setLocale('en');
      unregister();
    }
  });
  it('keeps contributed settings getters live after installation', () => {
    const registry = createWebPluginRegistry();
    let chinese = false;
    registry.installHostWebPlugins([
      {
        id: 'settings-copy',
        host: {
          settingsSections: [
            {
              id: 'copy',
              get label() {
                return chinese ? '设置' : 'Settings';
              },
              get detail() {
                return chinese ? '偏好设置' : 'Preferences';
              },
              get fields() {
                return [{ id: 'name', kind: 'text' as const, keyPath: ['name'], label: chinese ? '名称' : 'Name' }];
              },
            },
          ],
        },
      },
    ]);
    const installed = registry.pluginSettingsSections()[0]!;
    for (const [locale, expected] of [
      [false, 'Name'],
      [true, '名称'],
      [false, 'Name'],
    ] as const) {
      chinese = locale;
      expect(installed.fields[0]?.label).toBe(expected);
      expect(installed.fields[0]?.keyPath).toEqual(['name']);
      expect(installed.label).toBe(chinese ? '设置' : 'Settings');
    }
  });
  it('serves a tool renderer by tool name and keeps the first claim, recording the second', () => {
    const renderer = { tools: ['bash', 'read'], message: Panel };
    installWebPlugins([defineWebPlugin({ id: 'tools', toolRenderers: [renderer] })]);
    expect(pluginToolRenderer('bash')).toBe(renderer);
    expect(pluginToolRenderer('read')).toBe(renderer);
    expect(pluginToolRenderer('edit')).toBeUndefined();

    resetWebPlugins();
    const family = {
      tools: [],
      matches: (name: string, statuses: Readonly<Record<string, string>>) =>
        (statuses['po-mcp'] ?? '').split(',').some((server) => name.startsWith(`${server}_`)),
      message: Panel,
    };
    installWebPlugins([
      defineWebPlugin({ id: 'exact', toolRenderers: [{ tools: ['github_issues'], message: Panel }] }),
      defineWebPlugin({ id: 'family', toolRenderers: [family] }),
    ]);
    // The exact claim wins over the matcher; the matcher covers the rest of the family.
    expect(pluginToolRenderer('github_issues', { 'po-mcp': 'github' })?.message).toBe(Panel);
    expect(pluginToolRenderer('github_search', { 'po-mcp': 'github' })).toBe(family);
    expect(pluginToolRenderer('github_search', {})).toBeUndefined();
    expect(pluginToolRenderer('github_search')).toBeUndefined();

    resetWebPlugins();
    const first = { tools: ['bash'], message: Panel };
    const second = { tools: ['bash', 'edit'], message: Other };
    installWebPlugins([
      defineWebPlugin({ id: 'one', toolRenderers: [first] }),
      defineWebPlugin({ id: 'two', toolRenderers: [second] }),
    ]);
    // A second claim on the same tool is a diagnostic, not a failure: the
    // first keeps the tool and the second still gets the names nobody holds.
    expect(pluginToolRenderer('bash')).toBe(first);
    expect(pluginToolRenderer('edit')).toBe(second);
    expect(kinds()).toEqual([['two', 'duplicate-tool']]);
    expect(webPluginDiagnostics()[0]?.message).toContain("tool 'bash' is already provided by 'one'");
  });

  it('passes persisted details to runtime matchers without live statuses and preserves exact claims', () => {
    const details = { server: 'demo', tool: 'widget' };
    const seen: unknown[] = [];
    const historical = {
      tools: [],
      matches: (_name: string, _statuses: Readonly<Record<string, string>>, payload?: unknown) => {
        seen.push(payload);
        return payload === details;
      },
      message: Panel,
    };
    const exact = { tools: ['demo_exact'], message: Other };
    installWebPlugins([
      defineWebPlugin({ id: 'history', toolRenderers: [historical] }),
      defineWebPlugin({ id: 'exact', toolRenderers: [exact] }),
    ]);
    expect(pluginToolRenderer('demo_widget', {}, details)).toBe(historical);
    expect(seen).toEqual([details]);
    expect(pluginToolRenderer('demo_widget')).toBeUndefined();
    expect(pluginToolRenderer('demo_exact', {}, details)).toBe(exact);
    expect(seen).toEqual([details, undefined]);
  });

  it('resolves a session renderer exact-first, then by matcher, without activating the session', () => {
    const details = { server: 'github', tool: 'search' };
    const family = {
      tools: [],
      matches: (name: string, statuses: Readonly<Record<string, string>>, payload?: unknown) =>
        payload === details || (statuses['po-mcp'] ?? '').split(',').some((server) => name.startsWith(`${server}_`)),
      message: Panel,
    };
    const exact = { tools: ['github_issues'], message: Other };
    installSessionWebPlugins('session-a', [
      defineWebPlugin({ id: 'family', toolRenderers: [family] }),
      defineWebPlugin({ id: 'exact', toolRenderers: [exact] }),
    ]);

    expect(sessionToolRenderer('session-a', 'github_issues', { 'po-mcp': 'github' })).toBe(exact);
    expect(sessionToolRenderer('session-a', 'github_search', { 'po-mcp': 'github' })).toBe(family);
    expect(sessionToolRenderer('session-a', 'github_search', {}, details)).toBe(family);
    expect(sessionToolRenderer('session-a', 'github_search')).toBeUndefined();
    // Session lookups read that session's composition, not the active one.
    expect(pluginToolRenderer('github_search', { 'po-mcp': 'github' })).toBeUndefined();
    expect(sessionToolRenderer('session-b', 'github_issues')).toBeUndefined();
  });

  it('keeps host fallback and later matchers reachable when a runtime matcher throws', () => {
    const broken = {
      tools: [],
      message: Panel,
      matches: () => {
        throw new Error('Broken matcher');
      },
    };
    const valid = { tools: [], message: Other, matches: (name: string) => name === 'owned' };
    const plugins = [defineWebPlugin({ id: 'matchers', toolRenderers: [broken, valid] })];
    installWebPlugins(plugins);
    installSessionWebPlugins('origin', plugins);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(pluginToolRenderer('owned')).toBe(valid);
      expect(sessionToolRenderer('origin', 'owned')).toBe(valid);
      expect(pluginToolRenderer('unowned')).toBeUndefined();
      expect(sessionToolRenderer('origin', 'unowned')).toBeUndefined();
      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith('Plugin tool matcher failed; continuing renderer lookup.', {
        error: new Error('Broken matcher'),
      });
    } finally {
      warn.mockRestore();
    }
  });
  it('orders dock faces, keeps the first collision, and reserves host faces', () => {
    installWebPlugins([
      defineWebPlugin({ id: 'later', dockFaces: [{ id: 'notes', label: 'notes', order: 20, panel: Other }] }),
      defineWebPlugin({ id: 'first', dockFaces: [{ id: 'authoring', label: 'authoring', order: 10, panel: Panel }] }),
      defineWebPlugin({ id: 'collision', dockFaces: [{ id: 'notes', label: 'other notes', panel: Panel }] }),
    ]);

    expect(pluginDockFaces().map(({ id, label }) => [id, label])).toEqual([
      ['authoring', 'authoring'],
      ['notes', 'notes'],
    ]);
    expect(kinds()).toEqual([['collision', 'duplicate-dock-face']]);

    resetWebPlugins();
    expect(() =>
      installWebPlugins([
        defineWebPlugin({ id: 'bad', dockFaces: [{ id: 'activity', label: 'activity', panel: Panel }] }),
      ]),
    ).toThrow(/reserved by the host/);
  });

  it('installs contributions once and serves them per host slot', () => {
    installWebPlugins([
      defineWebPlugin({
        id: 'demo',
        tabs: [{ id: 'demo', label: 'demo', panel: Panel }],
        overlays: [{ id: 'demo-overlay', component: Panel }],
        railSections: [{ id: 'demo-rail', component: Panel }],
        contextSections: [{ id: 'demo-context', component: Panel }],
        selectionBarItems: [{ id: 'demo-selection', component: Panel }],
        composerActions: [{ id: 'demo-composer', component: Panel }],
        composerMenuItems: [{ id: 'demo-menu', component: Panel }],
        activitySections: [{ id: 'demo-activity', component: Panel }],
        paletteCommands: [{ id: 'demo-command', title: 'demo command', run: () => undefined }],
        contextActions: [
          { id: 'launch', label: 'Launch', detail: 'launch work', kinds: ['work-item'], run: () => undefined },
        ],
      }),
    ]);
    expect(webTabs().map((tab) => tab.id)).toEqual(['demo']);
    expect(slotFills(HOST_SLOTS.overlay).map((fill) => fill.id)).toEqual(['demo-overlay']);
    expect(slotFills(HOST_SLOTS.rail).map((fill) => fill.id)).toEqual(['demo-rail']);
    expect(slotFills(HOST_SLOTS.context).map((fill) => fill.id)).toEqual(['demo-context']);
    expect(slotFills(HOST_SLOTS.selectionBar).map((fill) => fill.id)).toEqual(['demo-selection']);
    expect(slotFills(HOST_SLOTS.composerActions).map((fill) => fill.id)).toEqual(['demo-composer']);
    expect(slotFills(HOST_SLOTS.composerMenu).map((fill) => fill.id)).toEqual(['demo-menu']);
    // No group is named demo-activity, so the section lands in the activity tail.
    expect(slotFills(HOST_SLOTS.activity).map((fill) => [fill.pluginId, fill.id, fill.order])).toEqual([
      ['demo', 'demo-activity', 1000],
    ]);
    expect(slotFills('nobody.declared')).toEqual([]);
    expect(paletteCommands().map((command) => command.id)).toEqual(['demo-command']);
    expect(pluginContextActions().map(({ pluginId, id, label }) => [pluginId, id, label])).toEqual([
      ['demo', 'launch', 'Launch'],
    ]);
    expect(webPluginDiagnostics()).toEqual([]);

    expect(() => installWebPlugins([])).toThrow(/already installed/);
  });

  it('collects user-message actions in stable display order and keeps plugin ids', () => {
    installWebPlugins([
      defineWebPlugin({
        id: 'zeta',
        userMessageActions: [
          { id: 'later', label: 'Later', order: 20, run: () => undefined },
          { id: 'same-order', label: 'Same order', run: () => undefined },
        ],
      }),
      defineWebPlugin({
        id: 'alpha',
        userMessageActions: [{ id: 'first', label: 'First', order: 10, run: () => undefined }],
      }),
    ]);

    expect(pluginUserMessageActions().map(({ pluginId, id }) => [pluginId, id])).toEqual([
      ['alpha', 'first'],
      ['zeta', 'later'],
      ['zeta', 'same-order'],
    ]);
  });

  it('separates user-message action ids by plugin and rejects duplicates inside one plugin', () => {
    installWebPlugins([
      defineWebPlugin({
        id: 'one',
        userMessageActions: [{ id: 'capture', label: 'Capture', run: () => undefined }],
      }),
      defineWebPlugin({
        id: 'two',
        userMessageActions: [{ id: 'capture', label: 'Capture again', run: () => undefined }],
      }),
    ]);
    expect(pluginUserMessageActions()).toHaveLength(2);

    resetWebPlugins();
    expect(() =>
      installWebPlugins([
        defineWebPlugin({
          id: 'one',
          userMessageActions: [
            { id: 'capture', label: 'Capture', run: () => undefined },
            { id: 'capture', label: 'Again', run: () => undefined },
          ],
        }),
      ]),
    ).toThrow(/user message action 'capture' twice/);
  });

  it('orders repository management panels without sharing repository ownership with plugins', () => {
    const plugins = [
      defineWebPlugin({
        id: 'later',
        repositorySettingsPanel: { label: 'later', detail: 'later panel', order: 20, component: Other },
      }),
      defineWebPlugin({
        id: 'first',
        repositorySettingsPanel: { label: 'first', detail: 'first panel', order: 10, component: Panel },
      }),
    ];
    installHostWebPlugins(plugins.map(({ id, ...contributions }) => ({ id, host: contributions })));
    installWorkspaceWebPlugins(
      'repo',
      plugins.map(({ id, ...contributions }) => ({ id, workspace: contributions })),
    );
    activateWebPluginWorkspace('repo');

    expect(pluginRepositorySettingsPanels()).toEqual([
      { pluginId: 'first', label: 'first', detail: 'first panel', order: 10, component: Panel },
      { pluginId: 'later', label: 'later', detail: 'later panel', order: 20, component: Other },
    ]);
  });

  it('finds a workspace new-session fill for its own workspace whatever is focused', () => {
    const Dialog = () => null;
    installWorkspaceWebPlugins('repo', [
      { id: 'git', workspace: { fills: [{ slot: HOST_SLOTS.newSession, id: 'git-new-session', component: Dialog }] } },
    ]);
    installWorkspaceWebPlugins('other', [{ id: 'plain', workspace: {} }]);
    installSessionWebPlugins('in-other', [
      { id: 'session-only', session: { fills: [{ slot: HOST_SLOTS.newSession, id: 'late', component: Dialog }] } },
    ]);
    activateWebPluginWorkspace('other');
    activateWebPluginSession('in-other');

    expect(workspaceSlotFills('repo', HOST_SLOTS.newSession)).toEqual([
      expect.objectContaining({ pluginId: 'git', id: 'git-new-session', component: Dialog }),
    ]);
    expect(workspaceSlotFills('other', HOST_SLOTS.newSession)).toEqual([]);
    expect(workspaceSlotFills('unknown', HOST_SLOTS.newSession)).toEqual([]);
  });

  it('finds global Home app cards whatever session is focused, never a session fill', () => {
    const Card = () => null;
    installHostWebPlugins([
      { id: 'calendar', host: { fills: [{ slot: HOST_SLOTS.homeApps, id: 'calendar', component: Card }] } },
    ]);
    installSessionWebPlugins('focused', [
      { id: 'session-only', session: { fills: [{ slot: HOST_SLOTS.homeApps, id: 'late', component: Card }] } },
    ]);
    activateWebPluginSession('focused');

    expect(hostSlotFills(HOST_SLOTS.homeApps)).toEqual([
      expect.objectContaining({ pluginId: 'calendar', id: 'calendar', component: Card }),
    ]);
  });

  it.each(['home', 'session'] as const)('keeps Worker rail fills across session navigation from %s', (initial) => {
    const Rail = () => null;
    const hostId = '11111111-1111-1111-1111-111111111111';
    const workspaceId = `${hostId}/workspace`;
    const first = `${hostId}/first`;
    const next = `${hostId}/next`;
    const other = '22222222-2222-2222-2222-222222222222/foreign';
    const expected = [expect.objectContaining({ pluginId: 'calendar', id: 'calendar' })];
    setDefaultHostId(hostId);
    try {
      if (initial === 'session') activateWebPluginSession(first);
      installHostWebPlugins([{ id: 'calendar', host: { fills: [{ slot: 'rail', id: 'calendar', component: Rail }] } }]);
      installWorkspaceWebPlugins(workspaceId, []);
      for (const id of [first, next]) {
        bindSessionWebWorkspace(id, workspaceId);
        installSessionWebPlugins(id, []);
      }
      expect(hostSlotFills('rail')).toEqual(expected);
      expect(pluginSlotFills('rail', null, workspaceId)).toEqual(expected);
      for (const id of [first, next, null]) {
        activateWebPluginSession(id);
        expect(pluginSlotFills('rail', id)).toEqual(expected);
      }
      activateWebPluginSession(other);
      expect(pluginSlotFills('rail', other)).toEqual([]);
    } finally {
      setDefaultHostId(undefined);
    }
  });

  it('hides local-only settings and empty groups only in Worker shells', () => {
    const registry = createWebPluginRegistry();
    registry.installHostWebPlugins([
      {
        id: 'voice',
        host: {
          settingsSections: [
            {
              id: 'voice',
              label: 'voice',
              detail: 'voice settings',
              fields: [
                {
                  id: 'engine',
                  label: 'Engine',
                  kind: 'text',
                  keyPath: ['voice', 'engine'],
                  group: 'local',
                  localOnly: true,
                },
                { id: 'language', label: 'Language', kind: 'text', keyPath: ['voice', 'language'], group: 'daily' },
              ],
              groups: [
                { id: 'local', label: 'Local engine' },
                { id: 'daily', label: 'Daily work' },
              ],
            },
          ],
        },
      },
    ]);
    try {
      vi.stubGlobal('window', { poDesktop: { platform: 'self-host' } });
      const edge = registry.pluginSettingsSections()[0]!;
      expect(edge.fields.map((field) => field.id)).toEqual(['language']);
      expect(edge.groups?.map((group) => group.id)).toEqual(['daily']);
      vi.stubGlobal('window', { poDesktop: { platform: 'desktop' } });
      expect(registry.pluginSettingsSections()[0]!.fields).toHaveLength(2);
      vi.stubGlobal('window', { poDesktop: { platform: 'web' } });
      expect(registry.pluginSettingsSections()[0]!.fields).toHaveLength(2);
      // A Worker page builds its bridge in memory and never writes window.poDesktop.
      vi.stubGlobal('window', {});
      setShellBridge({ platform: 'self-host' });
      expect(registry.pluginSettingsSections()[0]!.fields.map((field) => field.id)).toEqual(['language']);
    } finally {
      setShellBridge(undefined);
      vi.unstubAllGlobals();
    }
  });

  it('drops a settings page whose every field is local-only in Worker shells', () => {
    const registry = createWebPluginRegistry();
    const field = {
      id: 'engine',
      label: 'Engine',
      kind: 'text' as const,
      keyPath: ['voice', 'engine'],
      localOnly: true,
    };
    registry.installHostWebPlugins([
      { id: 'voice', host: { settingsSections: [{ id: 'voice', label: 'voice', detail: 'voice', fields: [field] }] } },
    ]);
    try {
      vi.stubGlobal('window', { poDesktop: { platform: 'self-host' } });
      expect(registry.pluginSettingsSections()).toEqual([]);
      vi.stubGlobal('window', { poDesktop: { platform: 'web' } });
      expect(registry.pluginSettingsSections()).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('separates general sections from repository defaults and package panels', () => {
    const plugins = [
      defineWebPlugin({
        id: 'mcp',
        repositorySettingsPanel: { label: 'MCP servers', detail: 'servers and authorization', component: Panel },
      }),
      defineWebPlugin({
        id: 'planning',
        settingsSections: [{ id: 'planning', label: 'planning', detail: 'plan models', fields: [] }],
      }),
    ];
    installHostWebPlugins(plugins.map(({ id, ...contributions }) => ({ id, host: contributions })));
    installWorkspaceWebPlugins(
      'repo',
      plugins.map(({ id, ...contributions }) => ({ id, workspace: contributions })),
    );
    activateWebPluginWorkspace('repo');

    expect(settingsSections('general').map((section) => section.id)).toEqual([
      'providers',
      'extensions',
      'devices',
      'images',
      'appearance',
      'notifications',
      'planning',
      'language',
      'account-preferences',
    ]);
    // A contributed page is offered in both workspaces: the repository copy edits
    // the same keys in the selected repository's config.
    expect(settingsSections('repository').map((section) => section.id)).toEqual([
      'repositories',
      'repository-ai',
      'repository-extensions',
      'repository-mcp',
      'repository-planning',
    ]);
  });

  it('places a self-drawn page in the general workspace only, in menu order', () => {
    const plugins = [
      defineWebPlugin({
        id: 'log',
        settingsPanels: [{ id: 'metrics', label: 'metrics', detail: 'tokens and cost', component: Panel }],
      }),
      defineWebPlugin({
        id: 'planning',
        settingsSections: [{ id: 'planning', label: 'planning', detail: 'plan models', fields: [] }],
      }),
    ];
    installHostWebPlugins(plugins.map(({ id, ...contributions }) => ({ id, host: contributions })));
    installWorkspaceWebPlugins('repo', [
      { id: 'planning', workspace: { settingsSections: plugins[1].settingsSections } },
    ]);
    activateWebPluginWorkspace('repo');

    expect(settingsSections('general').map((section) => section.id)).toEqual([
      'providers',
      'extensions',
      'devices',
      'images',
      'appearance',
      'notifications',
      'planning',
      'metrics',
      'language',
      'account-preferences',
    ]);
    // A drawn page reports rather than writes, so unlike a contributed section
    // it has no repository copy to offer.
    expect(settingsSections('repository').map((section) => section.id)).toEqual([
      'repositories',
      'repository-ai',
      'repository-extensions',
      'repository-planning',
    ]);
    expect(settingsSections('general').find((section) => section.id === 'metrics')?.panel?.pluginId).toBe('log');
  });

  it('refuses a panel whose id a section already claimed', () => {
    installWebPlugins([
      defineWebPlugin({
        id: 'planning',
        settingsSections: [{ id: 'metrics', label: 'metrics', detail: 'fields', fields: [] }],
      }),
      defineWebPlugin({
        id: 'log',
        settingsPanels: [{ id: 'metrics', label: 'metrics', detail: 'drawn', component: Panel }],
      }),
    ]);

    // Both would route at /settings/metrics, so the second is a diagnostic and
    // the first keeps the id.
    expect(settingsSections('general').filter((section) => section.id === 'metrics')).toHaveLength(1);
    expect(settingsSections('general').find((section) => section.id === 'metrics')?.panel).toBeUndefined();
    expect(webPluginDiagnostics().map((diagnostic) => diagnostic.kind)).toContain('duplicate-settings-section');
  });

  it('collects leader bindings in install order and refuses keys the TUI would', () => {
    const group = { key: 'w', label: 'workflows' };
    installWebPlugins([
      defineWebPlugin({
        id: 'workflows',
        leaderBindings: [
          { id: 'w.runs', path: [group, { key: 'r', label: 'runs' }], run: () => undefined },
          { id: 'w.launch', path: [group, { key: 'l', label: 'launch' }], run: () => undefined },
        ],
      }),
      defineWebPlugin({
        id: 'goal',
        leaderBindings: [
          {
            id: 'g.toggle',
            path: [
              { key: 'g', label: 'goal' },
              { key: 'e', label: 'toggle' },
            ],
            command: 'mode goal',
          },
        ],
      }),
    ]);
    expect(pluginLeaderBindings().map((binding) => binding.id)).toEqual(['w.runs', 'w.launch', 'g.toggle']);
    expect(webPluginDiagnostics()).toEqual([]);

    resetWebPlugins();
    expect(() =>
      installWebPlugins([
        defineWebPlugin({ id: 'bad', leaderBindings: [{ id: 'x', path: [{ key: 'W', label: 'w' }], command: 'w' }] }),
      ]),
    ).toThrow(/key 'W' must be one lowercase letter or digit/);
    resetWebPlugins();
    expect(() =>
      installWebPlugins([defineWebPlugin({ id: 'bad', leaderBindings: [{ id: 'x', path: [], command: 'w' }] })]),
    ).toThrow(/needs 1 to 4 path segments/);
    resetWebPlugins();
    expect(() =>
      installWebPlugins([
        defineWebPlugin({ id: 'bad', leaderBindings: [{ id: 'x', path: [{ key: 'a', label: ' ' }], command: 'w' }] }),
      ]),
    ).toThrow(/unlabeled segment/);
  });

  it('lets a later plugin take over a leader leaf and keeps the first group label, recording both', () => {
    installWebPlugins([
      defineWebPlugin({
        id: 'first',
        leaderBindings: [
          {
            id: 'first.enter',
            path: [
              { key: 'g', label: 'goal' },
              { key: 'e', label: 'enter' },
            ],
            command: 'one',
          },
        ],
      }),
      defineWebPlugin({
        id: 'second',
        leaderBindings: [
          {
            id: 'second.toggle',
            path: [
              { key: 'g', label: 'goals' },
              { key: 'e', label: 'toggle' },
            ],
            command: 'two',
          },
        ],
      }),
    ]);
    // The tree the palette builds honors the same rule the TUI documents.
    const menu = leaderGroup(pluginLeaderBindings(), ['g']);
    expect(menu?.label).toBe('goal');
    expect(menu?.options[0]?.binding?.id).toBe('second.toggle');
    // Reported in the order the tree walk meets them: the group segment before its leaf.
    expect(kinds()).toEqual([
      ['second', 'leader-group-label'],
      ['first', 'leader-leaf-override'],
    ]);
  });

  it('throws when one plugin declares the same tab or tool twice', () => {
    expect(() =>
      installWebPlugins([
        defineWebPlugin({
          id: 'twice',
          tabs: [
            { id: 't', label: 'one', panel: Panel },
            { id: 't', label: 'two', panel: Other },
          ],
        }),
      ]),
    ).toThrow(/'twice' declares tab 't' twice/);
    resetWebPlugins();
    expect(() =>
      installWebPlugins([
        defineWebPlugin({ id: 'twice', toolRenderers: [{ tools: ['bash', 'bash'], message: Panel }] }),
      ]),
    ).toThrow(/'twice' declares tool 'bash' twice/);
  });

  it('throws when one plugin binds the same leader leaf twice', () => {
    expect(() =>
      installWebPlugins([
        defineWebPlugin({
          id: 'twice',
          leaderBindings: [
            { id: 'a', path: [{ key: 'g', label: 'goal' }], command: 'one' },
            { id: 'b', path: [{ key: 'g', label: 'goal' }], command: 'two' },
          ],
        }),
      ]),
    ).toThrow(/'twice' binds Leader Space 'g' twice/);
  });

  it('keeps the first of duplicate plugin, tab, and channel ids and records the rest', () => {
    const log: string[] = [];
    installWebPlugins([
      defineWebPlugin({ id: 'a', tabs: [{ id: 't', label: 'first', panel: Panel }], channels: [itemsChannel(log)] }),
      defineWebPlugin({
        id: 'b',
        tabs: [{ id: 't', label: 'second', panel: Panel }],
        channels: [itemsChannel(log, 'demo_items', 'b')],
      }),
      defineWebPlugin({ id: 'a', tabs: [{ id: 'u', label: 'ghost', panel: Panel }] }),
    ]);
    expect(webTabs().map((tab) => [tab.id, tab.label])).toEqual([['t', 'first']]);
    expect(dispatchChannelFrame({ type: 'demo_items', sessionId: 's1', payload: { items: ['x'] } })).toBe(true);
    expect(log).toEqual(['apply:demo_items:s1:x']);
    expect(kinds()).toEqual([
      ['b', 'duplicate-tab'],
      ['b', 'duplicate-channel'],
      ['a', 'duplicate-plugin'],
    ]);
  });

  it('keeps the first of duplicate group, mode, axis, and palette command names and records the rest', () => {
    installWebPlugins([
      defineWebPlugin({
        id: 'a',
        activityGroups: [{ name: 'agents', keys: 'a r', statusKey: 'x', order: 10 }],
        modes: [{ name: 'plan', keys: 'p e', order: 10 }],
        selectionAxes: [{ name: 'profile', command: 'profile', statusKey: 'p', emptyLabel: 'none', order: 10 }],
        paletteCommands: [{ id: 'go', title: 'go', run: () => undefined }],
      }),
      defineWebPlugin({
        id: 'b',
        activityGroups: [{ name: 'agents', keys: 'b b', statusKey: 'y', order: 1 }],
        modes: [{ name: 'plan', keys: 'q q', order: 1 }],
        selectionAxes: [{ name: 'profile', command: 'other', statusKey: 'q', emptyLabel: 'zero', order: 1 }],
        paletteCommands: [{ id: 'go', title: 'other go', run: () => undefined }],
      }),
    ]);
    expect(pluginActivityGroups().map((group) => group.keys)).toEqual(['a r']);
    expect(pluginModes().map((mode) => mode.keys)).toEqual(['p e']);
    expect(pluginSelectionAxes().map((axis) => axis.command)).toEqual(['profile']);
    expect(paletteCommands().map((command) => command.title)).toEqual(['go']);
    expect(kinds()).toEqual([
      ['b', 'duplicate-palette-command'],
      ['b', 'duplicate-selection-axis'],
      ['b', 'duplicate-mode'],
      ['b', 'duplicate-activity-group'],
    ]);
  });

  it('puts declared activity group orders first and sorts the undeclared rest by name', () => {
    installWebPlugins([
      defineWebPlugin({ id: 'z', activityGroups: [{ name: 'zeta', keys: '', statusKey: 'z' }] }),
      defineWebPlugin({ id: 't', activityGroups: [{ name: 'tasks', keys: '', statusKey: 't', order: 10 }] }),
      defineWebPlugin({ id: 'a', activityGroups: [{ name: 'alpha', keys: '', statusKey: 'a' }] }),
      defineWebPlugin({ id: 'p', activityGroups: [{ name: 'approval', keys: '', statusKey: 'p', order: 5 }] }),
    ]);
    expect(pluginActivityGroups().map((group) => group.name)).toEqual(['approval', 'tasks', 'alpha', 'zeta']);
  });
  it('places fills into a slot another plugin declared whichever installs first, ordered by order, pluginId, id', () => {
    const owner = defineWebPlugin({ id: 'owner', slots: [defineSlot({ slot: 'owner.items' })] });
    const filler = defineWebPlugin({
      id: 'filler',
      fills: [
        { slot: 'owner.items', id: 'late', order: 20, component: Panel },
        { slot: 'owner.items', id: 'early', order: 5, component: Panel },
      ],
    });
    const another = defineWebPlugin({
      id: 'another',
      fills: [{ slot: 'owner.items', id: 'zed', order: 20, component: Other }],
    });
    const expected = [
      ['filler', 'early', 5],
      ['another', 'zed', 20],
      ['filler', 'late', 20],
    ];

    installWebPlugins([filler, another, owner]);
    expect(slotFills('owner.items').map((fill) => [fill.pluginId, fill.id, fill.order])).toEqual(expected);
    expect(webPluginDiagnostics()).toEqual([]);

    resetWebPlugins();
    installWebPlugins([owner, another, filler]);
    expect(slotFills('owner.items').map((fill) => [fill.pluginId, fill.id, fill.order])).toEqual(expected);
    expect(webPluginDiagnostics()).toEqual([]);
  });

  it("gates data fills through the owner's parse and records a rejected fill", () => {
    const badges = defineSlot<{ label: string }>({
      slot: 'owner.badges',
      parse(input) {
        const label = (input as { label?: unknown } | null)?.label;
        return typeof label === 'string' ? { label: label.toUpperCase() } : null;
      },
    });
    installWebPlugins([
      defineWebPlugin({ id: 'owner', slots: [badges] }),
      defineWebPlugin({
        id: 'filler',
        fills: [
          { slot: 'owner.badges', id: 'ok', data: { label: 'hi' } },
          { slot: 'owner.badges', id: 'bad', data: { label: 3 } },
        ],
      }),
    ]);
    // The parsed value, not the raw one, is what the owner reads back.
    expect(slotFills('owner.badges').map((fill) => [fill.id, fill.data])).toEqual([['ok', { label: 'HI' }]]);
    expect(kinds()).toEqual([['filler', 'rejected-fill']]);
  });

  it('records a fill into a slot nobody declared as an orphan and places nothing', () => {
    installWebPlugins([
      defineWebPlugin({ id: 'filler', fills: [{ slot: 'absent.items', id: 'one', component: Panel }] }),
    ]);
    expect(slotFills('absent.items')).toEqual([]);
    expect(kinds()).toEqual([['filler', 'orphan-fill']]);
    expect(webPluginDiagnostics()[0]?.message).toContain("slot 'absent.items', which no installed plugin declares");
  });

  it('throws on a reserved plugin id, a slot outside the plugin namespace, and malformed fills', () => {
    expect(() => installWebPlugins([defineWebPlugin({ id: 'activity' })])).toThrow(/reserved for a host slot/);
    resetWebPlugins();
    expect(() =>
      installWebPlugins([defineWebPlugin({ id: 'owner', slots: [defineSlot({ slot: 'other.items' })] })]),
    ).toThrow(/must be named 'owner\.<name>'/);
    resetWebPlugins();
    expect(() =>
      installWebPlugins([defineWebPlugin({ id: 'owner', slots: [defineSlot({ slot: 'owner.' })] })]),
    ).toThrow(/must be named 'owner\.<name>'/);
    resetWebPlugins();
    expect(() =>
      installWebPlugins([
        defineWebPlugin({ id: 'owner', slots: [defineSlot({ slot: 'owner.a' }), defineSlot({ slot: 'owner.a' })] }),
      ]),
    ).toThrow(/declares slot 'owner\.a' twice/);
    resetWebPlugins();
    expect(() =>
      installWebPlugins([
        defineWebPlugin({
          id: 'filler',
          fills: [
            { slot: 'x.y', id: 'one', component: Panel },
            { slot: 'x.y', id: 'one', component: Other },
          ],
        }),
      ]),
    ).toThrow(/fills 'x\.y' with id 'one' twice/);
    resetWebPlugins();
    expect(() => installWebPlugins([defineWebPlugin({ id: 'filler', fills: [{ slot: 'x.y', id: 'one' }] })])).toThrow(
      /neither a component nor data/,
    );
    resetWebPlugins();
    expect(() =>
      installWebPlugins([defineWebPlugin({ id: 'filler', fills: [{ slot: 'x.y', id: '', component: Panel }] })]),
    ).toThrow(/empty id/);
    resetWebPlugins();
    expect(() =>
      installWebPlugins([
        defineWebPlugin({
          id: 'filler',
          contextActions: [
            { id: 'launch', label: 'Launch', kinds: ['work-item'], run: () => undefined },
            { id: 'launch', label: 'Again', kinds: ['work-item'], run: () => undefined },
          ],
        }),
      ]),
    ).toThrow(/context action 'launch' twice/);
    resetWebPlugins();
    expect(() =>
      installWebPlugins([
        defineWebPlugin({
          id: 'filler',
          contextActions: [{ id: 'launch', label: 'Launch', kinds: [], run: () => undefined }],
        }),
      ]),
    ).toThrow(/needs non-empty kinds/);
  });

  it("routes an activity section into its group's keyed slot, from any plugin, and the rest into the activity tail", () => {
    installWebPlugins([
      // The section installs before the plugin that declares its group.
      defineWebPlugin({
        id: 'runner',
        activitySections: [
          { id: 'agents', component: Other },
          { id: 'loose', component: Other },
        ],
      }),
      defineWebPlugin({
        id: 'team',
        activityGroups: [{ name: 'agents', keys: 'a r', statusKey: 'po-team-agents' }],
        activitySections: [{ id: 'agents', component: Panel }],
      }),
    ]);
    expect(slotFills(activityGroupSlot('agents')).map((fill) => [fill.pluginId, fill.component])).toEqual([
      ['runner', Other],
      ['team', Panel],
    ]);
    expect(slotFills(HOST_SLOTS.activity).map((fill) => [fill.pluginId, fill.id])).toEqual([['runner', 'loose']]);
    expect(webPluginDiagnostics()).toEqual([]);
  });

  it('routes frames through the owning channel and its parse gate', () => {
    const log: string[] = [];
    installWebPlugins([defineWebPlugin({ id: 'demo', channels: [itemsChannel(log)] })]);

    expect(dispatchChannelFrame({ type: 'demo_items', sessionId: 's1', payload: { items: ['a', 1, 'b'] } })).toBe(true);
    expect(log).toEqual(['apply:demo_items:s1:a,b']);

    // Malformed payloads are claimed by the channel but rejected by parse.
    expect(dispatchChannelFrame({ type: 'demo_items', sessionId: 's1', payload: 'junk' })).toBe(true);
    expect(log).toHaveLength(1);

    // Unknown channels and malformed envelopes stay unclaimed.
    expect(dispatchChannelFrame({ type: 'elsewhere', sessionId: 's1', payload: {} })).toBe(false);
    expect(dispatchChannelFrame({ type: 'demo_items', payload: {} })).toBe(false);
  });

  it('fans session teardown to every channel', () => {
    const log: string[] = [];
    installWebPlugins([
      defineWebPlugin({ id: 'a', channels: [itemsChannel(log, 'one')] }),
      defineWebPlugin({ id: 'b', channels: [itemsChannel(log, 'two')] }),
    ]);
    dropPluginSessionData('s9');
    expect(log).toEqual(['drop:one:s9', 'drop:two:s9']);
  });

  it('installs every same-id fill from a scoped session plugin', () => {
    installSessionWebPlugins('session-a', [
      defineWebPlugin({
        id: 'voice',
        session: {
          fills: [
            { slot: HOST_SLOTS.activity, id: 'voice', component: Panel },
            { slot: HOST_SLOTS.composerActions, id: 'voice', component: Other },
            { slot: HOST_SLOTS.overlay, id: 'voice', component: Panel },
          ],
        },
      }),
    ]);
    activateWebPluginSession('session-a');

    expect(slotFills(HOST_SLOTS.activity)).toEqual([
      expect.objectContaining({ pluginId: 'voice', id: 'voice', component: Panel }),
    ]);
    expect(slotFills(HOST_SLOTS.composerActions)).toEqual([
      expect.objectContaining({ pluginId: 'voice', id: 'voice', component: Other }),
    ]);
    expect(slotFills(HOST_SLOTS.overlay)).toEqual([
      expect.objectContaining({ pluginId: 'voice', id: 'voice', component: Panel }),
    ]);
  });

  it('replaces a parent fill only when its slot and id both match', () => {
    installHostWebPlugins([
      defineWebPlugin({
        id: 'voice',
        host: {
          fills: [
            { slot: HOST_SLOTS.activity, id: 'voice', component: Panel },
            { slot: HOST_SLOTS.composerActions, id: 'voice', component: Panel },
          ],
        },
      }),
    ]);
    installSessionWebPlugins('session-a', [
      defineWebPlugin({
        id: 'voice',
        session: {
          fills: [
            { slot: HOST_SLOTS.activity, id: 'voice', component: Other },
            { slot: HOST_SLOTS.overlay, id: 'voice', component: Other },
          ],
        },
      }),
    ]);
    activateWebPluginSession('session-a');

    expect(slotFills(HOST_SLOTS.activity)).toEqual([
      expect.objectContaining({ pluginId: 'voice', id: 'voice', component: Other }),
    ]);
    expect(slotFills(HOST_SLOTS.composerActions)).toEqual([
      expect.objectContaining({ pluginId: 'voice', id: 'voice', component: Panel }),
    ]);
    expect(slotFills(HOST_SLOTS.overlay)).toEqual([
      expect.objectContaining({ pluginId: 'voice', id: 'voice', component: Other }),
    ]);
  });

  it('isolates contributions and channels by session', () => {
    const log: string[] = [];
    installSessionWebPlugins('session-a', [
      defineWebPlugin({
        id: 'shared-id',
        tabs: [{ id: 'session-tab', label: 'A', panel: Panel }],
        channels: [itemsChannel(log, 'shared_channel', 'a')],
      }),
    ]);
    installSessionWebPlugins('session-b', [
      defineWebPlugin({
        id: 'shared-id',
        tabs: [{ id: 'session-tab', label: 'B', panel: Other }],
        channels: [itemsChannel(log, 'shared_channel', 'b')],
      }),
    ]);

    activateWebPluginSession('session-a');
    expect(webTabs().map((tab) => tab.label)).toEqual(['A']);
    activateWebPluginSession('session-b');
    expect(webTabs().map((tab) => tab.label)).toEqual(['B']);

    expect(dispatchChannelFrame({ type: 'shared_channel', sessionId: 'session-a', payload: { items: ['one'] } })).toBe(
      true,
    );
    expect(dispatchChannelFrame({ type: 'shared_channel', sessionId: 'session-b', payload: { items: ['two'] } })).toBe(
      true,
    );
    expect(log).toEqual(['apply:a:session-a:one', 'apply:b:session-b:two']);

    removeSessionWebPlugins('session-a');
    expect(log.at(-1)).toBe('drop:a:session-a');
    expect(dispatchChannelFrame({ type: 'shared_channel', sessionId: 'session-a', payload: { items: [] } })).toBe(
      false,
    );
    expect(dispatchChannelFrame({ type: 'shared_channel', sessionId: 'session-b', payload: { items: [] } })).toBe(true);
  });

  it('replaces an active session registry in one notification and drops its prior channels', () => {
    const log: string[] = [];
    installSessionWebPlugins('replace', [
      defineWebPlugin({
        id: 'before',
        tabs: [{ id: 'before-tab', label: 'Before', panel: Panel }],
        channels: [itemsChannel(log, 'before_items', 'before')],
      }),
    ]);
    activateWebPluginSession('replace');
    const observedTabs: string[][] = [];
    const unsubscribe = subscribeWebPluginRegistry(() => observedTabs.push(webTabs().map((tab) => tab.label)));

    installSessionWebPlugins('replace', [
      defineWebPlugin({ id: 'after', tabs: [{ id: 'after-tab', label: 'After', panel: Other }] }),
    ]);
    unsubscribe();

    expect(observedTabs).toEqual([['After']]);
    expect(log).toEqual(['drop:before:replace']);
  });

  it('discards pre-install ephemeral frames and drops removed keys', () => {
    const log: string[] = [];
    activateWebPluginSession('late');
    const frame = { type: 'pulse', sessionId: 'late', payload: { items: ['live'] } };
    dispatchChannelFrame(frame);
    installSessionWebPlugins('late', [
      defineWebPlugin({ id: 'late', channels: [{ ...itemsChannel(log, 'pulse'), ephemeral: true }] }),
    ]);
    expect(log).toEqual([]);
    dispatchChannelFrame(frame);
    dispatchChannelFrame({ ...frame, payload: undefined });
    expect(log).toEqual(['apply:pulse:late:live', 'drop:pulse:late']);
  });

  it('replays the latest channel snapshot after an asynchronous session registry install', () => {
    const log: string[] = [];
    activateWebPluginSession('late');
    expect(dispatchChannelFrame({ type: 'late_items', sessionId: 'late', payload: { items: ['first'] } })).toBe(false);
    expect(dispatchChannelFrame({ type: 'late_items', sessionId: 'late', payload: { items: ['latest'] } })).toBe(false);

    installSessionWebPlugins('late', [defineWebPlugin({ id: 'late', channels: [itemsChannel(log, 'late_items')] })]);

    expect(log).toEqual(['apply:late_items:late:latest']);
  });

  it('retains unclaimed snapshots through incomplete installs and replaces only the latest type', () => {
    const log: string[] = [];
    installSessionWebPlugins('late', []);
    for (const item of ['first', 'latest'])
      expect(dispatchChannelFrame({ type: 'one', sessionId: 'late', payload: { items: [item] } })).toBe(false);
    dispatchChannelFrame({ type: 'two', sessionId: 'late', payload: { items: ['two'] } });
    installSessionWebPlugins('late', []);
    const one = defineWebPlugin({ id: 'one', channels: [itemsChannel(log, 'one')] });
    installSessionWebPlugins('late', [one]);
    installSessionWebPlugins('late', [one, defineWebPlugin({ id: 'two', channels: [itemsChannel(log, 'two')] })]);
    expect(log).toEqual(['apply:one:late:latest', 'apply:two:late:two']);
  });

  it.each(['workspace', 'bind', 'host'])('replays pending snapshots on %s composition rebuilds', (scope) => {
    const log: string[] = [];
    installSessionWebPlugins('late', []);
    if (scope === 'workspace') bindSessionWebWorkspace('late', 'repo');
    dispatchChannelFrame({ type: 'late_items', sessionId: 'late', payload: { items: ['snapshot'] } });
    dispatchChannelFrame({ type: 'late_items', sessionId: 'other', payload: { items: ['other'] } });
    const channels = [itemsChannel(log, 'late_items')];
    if (scope === 'host') installHostWebPlugins([{ id: 'late', host: { channels } }]);
    else {
      installWorkspaceWebPlugins('repo', [{ id: 'late', workspace: { channels } }]);
      if (scope === 'bind') bindSessionWebWorkspace('late', 'repo');
    }
    expect(log).toEqual(['apply:late_items:late:snapshot']);
  });

  it('does not buffer protocol events or allow them to evict channel snapshots', () => {
    const log: string[] = [];
    installSessionWebPlugins('late', []);
    dispatchChannelFrame({ type: 'snapshot', sessionId: 'late', payload: { items: ['saved'] } });
    for (let i = 0; i < 100; i++) dispatchChannelFrame({ type: `event_${i}`, sessionId: 'late', items: ['event'] });
    const parse = (input: unknown) => {
      log.push(`parse:${String(input)}`);
      return null;
    };
    installSessionWebPlugins('late', [
      {
        id: 'late',
        channels: [
          itemsChannel(log, 'snapshot'),
          defineSessionChannel({ channel: 'event_99', parse, apply() {}, drop() {} }),
        ],
      },
    ]);
    expect(log).toEqual(['apply:snapshot:late:saved']);
  });

  it('caps pending channel types at 64 without evicting for latest replacement', () => {
    const log: string[] = [];
    installSessionWebPlugins('late', []);
    for (let i = 0; i < 64; i++)
      dispatchChannelFrame({ type: `channel_${i}`, sessionId: 'late', payload: { items: ['first'] } });
    dispatchChannelFrame({ type: 'channel_63', sessionId: 'late', payload: { items: ['latest'] } });
    dispatchChannelFrame({ type: 'channel_64', sessionId: 'late', payload: { items: ['new'] } });
    installSessionWebPlugins('late', [
      { id: 'late', channels: [0, 1, 63, 64].map((i) => itemsChannel(log, `channel_${i}`)) },
    ]);
    expect(log).toEqual(['apply:channel_1:late:first', 'apply:channel_63:late:latest', 'apply:channel_64:late:new']);
  });

  it.each(['drop', 'remove'])('clears pending snapshots on %s teardown', (action) => {
    const log: string[] = [];
    installSessionWebPlugins('late', []);
    dispatchChannelFrame({ type: 'late_items', sessionId: 'late', payload: { items: ['old'] } });
    if (action === 'drop') dropPluginSessionData('late');
    else removeSessionWebPlugins('late');
    installSessionWebPlugins('late', [{ id: 'late', channels: [itemsChannel(log, 'late_items')] }]);
    expect(log).toEqual([]);
  });

  it('drops stale channels before replaying newly claimed snapshots', () => {
    const log: string[] = [];
    installSessionWebPlugins('late', [{ id: 'old', channels: [itemsChannel(log, 'old')] }]);
    dispatchChannelFrame({ type: 'new', sessionId: 'late', payload: { items: ['saved'] } });
    installSessionWebPlugins('late', [{ id: 'new', channels: [itemsChannel(log, 'new')] }]);
    expect(log).toEqual(['drop:old:late', 'apply:new:late:saved']);
  });

  it('notifies readers of session installation, activation, replacement and removal', () => {
    const revisions: number[] = [];
    const unsubscribe = subscribeWebPluginRegistry(() => revisions.push(webPluginRegistryRevision()));
    installSessionWebPlugins('session-a', [defineWebPlugin({ id: 'a' })]);
    activateWebPluginSession('session-a');
    installSessionWebPlugins('session-a', [defineWebPlugin({ id: 'a-next' })]);
    removeSessionWebPlugins('session-a');
    unsubscribe();

    expect(revisions).toHaveLength(4);
    for (let index = 1; index < revisions.length; index += 1) {
      expect(revisions[index - 1]).toBeLessThan(revisions[index] ?? 0);
    }
  });

  it('starts runtimes in install order and disposes in reverse', () => {
    const log: string[] = [];
    installWebPlugins([
      defineWebPlugin({
        id: 'a',
        start: () => {
          log.push('start:a');
          return () => log.push('stop:a');
        },
      }),
      defineWebPlugin({
        id: 'b',
        start: () => {
          log.push('start:b');
          return () => log.push('stop:b');
        },
      }),
    ]);
    const stop = startWebPlugins({
      sendSessionFrame: () => undefined,
      sendHubFrame: () => undefined,
      invokeServerMethod: async () => undefined,
      onHubConnected: () => () => undefined,
    });
    stop();
    expect(log).toEqual(['start:a', 'start:b', 'stop:b', 'stop:a']);
  });

  it('reports and skips a plugin whose start throws, and still starts the rest', () => {
    const log: string[] = [];
    const failures: string[] = [];
    const plugins = ['a', 'broken', 'c'].map((id) =>
      defineWebPlugin({
        id,
        start: () => {
          if (id === 'broken') throw new Error('boom');
          log.push(`start:${id}`);
          return () => log.push(`stop:${id}`);
        },
      }),
    );
    const runtime = {
      sendSessionFrame: () => undefined,
      sendHubFrame: () => undefined,
      invokeServerMethod: async () => undefined,
      onHubConnected: () => () => undefined,
    };
    const stop = startPluginDefinitions(plugins, runtime, (pluginId, error) =>
      failures.push(`${pluginId}:${(error as Error).message}`),
    );
    stop();
    expect(failures).toEqual(['broken:boom']);
    expect(log).toEqual(['start:a', 'start:c', 'stop:c', 'stop:a']);
    // Without a failure callback the first throw still stops what started and propagates.
    log.length = 0;
    expect(() => startPluginDefinitions(plugins, runtime)).toThrow('boom');
    expect(log).toEqual(['start:a', 'stop:a']);
  });

  it('runs every disposer once in reverse even when one throws, and ignores a non-function return', () => {
    const log: string[] = [];
    const plugins = ['a', 'throws', 'odd', 'c'].map((id) =>
      defineWebPlugin({
        id,
        start: (() => {
          if (id === 'odd') return 'not a disposer';
          return () => {
            log.push(`stop:${id}`);
            if (id === 'throws') throw new Error('teardown broke');
          };
        }) as () => () => void,
      }),
    );
    const stop = startPluginDefinitions(plugins, {
      sendSessionFrame: () => undefined,
      sendHubFrame: () => undefined,
      invokeServerMethod: async () => undefined,
      onHubConnected: () => () => undefined,
    });
    expect(stop).toThrow(AggregateError);
    expect(log).toEqual(['stop:c', 'stop:throws', 'stop:a']);
    stop();
    expect(log).toHaveLength(3);
  });
});

describe('dashboard tiles', () => {
  afterEach(resetWebPlugins);

  it('validates presentation while preserving icon components', () => {
    const data = {
      version: 1,
      title: 'Calendar',
      icon: Panel,
      size: 'large',
      column: 'side',
      open: { kind: 'page', id: 'calendar' },
    };
    expect(parseDashboardTileData(data)).toBe(data);
    for (const invalid of [
      undefined,
      [],
      {},
      { ...data, version: 2 },
      { ...data, title: ' ' },
      { ...data, size: 'huge' },
      { ...data, surfaces: ['session'] },
      { ...data, column: 'sidebar' },
      { ...data, column: null },
      { ...data, open: { kind: 'page', id: '' } },
      { ...data, combinesComputers: 'yes' },
      { ...data, dataScope: 'account' },
    ]) {
      expect(parseDashboardTileData(invalid)).toBeNull();
    }
  });
  it('accepts a host or global data scope on a dashboard tile', () => {
    const data = { version: 1, title: 'Mail' } as const;
    for (const dataScope of ['host', 'global'] as const)
      expect(parseDashboardTileData({ ...data, dataScope })).toEqual({ ...data, dataScope });
  });

  it('isolates malformed tiles and hides legacy cards only for Home tile owners', () => {
    installHostWebPlugins([
      {
        id: 'dual',
        host: {
          fills: [
            { slot: HOST_SLOTS.dashboardTiles, id: 'tile', data: { version: 1, title: 'Dual' }, component: Panel },
            { slot: HOST_SLOTS.homeApps, id: 'old', data: { column: 'main' }, component: Other },
          ],
        },
      },
      {
        id: 'legacy',
        host: {
          fills: [
            { slot: HOST_SLOTS.dashboardTiles, id: 'bad', component: Panel },
            { slot: HOST_SLOTS.dashboardTiles, id: 'no-body', data: { version: 1, title: 'Body?' } },
            { slot: HOST_SLOTS.homeApps, id: 'old', data: { column: 'side' }, component: Panel },
          ],
        },
      },
      {
        id: 'workspace-global',
        host: {
          fills: [
            {
              slot: HOST_SLOTS.dashboardTiles,
              id: 'tile',
              data: { version: 1, title: 'Workspace', surfaces: ['workspace'] },
              component: Panel,
            },
            { slot: HOST_SLOTS.homeApps, id: 'old', component: Panel },
          ],
        },
      },
    ]);
    expect(dashboardTileFills({ scope: 'host' }).map((fill) => fill.pluginId)).toEqual(['dual']);
    expect(legacyHomeAppFills().map((fill) => fill.pluginId)).toEqual(['legacy', 'workspace-global']);
    expect(webPluginDiagnostics().filter((item) => item.kind === 'rejected-fill')).toHaveLength(2);
  });

  it('merges explicit workspace tiles in order without focused scope leakage', () => {
    installHostWebPlugins([
      {
        id: 'calendar',
        host: {
          fills: [
            {
              slot: HOST_SLOTS.dashboardTiles,
              id: 'calendar',
              data: { version: 1, title: 'Global', surfaces: ['home', 'workspace'] },
              component: Panel,
            },
            { slot: HOST_SLOTS.dashboardTiles, id: 'home', data: { version: 1, title: 'Home' }, component: Panel },
          ],
        },
      },
    ]);
    installWorkspaceWebPlugins('one', [
      {
        id: 'calendar',
        workspace: {
          fills: [
            {
              slot: HOST_SLOTS.dashboardTiles,
              id: 'calendar',
              order: 1,
              data: { version: 1, title: 'Workspace' },
              component: Other,
            },
            {
              slot: HOST_SLOTS.dashboardTiles,
              id: 'workspace',
              order: 2,
              data: { version: 1, title: 'Own' },
              component: Panel,
            },
          ],
        },
      },
    ]);
    activateWebPluginWorkspace('other');
    expect(
      dashboardTileFills({ scope: 'workspace', workspaceId: 'one' }).map((fill) => [fill.id, fill.data.title]),
    ).toEqual([
      ['calendar', 'Workspace'],
      ['workspace', 'Own'],
    ]);
    expect(dashboardTileFills({ scope: 'workspace', workspaceId: 'other' }).map((fill) => fill.data.title)).toEqual([
      'Global',
    ]);
    expect(dashboardTileFills({ scope: 'host' }).map((fill) => fill.data.title)).toEqual(['Global', 'Home']);
  });

  it('qualifies tile ownership using only its supplying host', () => {
    const host = createWebPluginRegistry('11111111-1111-4111-8111-111111111111');
    host.installHostWebPlugins([
      {
        id: 'calendar',
        host: {
          fills: [
            {
              slot: HOST_SLOTS.dashboardTiles,
              id: 'calendar',
              data: { version: 1, title: 'Calendar' },
              component: Panel,
            },
          ],
        },
      },
    ]);
    expect(host.dashboardTileFills({ scope: 'host' })[0]?.pluginId).toBe(
      '11111111-1111-4111-8111-111111111111/calendar',
    );
  });
});

describe('host Home slot', () => {
  afterEach(resetWebPlugins);

  it('reads explicit mounts with owner identity, inherited dedupe and no focus leakage', () => {
    const channel = itemsChannel([], 'task_graph');
    const data = { version: 1, label: 'Tasks', source: 'task_graph' };
    const plugin = defineWebPlugin({
      id: 'tasks',
      host: { fills: [{ slot: HOST_SLOTS.home, id: 'tasks', data }] },
      workspace: { fills: [{ slot: HOST_SLOTS.home, id: 'inherited', data }] },
      session: { channels: [channel] },
    });
    installHostWebPlugins([plugin]);
    installWorkspaceWebPlugins('one', [plugin]);
    installWorkspaceWebPlugins('two', [
      defineWebPlugin({
        id: 'other',
        workspace: { channels: [channel], fills: [{ slot: HOST_SLOTS.home, id: 'other', data }] },
      }),
    ]);
    activateWebPluginWorkspace('two');
    installSessionWebPlugins('focused', [
      defineWebPlugin({
        id: 'session-only',
        channels: [channel],
        fills: [{ slot: HOST_SLOTS.home, id: 'session', data }],
      }),
    ]);
    activateWebPluginSession('focused');
    expect(pluginHomeContributions({ scope: 'workspace', workspaceId: 'one' })).toEqual([
      { pluginId: 'tasks', id: 'tasks', order: 1000, data, mount: { scope: 'host' } },
    ]);
    expect(pluginHomeContributions({ scope: 'workspace', workspaceId: 'two' }).map((fill) => fill.pluginId)).toEqual([
      'other',
      'tasks',
    ]);
    removeWorkspaceWebPlugins('two');
    expect(pluginHomeContributions({ scope: 'workspace', workspaceId: 'two' })).toHaveLength(1);
    installHostWebPlugins([]);
    expect(pluginHomeContributions({ scope: 'host' })).toEqual([]);
  });

  it('rejects malformed, component-only and foreign-source descriptors', () => {
    installHostWebPlugins([
      defineWebPlugin({
        id: 'bad',
        host: {
          fills: [
            { slot: HOST_SLOTS.home, id: 'shape', data: { version: 2, label: 'Bad', source: 'task_graph' } },
            { slot: HOST_SLOTS.home, id: 'component', component: Panel },
            { slot: HOST_SLOTS.home, id: 'foreign', data: { version: 1, label: 'Bad', source: 'task_graph' } },
          ],
        },
      }),
    ]);
    expect(pluginHomeContributions({ scope: 'host' })).toEqual([]);
    expect(webPluginDiagnostics().filter((item) => item.kind === 'rejected-fill')).toHaveLength(3);
  });
});

describe('host registry ownership', () => {
  it('inherits and refreshes global activity on a bound session without mounting its plugins', () => {
    const registry = createWebPluginRegistry();
    const panel = (id: string) =>
      defineWebPlugin({
        id,
        host: {
          activityGroups: [
            { name: id, keys: 'g a', activeSource: { subscribe: () => () => undefined, isActive: () => true } },
          ],
          fills: [{ slot: activityGroupSlot(id), id, component: Panel }],
        },
      });
    registry.installWorkspaceWebPlugins('workspace', []);
    registry.bindSessionWebWorkspace('stopped', 'workspace');
    registry.activateWebPluginWorkspace('workspace');
    registry.activateWebPluginSession('stopped');
    expect(registry.sessionWebPluginsInstalled('stopped')).toBe(false);
    registry.installHostWebPlugins([panel('approval')]);
    expect(registry.pluginActivityGroups().map(({ name }) => name)).toEqual(['approval']);
    expect(registry.slotFills(activityGroupSlot('approval'), 'stopped')).toHaveLength(1);
    registry.installHostWebPlugins([panel('replacement')]);
    expect(registry.pluginActivityGroups().map(({ name }) => name)).toEqual(['replacement']);
    registry.installWorkspaceWebPlugins('workspace', []);
    expect(registry.slotFills(activityGroupSlot('replacement'), 'stopped')).toHaveLength(1);
    registry.installSessionWebPlugins('stopped', []);
    expect(registry.sessionWebPluginsInstalled('stopped')).toBe(true);
  });
  it('keeps identical plugin, workspace and session IDs independent across hosts', () => {
    const first = createWebPluginRegistry();
    const second = createWebPluginRegistry();
    const firstLog: string[] = [];
    const secondLog: string[] = [];
    for (const [registry, log] of [
      [first, firstLog],
      [second, secondLog],
    ] as const) {
      registry.installHostWebPlugins([]);
      registry.installWorkspaceWebPlugins('workspace', []);
      registry.bindSessionWebWorkspace('session', 'workspace');
      registry.installSessionWebPlugins('session', [defineWebPlugin({ id: 'demo', channels: [itemsChannel(log)] })]);
      registry.activateWebPluginSession('session');
    }
    first.dispatchChannelFrame({ type: 'demo_items', sessionId: 'session', payload: { items: ['one'] } });
    expect(firstLog).toEqual(['apply:demo_items:session:one']);
    expect(secondLog).toEqual([]);
    first.resetWebPlugins();
    expect(second.sessionWebPluginsInstalled('session')).toBe(true);
    second.dispatchChannelFrame({ type: 'demo_items', sessionId: 'session', payload: { items: ['two'] } });
    expect(secondLog).toEqual(['apply:demo_items:session:two']);
  });
});

it('offers no hosts page: on the web one domain is one hub', () => {
  expect(settingsSection('hosts')).toBeUndefined();
  expect(settingsSections().some((section) => section.id === 'hosts')).toBe(false);
});

it('keeps only global providers across every host, independent of focused composition', () => {
  const provider = () => null;
  const other = () => null;
  const hostId = '11111111-1111-4111-8111-111111111111';
  installHostWebPlugins([{ id: 'shared', host: { provider } }]);
  const host = webPluginRegistryForHost(hostId);
  host.installHostWebPlugins([{ id: 'shared', host: { provider: other } }]);
  const expected = hostPluginProviders();
  expect(expected).toEqual([
    { pluginId: 'shared', provider },
    { pluginId: `${hostId}/shared`, provider: other },
  ]);
  // Malformed runtime input must not admit a narrower provider.
  const scoped = { id: 'scoped', workspace: { fills: [], provider: other }, session: { fills: [], provider: other } };
  installWorkspaceWebPlugins('workspace', [scoped]);
  installSessionWebPlugins('session', [scoped]);
  activateWebPluginWorkspace('workspace');
  activateWebPluginSession('session');
  activateWebPluginHost(hostId);
  expect(hostPluginProviders()).toEqual(expected);
  expect(hostPluginProviders()[0]?.provider).toBe(provider);
  host.installHostWebPlugins([]);
  expect(hostPluginProviders()).toEqual([expected[0]]);
});

it('reads a provider from a statically installed global declaration and clears it on reset', () => {
  const provider = () => null;
  installWebPlugins([{ id: 'static', host: { provider } }]);
  expect(hostPluginProviders()).toEqual([{ pluginId: 'static', provider }]);
  resetWebPlugins();
  expect(hostPluginProviders()).toEqual([]);
});

describe('plugin onboarding and ownership', () => {
  it('drops malformed onboarding without losing the plugin or its other contributions', () => {
    const registry = createWebPluginRegistry();
    registry.installHostWebPlugins([
      defineWebPlugin({ id: 'legacy', host: { tabs: [{ id: 'legacy-tab', label: 'Legacy', panel: () => null }] } }),
      defineWebPlugin({
        id: 'setup-owner',
        host: {
          onboarding: [
            { id: 'good', status: async () => ({ state: 'ready' }), component: () => null },
            { id: 'bad', status: 'not a function', component: () => null },
          ] as unknown as NonNullable<import('@agimon-ai/po-core/web').WebPluginContributions['onboarding']>,
          settingsSections: [{ id: 'owned-section', label: 'Owned', detail: '', fields: [] }],
        },
      }),
    ]);
    expect(registry.installedWebPlugins().map((plugin) => plugin.id)).toEqual(['legacy', 'setup-owner']);
    expect(registry.webTabs().map((tab) => tab.id)).toEqual(['legacy-tab']);
    expect(registry.pluginOnboarding()).toMatchObject([
      { id: 'good', pluginId: 'setup-owner', activation: 'before-setup' },
    ]);
    expect(registry.installedWebPlugins()[1]?.onboarding).toHaveLength(1);
    expect(registry.webPluginDiagnostics()).toContainEqual(expect.objectContaining({ kind: 'invalid-onboarding' }));
    expect(registry.pluginSettingsSections()).toMatchObject([{ id: 'owned-section', pluginId: 'setup-owner' }]);
  });

  it('keeps the host setup, with its package, when a workspace composition is the active one', () => {
    const registry = createWebPluginRegistry();
    registry.installHostWebPlugins([
      defineWebPlugin({
        id: 'maker',
        packageName: '@example/maker',
        host: {
          onboarding: [
            {
              id: 'setup',
              activation: 'before-setup',
              status: async () => ({ state: 'ready' }),
              component: () => null,
            },
          ],
        },
      }),
    ]);
    registry.installWorkspaceWebPlugins('workspace', []);
    registry.activateWebPluginWorkspace('workspace');
    expect(registry.pluginOnboarding()).toMatchObject([
      { id: 'setup', pluginId: 'maker', packageName: '@example/maker' },
    ]);
  });

  it('retains the package owner through host and workspace projection for every settings shape', () => {
    const registry = createWebPluginRegistry();
    const contributions = {
      settingsSections: [{ id: 'section', label: 'Section', detail: '', fields: [] }],
      settingsPanels: [{ id: 'panel', label: 'Panel', detail: '', component: () => null }],
      repositorySettingsPanel: { label: 'Repository', detail: '', component: () => null },
    };
    // A nested id is not allowed to replace the owning package's id at runtime either.
    const plugin = defineWebPlugin({
      id: 'owner',
      packageName: '@example/owner',
      host: { ...contributions, id: 'forged' } as typeof contributions,
      workspace: contributions,
    });
    registry.installHostWebPlugins([plugin]);
    registry.installWorkspaceWebPlugins('workspace', [plugin]);
    registry.activateWebPluginWorkspace('workspace');
    expect(registry.installedWebPlugins()[0]?.packageName).toBe('@example/owner');
    expect(registry.pluginSettingsSections('host')[0]?.pluginId).toBe('owner');
    expect(registry.pluginSettingsSections('workspace')[0]?.pluginId).toBe('owner');
    expect(registry.pluginSettingsPanels()[0]?.pluginId).toBe('owner');
    expect(registry.pluginRepositorySettingsPanels()[0]?.pluginId).toBe('owner');
  });
});

describe('replaceWebPluginSlot', () => {
  afterEach(() => resetWebPlugins());

  it('replaces one workspace plugin in place and keeps sibling definitions installed', () => {
    const Card = () => null;
    const Next = () => null;
    const sibling = {
      id: 'notes',
      workspace: { fills: [{ slot: HOST_SLOTS.newSession, id: 'notes', component: Card }] },
    };
    installWorkspaceWebPlugins('repo', [
      { id: 'git', workspace: { fills: [{ slot: HOST_SLOTS.newSession, id: 'git', component: Card }] } },
      sibling,
    ]);
    const plugins = replaceWebPluginSlot({ scope: 'workspace', workspaceId: 'repo' }, 'git', {
      id: 'git',
      workspace: { fills: [{ slot: HOST_SLOTS.newSession, id: 'git', component: Next }] },
    });
    expect(plugins.map((plugin) => plugin.id)).toEqual(['git', 'notes']);
    expect(plugins[1]).toBe(sibling);
    expect(workspaceSlotFills('repo', HOST_SLOTS.newSession).map((fill) => [fill.pluginId, fill.component])).toEqual([
      ['git', Next],
      ['notes', Card],
    ]);
  });

  it('appends an added plugin and removes a dropped one, per mount', () => {
    installHostWebPlugins([{ id: 'calendar', host: {} }]);
    replaceWebPluginSlot({ scope: 'host' }, 'mail', { id: 'mail', host: {} });
    expect(installedWebPlugins('host').map((plugin) => plugin.id)).toEqual(['calendar', 'mail']);
    replaceWebPluginSlot({ scope: 'host' }, 'calendar', undefined);
    expect(installedWebPlugins('host').map((plugin) => plugin.id)).toEqual(['mail']);
    installSessionWebPlugins('s', [{ id: 'a' }, { id: 'b' }]);
    expect(
      replaceWebPluginSlot({ scope: 'session', sessionId: 's', workspaceId: 'w' }, 'a', undefined).map(
        (plugin) => plugin.id,
      ),
    ).toEqual(['b']);
  });
});

describe('activity tab module replacement', () => {
  afterEach(resetTransientTabs);
  const tab = { id: 'tasks', label: 'Tasks', panel: () => null };
  const file = { ...tab, id: 'file' };
  const activity = (transientTab: () => TransientTab, restoreTransientTab?: (state: unknown) => TransientTab) => ({
    name: 'tasks',
    keys: 't',
    transientTab,
    restoreTransientTab,
  });
  it.each([true, false])('upgrades a return tab with its state (open: %s)', (open) => {
    const previous = vi.fn(() => tab);
    const onClose = vi.fn();
    const original = { ...tab, activityOwner: { name: 'tasks', factory: previous }, onClose, handoffState: () => [7] };
    const install = (group: ReturnType<typeof activity>) =>
      installSessionWebPlugins('s', [defineWebPlugin({ id: 'board', activityGroups: [group] })]);
    install(activity(previous));
    openTransientTab('s', original);
    if (!open) closeTransientTab('s', tab.id);
    const before = transientTabsStore.state;
    install(activity(previous));
    installSessionWebPlugins('other', []);
    expect(transientTabsStore.state).toBe(before);
    expect(previous).not.toHaveBeenCalled();
    const factory = vi.fn(() => tab);
    const replacement = { ...tab, activityOwner: { name: 'tasks', factory }, panel: () => null, onOpen: vi.fn() };
    const restore = vi.fn(() => replacement);
    install(activity(factory, restore));
    if (!open) {
      expect(restore).not.toHaveBeenCalled();
      openTransientTab('s', original);
    }
    install(activity(factory, restore));
    expect(transientTabsStore.state.s?.[0]).toBe(replacement);
    expect(factory).not.toHaveBeenCalled();
    expect(restore).toHaveBeenCalledExactlyOnceWith([7]);
    expect(onClose).toHaveBeenCalledExactlyOnceWith('s');
    expect(replacement.onOpen).toHaveBeenCalledExactlyOnceWith('s');
  });
  it('replaces a legacy tab in order on workspace rebind, without touching files', () => {
    const next = { ...tab, panel: () => null };
    const factory = vi.fn(() => next);
    for (const [id, make] of [
      ['a', () => tab],
      ['b', factory],
    ] as const) {
      installWorkspaceWebPlugins(id, [{ id: 'board', workspace: { activityGroups: [activity(make)] } }]);
    }
    bindSessionWebWorkspace('s', 'a');
    openTransientTab('s', file);
    openTransientTab('s', tab);
    bindSessionWebWorkspace('s', 'b');
    bindSessionWebWorkspace('s', 'b');
    expect(factory).toHaveBeenCalledOnce();
    expect(transientTabsStore.state.s?.[0]).toBe(file);
    expect(transientTabsStore.state.s?.[1]).toBe(next);
  });
});

it('binds a session to its workspace and installs its plugins in one published change', () => {
  const registry = createWebPluginRegistry();
  registry.installHostWebPlugins([defineWebPlugin({ id: 'host', host: {} })]);
  registry.installWorkspaceWebPlugins('w1', [defineWebPlugin({ id: 'one', workspace: {} })]);
  registry.installWorkspaceWebPlugins('w2', [defineWebPlugin({ id: 'two', workspace: {} })]);
  registry.activateWebPluginSession('s');
  const seen: string[][] = [];
  registry.subscribeWebPluginRegistry(() => seen.push(registry.installedWebPlugins().map(({ id }) => id)));

  registry.installSessionWebPlugins('s', [defineWebPlugin({ id: 'own', session: {} })], 'w1');
  registry.installSessionWebPlugins('s', [defineWebPlugin({ id: 'own', session: {} })], 'w2');
  // Without a workspace, the session keeps the one it has.
  registry.installSessionWebPlugins('s', []);
  expect(seen.map((ids) => ids.toSorted())).toEqual([
    ['host', 'one', 'own'],
    ['host', 'own', 'two'],
    ['host', 'two'],
  ]);
});

it('keeps the prior renderer and sockets isolated through a failed generation', () => {
  const registry = createWebPluginRegistry();
  const runtime = {
    mount: { scope: 'session' as const, sessionId: 's', workspaceId: 'w' },
    sendSessionFrame: () => undefined,
    sendHubFrame: () => undefined,
    invokeServerMethod: async () => undefined,
    onHubConnected: vi.fn(() => vi.fn()),
  };
  const original = () => null;
  const stop = registry.startPluginDefinitions(
    [defineWebPlugin({ id: 'old', start: (r) => r.registerMcpAppRenderer?.(original) })],
    runtime,
  );
  const log: string[] = [];
  const plugins = ['one', 'two', 'broken'].map((id) =>
    defineWebPlugin({
      id,
      start(r) {
        expect(registry.pluginMcpAppRenderer('s')).toBe(original);
        r.registerMcpAppRenderer?.(() => null);
        r.onHubConnected(() => undefined);
        if (id === 'broken') throw new Error('failed');
        return () => {
          log.push(id);
        };
      },
    }),
  );
  expect(() => registry.startPluginDefinitions(plugins, runtime)).toThrow('failed');
  expect(log).toEqual(['two', 'one']);
  expect(runtime.onHubConnected).not.toHaveBeenCalled();
  expect(registry.pluginMcpAppRenderer('s')).toBe(original);
  stop();
  expect(registry.pluginMcpAppRenderer('s')).toBeUndefined();
});

it.each([false, true])('isolates staging rollback from freeze and releases subscriptions (rollback=%s)', (rollback) => {
  vi.stubGlobal('__PO_DISABLE_STAGED_PLUGINS__', rollback);
  vi.stubGlobal('__PO_DISABLE_SURFACE_FREEZE__', !rollback);
  try {
    const registry = createWebPluginRegistry();
    const release = vi.fn();
    const subscribe = vi.fn(() => release);
    const generation: { subscribe: Array<() => void>; publish: Array<() => void> } = { subscribe: [], publish: [] };
    const renderer = () => null;
    const stop = registry.startPluginDefinitions(
      [
        defineWebPlugin({
          id: 'feature',
          start(r) {
            r.registerMcpAppRenderer?.(renderer);
            r.onHubConnected(() => undefined);
          },
        }),
      ],
      {
        mount: { scope: 'session', sessionId: 's', workspaceId: 'w' },
        sendSessionFrame: () => undefined,
        sendHubFrame: () => undefined,
        invokeServerMethod: async () => undefined,
        onHubConnected: subscribe,
      },
      undefined,
      generation,
    );
    expect(subscribe).toHaveBeenCalledTimes(rollback ? 1 : 0);
    expect(registry.pluginMcpAppRenderer('s')).toBe(rollback ? renderer : undefined);
    for (const commit of [...generation.subscribe, ...generation.publish]) commit();
    expect(subscribe).toHaveBeenCalledOnce();
    expect(registry.pluginMcpAppRenderer('s')).toBe(renderer);
    stop();
    stop();
    expect(release).toHaveBeenCalledOnce();
    expect(registry.pluginMcpAppRenderer('s')).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }
});
