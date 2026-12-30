import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ProviderAuthSummary } from '../../src/types/auth';
import type { SettingsPresetsView } from '../../src/types/settings';
import { AppearanceSettings } from '../../src/web/features/settings/AppearanceSettings';
import { ClientDevicesView, type ClientDevicesViewProps } from '../../src/web/features/settings/ClientDevicesView';
import { ImageSettings } from '../../src/web/features/settings/ImageSettings';
import { PresetSettings } from '../../src/web/features/settings/PresetSettings';
import {
  DefaultThinkingSection,
  PinnedModelsSection,
  ProviderSettings,
  type ProviderSettingsProps,
} from '../../src/web/features/settings/ProviderSettings';
import { RemoteProvidersHandoff } from '../../src/web/features/settings/RemoteProvidersHandoff';
import { RepositorySettings } from '../../src/web/features/settings/RepositorySettings';
import type { GatewaySettings } from '../../src/web/lib/authApi';
import { dashboardStateFor, resetDashboardState } from '../../src/web/stores/dashboardStateStore';

vi.mock('@agimon-ai/po-core/web', async () => ({
  ...(await vi.importActual<object>('@agimon-ai/po-core/web')),
  ...(await vi.importActual<object>('../../../po-core/src/web/services/i18n/index.ts')),
  bindSessionApiWorkspace: () => undefined,
  hostRevisionTopic: (name: string) => `host:${name}`,
  hubRevision: () => 0,
  subscribeHubRevision: () => () => undefined,
}));
// Static markup has no server snapshot; the revision is client-only state.
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));

const oauth = { type: 'oauth', label: 'Browser sign-in' } as const;
const codex: ProviderAuthSummary = {
  id: 'openai-codex',
  name: 'OpenAI Codex',
  methods: [oauth],
  authenticated: { type: 'oauth', source: 'stored' },
};
const bedrock: ProviderAuthSummary = { id: 'amazon-bedrock', name: 'Amazon Bedrock', methods: [] };

function render(
  list: ProviderAuthSummary[],
  isSignedInWorkerOrigin = false,
  tab: 'models' | 'connections' = 'connections',
): string {
  dashboardStateFor<ProviderAuthSummary[] | null>('providers/list', null).setState(() => list);
  dashboardStateFor<'models' | 'connections'>('providers/tab', 'models').setState(() => tab);
  return renderToStaticMarkup(
    createElement<{ isSignedInWorkerOrigin?: boolean }>(ProviderSettings, { isSignedInWorkerOrigin }),
  );
}

const requests = [
  {
    capability: 'connectors',
    scopes: ['api.connectors.read', 'api.connectors.invoke'],
    pluginIds: ['@agimon-ai/po-voice'],
  },
];
const sentence = 'Voice requests connector read and invoke access.';

afterEach(() => resetDashboardState());

describe('provider settings', () => {
  it('opens on Models and asks to connect a provider when no model is available', () => {
    const markup = render([bedrock], false, 'models');
    expect(markup.indexOf('data-testid="provider-tab-models"')).toBeLessThan(
      markup.indexOf('data-testid="provider-tab-connections"'),
    );
    expect(markup).toContain('data-testid="provider-models-empty"');
    expect(markup).toContain('Connect a provider');
    expect(markup).toContain('data-testid="provider-tab-attention"');
    expect(markup).not.toContain('data-testid="provider-default-model"');
  });

  it('shows model settings without an alert once a provider is connected', () => {
    const markup = render([codex, bedrock], false, 'models');
    expect(markup).not.toContain('data-testid="provider-models-empty"');
    expect(markup).not.toContain('data-testid="provider-tab-attention"');
  });

  it('names the page AI and the sign-in tab Providers', () => {
    const markup = render([codex, bedrock], false, 'models');
    expect(markup).toContain('>AI<');
    expect(markup).toMatch(/data-testid="provider-tab-connections"[^>]*>Providers/);
    expect(markup).not.toContain('Connections');
  });

  it('shows only the Models tab on the workspace AI page', () => {
    dashboardStateFor<ProviderAuthSummary[] | null>('providers/list', null).setState(() => [codex, bedrock]);
    const markup = renderToStaticMarkup(
      createElement<ProviderSettingsProps>(ProviderSettings, {
        modelsOnly: true,
        workspaceName: 'po-example',
        hostLabel: 'Mac',
      }),
    );
    expect(markup).toContain('data-testid="provider-models-tab"');
    expect(markup).not.toContain('data-testid="provider-tabs"');
    expect(markup).not.toContain('data-testid="provider-connections-tab"');
    expect(markup).toContain('These model settings apply to every workspace on Mac, not only po-example.');
  });

  it('sends the workspace AI page to the host page when no model is available', () => {
    dashboardStateFor<ProviderAuthSummary[] | null>('providers/list', null).setState(() => [bedrock]);
    const withLink = renderToStaticMarkup(
      createElement<ProviderSettingsProps>(ProviderSettings, { modelsOnly: true, onOpenProviders: () => undefined }),
    );
    expect(withLink).toContain('data-testid="provider-models-empty"');
    expect(withLink).toContain('>Connect a provider<');
    expect(withLink).not.toContain('data-testid="provider-tab-attention"');
    const withoutLink = renderToStaticMarkup(
      createElement<ProviderSettingsProps>(ProviderSettings, { modelsOnly: true }),
    );
    expect(withoutLink).not.toContain('>Connect a provider<');
  });
  it('keeps one Codex row and excludes po-feature entries', () => {
    const feature: ProviderAuthSummary = {
      id: 'feature-only',
      name: 'Feature Only',
      methods: [oauth],
      kind: 'po-feature',
    };
    const markup = render([codex, feature, bedrock]);
    expect(markup).not.toContain('feature-only');
    expect(markup).not.toContain('po-features');
    expect(markup).toContain('1 of 2 connected');
    expect(markup).toContain('id="openai-codex"');
    expect(markup).not.toContain(sentence);
  });

  it('shows requests beside the existing login and connected controls', () => {
    const available = render([
      { id: codex.id, name: codex.name, methods: [oauth], poFeatures: { status: 'signed_out', requests } },
    ]);
    expect(available).toContain('provider-login-oauth-openai-codex');
    expect(available).toContain('id="openai-codex"');
    expect(available).toContain(sentence);
    expect(available).not.toContain('Sign in again');
    const connected = render([{ ...codex, poFeatures: { status: 'ready', requests } }]);
    expect(connected).toContain(sentence);
    expect(connected).toContain('Signed in with OAuth');
    expect(connected).not.toContain('Sign in again');
    expect(render([{ ...codex, poFeatures: { status: 'missing_scope', requests } }])).toContain(
      sentence + ' Choose “Sign in again”',
    );
    expect(render([{ ...codex, poFeatures: { status: 'missing_scope', requests: [] } }])).not.toContain(
      'Sign in again',
    );
  });

  it('directs remote sign-in to the credential owner', () => {
    const markup = renderToStaticMarkup(createElement(RemoteProvidersHandoff, { hostLabel: 'Studio' }));
    expect(markup).toContain('Open Po on Studio');
    expect(markup).toContain('OpenAI Codex');
    expect(markup).not.toContain('provider-login');
  });

  it('hides sharing when the optional gateway is absent', () => {
    expect(render([codex])).not.toContain('Share OpenAI Codex');
  });

  it('defaults sharing off and requires affirmative backend locality to edit', () => {
    dashboardStateFor<GatewaySettings | null>('providers/sharing', null).setState(() => ({ providers: [], peers: [] }));
    const markup = render([codex]);
    expect(markup).toContain('aria-label="Share OpenAI Codex"');
    expect(markup).toContain('aria-checked="false"');
    expect(markup).toContain('Change sharing on this computer');
    expect(markup).toContain('disabled');
  });

  it('shows shared state and peer status without adding remote connected providers', () => {
    dashboardStateFor<GatewaySettings | null>('providers/sharing', null).setState(() => ({
      editable: true,
      providers: [{ id: codex.id, shared: true }],
      peers: [
        { hostId: 'a', machineName: 'Studio', status: 'ok' },
        { hostId: 'b', status: 'unreachable' },
        { hostId: 'c', status: 'no-https' },
      ],
    }));
    const markup = render([codex]);
    expect(markup).toContain('aria-checked="true"');
    expect(markup).not.toContain('Change sharing on this computer');
    expect(markup).toContain('Studio');
    expect(markup).toContain('Unreachable');
    expect(markup).toContain('HTTPS required');
    expect(markup.match(/data-authenticated="true"/g)).toHaveLength(1);
  });
});

describe('pinned models', () => {
  const options = [
    { value: 'openai-codex/gpt-5.6', label: 'GPT-5.6', group: 'OpenAI Codex' },
    { value: 'anthropic/claude-x', label: 'Claude X', group: 'Anthropic' },
  ];
  const renderPins = (pinned: string[], filter = ''): string => {
    dashboardStateFor<typeof options>('providers/pinned-models/options', []).setState(() => options);
    dashboardStateFor<string[]>('providers/pinned-models', []).setState(() => pinned);
    dashboardStateFor('providers/pinned-models/filter', '').setState(() => filter);
    return renderToStaticMarkup(createElement(PinnedModelsSection, { revision: 0 }));
  };

  it('checks pinned rows and keeps a pin whose provider left as a removable Not connected row', () => {
    const markup = renderPins(['anthropic/claude-x', 'gone/old-model']);
    expect(markup).toContain('2 pinned');
    expect(markup.indexOf('Not connected')).toBeLessThan(markup.indexOf('OpenAI Codex'));
    expect(markup).toMatch(/data-testid="provider-pinned-gone\/old-model"[\s\S]*?aria-checked="true"/);
    expect(markup).toMatch(/data-testid="provider-pinned-openai-codex\/gpt-5.6"[\s\S]*?aria-checked="false"/);
  });

  it('filters by name, group or ref and says when nothing matches', () => {
    const markup = renderPins([], 'claude');
    expect(markup).toContain('provider-pinned-anthropic/claude-x');
    expect(markup).not.toContain('provider-pinned-openai-codex/gpt-5.6');
    expect(renderPins([], 'zzz')).toContain('No model matches');
  });

  it('hides the section when nothing is connected or pinned', () => {
    dashboardStateFor('providers/pinned-models/options', []).setState(() => []);
    expect(renderToStaticMarkup(createElement(PinnedModelsSection, { revision: 0 }))).toBe('');
  });
});

describe('default thinking', () => {
  const renderThinking = (thinking: string | null | undefined): string => {
    dashboardStateFor<string | null | undefined>('providers/default-thinking', undefined).setState(() => thinking);
    return renderToStaticMarkup(createElement(DefaultThinkingSection, { revision: 0 }));
  };

  it('shows the picker for a saved level and for none set', () => {
    // Static markup cannot show a Radix Select's value, so only presence is checked here.
    expect(renderThinking('high')).toContain('data-testid="provider-default-thinking-select"');
    expect(renderThinking(null)).toContain('data-testid="provider-default-thinking-select"');
  });

  it('hides on a host without the route', () => {
    expect(renderThinking(undefined)).toBe('');
  });
});

it('selects Cloud provider copy without changing Desktop copy', () => {
  const cloud = render([codex], true);
  expect(cloud).toContain('Credentials are stored in Po Cloud for this organization.');
  expect(cloud).toContain('Signed in with OAuth, saved in Po Cloud');
  expect(cloud).not.toContain('auth.json');
  expect(render([], true)).toContain('No model providers are available for this org yet.');
  const desktop = render([codex]);
  expect(desktop).not.toContain('auth.json');
  expect(desktop).toContain('Credentials stay on this computer.');
  expect(desktop).toContain('saved on this machine');
  expect(render([])).toContain('offered any model providers on this machine yet.');
});

it.each([false, true])('selects settings copy by capability, Cloud: %s', (cloud) => {
  const props = { isSignedInWorkerOrigin: cloud };
  const images = renderToStaticMarkup(createElement<{ isSignedInWorkerOrigin?: boolean }>(ImageSettings, props));
  expect(images).toContain(cloud ? 'Choose the largest image size sent to a model.' : 'Pi&#x27;s own settings screen');
  dashboardStateFor<SettingsPresetsView | undefined>('presets/view', undefined).setState(() => ({
    presets: [],
    alwaysIncluded: [],
    hash: 'v1',
    defaultPreset: '',
  }));
  const presets = renderToStaticMarkup(createElement<{ isSignedInWorkerOrigin?: boolean }>(PresetSettings, props));
  expect(presets).toContain(cloud ? 'No presets are available yet.' : 'po init');
  expect(presets).not.toContain('~/.po/presets.yaml');
  expect(presets).toContain(cloud ? 'A workspace can choose its own.' : 'A workspace can pick its own.');
  const workspace = renderToStaticMarkup(createElement(RepositorySettings, { ...props, repository: null }));
  expect(workspace).toContain(cloud ? 'Create or open a workspace to set its defaults here.' : '.po');
});

it.each([false, true])('uses origin-appropriate Devices and Appearance copy (Cloud=%s)', (cloud) => {
  const noop = () => undefined;
  const props: ClientDevicesViewProps = {
    hostLabel: 'Po',
    defaultName: 'Browser',
    name: 'Browser',
    devices: [],
    status: 'ready',
    renameName: '',
    onNameChange: noop,
    onRenameNameChange: noop,
    onRename: noop,
    onCancel: noop,
    onSave: noop,
    onSaveRename: noop,
    isSignedInWorkerOrigin: cloud,
  };
  const devices = renderToStaticMarkup(createElement(ClientDevicesView, props));
  expect(devices).toContain(cloud ? 'permission to access your org.' : 'permission to access this computer.');
  expect(devices).toContain('Last seen does not confirm a live connection.');
  const appearance = renderToStaticMarkup(
    createElement(AppearanceSettings, {
      isSignedInWorkerOrigin: cloud,
    }),
  );
  expect(appearance).not.toContain('~/.po/config.yaml');
  expect(appearance).not.toContain('defineTheme');
  expect(appearance).toContain('· This browser');
  expect(appearance).toContain('Currently using');
});
