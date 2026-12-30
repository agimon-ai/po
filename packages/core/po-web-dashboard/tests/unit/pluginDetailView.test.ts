// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import type { PluginEntry, PluginScope } from '../../src/types/plugins';
import { ExternalPluginView, type ExternalPluginViewProps } from '../../src/web/features/plugins/ExternalPluginView';
import { PluginDetailView, type PluginDetailViewProps } from '../../src/web/features/plugins/PluginDetailView';
import { pluginShowcase } from '../../src/web/features/plugins/showcase';

const SCOPE: PluginScope = { kind: 'host', host: 'Studio Mac', label: 'Studio Mac' };

const BASE_PLUGIN: PluginEntry = {
  id: 'image-maker',
  name: 'Image maker',
  description: 'Create and edit images.',
  category: 'media',
  icon: 'puzzle',
  publisher: 'Po',
  source: 'po',
  install: 'installed',
  setup: 'needs-setup',
  inPresets: ['Everyday'],
  attention: 1,
};

function detail(overrides: Partial<PluginDetailViewProps>) {
  const noop = () => undefined;
  return createElement(PluginDetailView, {
    plugin: BASE_PLUGIN,
    scope: SCOPE,
    destination: 'Joins Everyday (host default)',
    presets: [{ name: 'Everyday', description: 'Default preset.', isDefault: true, pluginIds: ['image-maker'] }],
    version: '1.4.0',
    adds: ['Adds 1 tab', 'Adds 2 palette commands'],
    packages: ['@agimon-ai/po-image-gen'],
    setupNeed: 'ChatGPT sign-in',
    onBack: noop,
    onInstall: noop,
    onTurnOn: noop,
    onTurnOff: noop,
    onChangeDestination: noop,
    onSetUp: noop,
    onRetrySetup: noop,
    onTogglePreset: noop,
    onOpenPreset: noop,
    ...overrides,
  });
}
function renderDetail(overrides: Partial<PluginDetailViewProps> = {}) {
  return renderToStaticMarkup(detail(overrides));
}

function renderExternal(overrides: Partial<ExternalPluginViewProps> = {}) {
  const noop = () => undefined;
  return renderToStaticMarkup(
    createElement(ExternalPluginView, {
      plugin: {
        id: 'ext:linear-tools',
        name: 'linear-tools',
        description: 'Linear MCP tools.',
        category: 'Codex and Claude',
        icon: 'puzzle',
        publisher: 'Added by you',
        source: 'external',
        install: 'installed',
        setup: 'none',
        inPresets: [],
        domains: ['research'],
      },
      version: '0.3.0',
      uploaded: false,
      originSource: 'github.com/acme/linear-tools',
      skills: ['triage'],
      hooks: 1,
      domains: ['research', 'writing'],
      inDomains: ['research'],
      enabled: true,
      scopeNote: 'Editing Studio Mac.',
      servers: [],
      serversNote: 'No MCP servers.',
      canCheck: true,
      onBack: noop,
      onToggleDomain: noop,
      onEverywhere: noop,
      onTurnOff: noop,
      onCheckServers: noop,
      onSignIn: noop,
      onAddKey: noop,
      onSaveKeys: noop,
      onCloseKey: noop,
      ...overrides,
    }),
  );
}

describe('PluginDetailView', () => {
  it('keeps the same Settings draft through controlled Information and Technical navigation', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    const root = createRoot(host);
    const onTabChange = vi.fn();
    const renderTab = async (tab: NonNullable<PluginDetailViewProps['tab']>) => {
      await act(async () =>
        root.render(
          detail({
            tab,
            onTabChange,
            plugin: { ...BASE_PLUGIN, setup: 'ready', attention: 0 },
            settings: createElement('input', { name: 'draft' }),
          }),
        ),
      );
    };
    try {
      await renderTab('settings');
      const tabs = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
      expect(tabs.map((t) => t.textContent)).toEqual(['Information', 'Technical', 'Settings']);
      const draft = host.querySelector<HTMLInputElement>('input[name="draft"]')!;
      draft.value = 'unfinished';
      for (const [index, key] of [
        [0, 'information'],
        [1, 'technical'],
        [2, 'settings'],
      ] as const) {
        await act(async () => {
          tabs[index]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        });
        expect(onTabChange).toHaveBeenLastCalledWith(key);
        await renderTab(key);
        expect(host.querySelector('[role="tab"][aria-selected="true"]')).toBe(tabs[index]);
        expect(host.querySelector('input[name="draft"]')).toBe(draft);
        expect(draft.closest<HTMLElement>('[role="tabpanel"]')?.hidden).toBe(key !== 'settings');
      }
      expect(draft.value).toBe('unfinished');
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });
  it('keeps the activation target stable across tabs and uses named preset actions', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const onTogglePreset = vi.fn();
    const onChangeDestination = vi.fn();
    const onTurnOn = vi.fn();
    const props: Partial<PluginDetailViewProps> = {
      plugin: {
        ...BASE_PLUGIN,
        inPresets: [],
        attention: 0,
        offeredVersion: '2.0.0',
        developer: 'Studio',
        requirements: ['Sign in first.'],
        tools: [{ kind: 'namespace', name: 'imagegen', packageName: 'image' }],
        skills: [{ name: 'image-help', description: 'Make images', packageName: 'image' }],
      },
      scope: { kind: 'workspace', label: 'Demo', host: 'Studio Mac' },
      presets: [{ name: 'Everyday', description: '', isDefault: true, pluginIds: [], inherited: true }],
      onTogglePreset,
      onChangeDestination,
      onTurnOn,
    };
    const button = (label: string) => [...host.querySelectorAll('button')].find((item) => item.textContent === label)!;
    try {
      await act(async () => root.render(detail(props)));
      expect(host.textContent).toContain('Sign in first.');
      expect(host.textContent).toContain('Studio');
      expect(host.textContent).toContain('2.0.0');
      expect(host.textContent).not.toContain('1.4.0');
      const turnOn = button('Turn on');
      await act(async () => root.render(detail({ ...props, tab: 'technical', focusPresets: true })));
      expect(button('Turn on')).toBe(turnOn);
      expect(document.activeElement?.textContent).toBe('Presets');
      expect(host.textContent).toContain('imagegen');
      expect(host.textContent).toContain('image-help');
      expect(host.textContent).toContain('new sessions in Demo');
      expect(host.textContent).toContain('workspace copy');
      const toggle = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Everyday"]')!;
      await act(async () => {
        toggle.click();
        button('Change').click();
        turnOn.click();
      });
      expect(onTogglePreset).toHaveBeenCalledWith('Everyday', true);
      expect(onChangeDestination).toHaveBeenCalledOnce();
      expect(onTurnOn).toHaveBeenCalledOnce();
      await act(async () => root.render(detail({ ...props, tab: 'technical', pending: true })));
      expect(toggle.disabled).toBe(true);
      expect(turnOn.disabled).toBe(true);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
  it('shows a cause-specific attention banner on Information and hides it on Settings', () => {
    const needsSetup = renderDetail({
      tab: 'information',
      setupDetail: 'Sign in with ChatGPT to generate images.',
    });
    expect(needsSetup).toContain('ChatGPT sign-in');
    expect(needsSetup).toContain('Sign in with ChatGPT to generate images.');
    expect(needsSetup).toContain('Set up</button>');
    expect(needsSetup).toContain('1 to check');

    const setupFailed = renderDetail({
      tab: 'information',
      plugin: { ...BASE_PLUGIN, setup: 'failed', attention: 1 },
      setupDetail: 'Timed out.',
    });
    expect(setupFailed).toContain('Check again</button>');
    expect(setupFailed).toContain('Timed out.');

    const signInAttention = renderDetail({
      tab: 'information',
      plugin: { ...BASE_PLUGIN, setup: 'ready', attention: 2 },
    });
    expect(signInAttention).toContain('2 items need attention');
    expect(signInAttention).toContain('Open settings</button>');

    const onSettings = renderDetail({ tab: 'settings' });
    expect(onSettings).not.toContain('Open settings</button>');
    expect(onSettings).not.toContain('bg-po-tint-yellow');
  });

  it('shows empty settings copy even when scopeSwitch is rendered and avoids repeating Setup title', () => {
    const emptySettings = renderDetail({
      tab: 'settings',
      scopeSwitch: createElement('div', null, 'scope-switch'),
      plugin: { ...BASE_PLUGIN, setup: 'none', attention: 0 },
      settings: undefined,
    });
    expect(emptySettings).toContain('This plugin has no settings here.');

    const noSetupNeed = renderDetail({
      tab: 'settings',
      setupNeed: undefined,
      setupDetail: 'Run auth flow.',
    });
    expect(noSetupNeed).toContain('Plugin setup');
    expect(noSetupNeed).toContain('Run auth flow.');
  });

  it('renders offline notice and disables retry and setup actions offline', () => {
    const markup = renderDetail({
      tab: 'settings',
      offline: true,
      plugin: { ...BASE_PLUGIN, setup: 'failed', attention: 1 },
    });
    expect(markup).toContain('Studio Mac isn&#x27;t answering right now.');
    expect(markup).toMatch(/<button[^>]*disabled[^>]*>Check again<\/button>/);
  });

  it('pairs each contribution with its description and distinguishes empty from missing metadata', () => {
    const packageName = '@agimon-ai/po-spreadsheet';
    const html = renderDetail({
      tab: 'technical',
      plugin: {
        ...BASE_PLUGIN,
        tools: [
          {
            packageName,
            kind: 'namespace',
            name: 'spreadsheet',
            description: 'Edit workbooks.',
            operations: [{ name: 'read', description: 'Read cells.' }],
          },
        ],
        skills: [
          { packageName, name: 'how-to-edit', description: 'Edit safely.' },
          { packageName, name: 'how-to-help', description: 'Fix a conflict.' },
        ],
      },
    });
    for (const label of [
      'Edit workbooks.',
      'spreadsheet.read',
      'Read cells.',
      'how-to-edit',
      'Edit safely.',
      'how-to-help',
      'Fix a conflict.',
    ])
      expect(html).toContain(label);
    const empty = renderDetail({ tab: 'technical', plugin: { ...BASE_PLUGIN, tools: [] } });
    expect(empty).toContain('None declared');
    expect(empty).toContain('Not reported');
  });

  it('links to diagnostics from Information without inflating setup attention and discloses metadata last', () => {
    const props: Partial<PluginDetailViewProps> = {
      plugin: { ...BASE_PLUGIN, setup: 'ready', attention: 0 },
      diagnostics: [{ kind: 'conflict', pluginId: 'image-maker', message: 'Duplicate shortcut' }],
    };
    const home = renderDetail(props);
    expect(home).toContain('What it adds');
    expect(home).toContain('Adds 1 tab');
    expect(home).toContain('View diagnostics</button>');
    expect(home).not.toContain('1 to check');
    expect(home).not.toContain('Duplicate shortcut');
    expect(home).toContain('Offered version');
    expect(home).toContain('1.4.0');
    expect(home).not.toContain('@agimon-ai/po-image-gen');
    const technical = renderDetail({ ...props, tab: 'technical' });
    expect(technical).toContain('@agimon-ai/po-image-gen');
    expect(technical).toContain('Not reported');
    const settings = renderDetail({ ...props, tab: 'settings' });
    expect(settings).toContain('Diagnostics');
    expect(settings).toContain('Duplicate shortcut');
    expect(settings).not.toContain('View diagnostics</button>');
    const sparse = renderDetail({ adds: [], diagnostics: [] });
    expect(sparse).toContain('Technical</button>');
    expect(sparse).not.toContain('What it adds');
    expect(sparse).not.toContain('View diagnostics');
  });

  it.each(Object.values(pluginShowcase))(
    'renders only the selected $id example with its caption and accessible name',
    (sample) => {
      const plugin = { ...BASE_PLUGIN, id: sample.id, baseCatalogPackages: sample.packages };
      const host = document.createElement('div');
      host.innerHTML = renderDetail({ plugin });
      const images = host.querySelectorAll('figure img');
      // Templates show their other two layouts as well.
      expect(images).toHaveLength(sample.id === 'template' ? 3 : 1);
      expect(images[0]?.getAttribute('src')).toBe(sample.src);
      expect(images[0]?.getAttribute('alt')).toBe(sample.alt);
      expect(host.querySelector('figcaption')?.textContent).toContain(sample.caption);
      expect(host.textContent).toContain('What you can do');
      expect(renderDetail({ plugin, tab: 'settings' })).not.toContain('<figure');
    },
  );

  it('uses facts instead of broken media or unverified examples', async () => {
    const sample = pluginShowcase['image-gen'];
    const plugin = { ...BASE_PLUGIN, id: sample.id };
    expect(renderDetail({ plugin })).not.toContain('<figure');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      await act(async () => root.render(detail({ plugin: { ...plugin, baseCatalogPackages: sample.packages } })));
      await act(async () => {
        host.querySelector('figure img')!.dispatchEvent(new Event('error'));
      });
      expect(host.querySelector('figure')).toBeNull();
      expect(host.textContent).toContain('Adds 1 tab');
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('offers contributed Local settings without exposing presets or installation', () => {
    const local = renderDetail({
      plugin: { ...BASE_PLUGIN, localPluginId: 'acme', id: 'local:acme', setup: 'none', attention: 0 },
      tab: 'information',
      sectionCount: 2,
      settings: createElement('div', null, 'Reader connection'),
    });
    expect(local).toContain('Settings sections: 2');
    expect(local).toContain('Open settings</button>');
    expect(local).not.toContain('Install</button>');
    expect(local).not.toContain('Turn off</button>');
  });

  it('renders a non-blank fallback for a local plugin with no settings', () => {
    const local = renderDetail({
      plugin: {
        ...BASE_PLUGIN,
        id: 'local:acme',
        localPluginId: 'acme',
        name: 'Acme',
        setup: 'none',
        attention: 0,
      },
      adds: [],
      settings: undefined,
    });
    expect(local).toContain('Information</button>');
    expect(local).toContain('Settings</button>');
    expect(local).not.toContain('Presets</button>');
    expect(local).toContain('Technical</button>');
    expect(local).toContain('This plugin has no settings here.');
    expect(local).not.toContain('Open settings</button>');
  });
});

describe('ExternalPluginView', () => {
  it('opens Information without mounting management actions', () => {
    const html = renderExternal({ canDelete: true, onDelete: () => undefined });
    expect(html).toContain('Information</button>');
    expect(html).toContain('Technical</button>');
    expect(html).toContain('Declared servers');
    expect(html).not.toContain('Delete plugin</button>');
    expect(renderExternal({ tab: 'technical' })).toContain('Domains');
  });
  it('shows originSource, missing-files warning, offline notice, and host-gated delete trigger', () => {
    const markup = renderExternal({
      tab: 'settings',
      missing: true,
      offline: true,
      canDelete: true,
      onDelete: () => undefined,
    });
    expect(markup).toContain('github.com/acme/linear-tools');
    expect(markup).toContain('po sync');
    expect(markup).toContain('This computer isn&#x27;t answering right now.');
    expect(markup).toContain('Delete plugin</button>');

    const workspaceScope = renderExternal({ tab: 'settings', canDelete: false });
    expect(workspaceScope).not.toContain('Delete plugin</button>');
  });
});
