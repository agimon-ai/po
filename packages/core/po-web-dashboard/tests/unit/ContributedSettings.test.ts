import {
  registerLocaleCatalog,
  resetLocaleForTests,
  setLocale,
  type SettingsPanelProps,
  type SettingsSectionContribution,
} from '@agimon-ai/po-core/web';
import { bindBrowserTransport } from '@agimon-ai/po-web-security/browser';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ProviderAuthSummary } from '../../src/types/auth';
import type { SettingsConfigView } from '../../src/types/settings';
import { ContributedSettings, hostOnlySettingsFields } from '../../src/web/components/ContributedSettings';
import { SettingsPanelHost } from '../../src/web/components/SettingsPanelHost';
import { NotificationSettings } from '../../src/web/features/settings/NotificationSettings';
import { workspaceUnsavedCount } from '../../src/web/features/settings/RepositoryWorkspace';
import { installHostWebPlugins, resetWebPlugins, webPluginRegistryForHost } from '../../src/web/lib/pluginRegistry';
import { settingsSection, settingsSectionGroups } from '../../src/web/lib/settingsSections';
import { dashboardStateFor, resetDashboardState } from '../../src/web/stores/dashboardStateStore';
import { settingsDraftKey, settingsDraftStore } from '../../src/web/stores/settingsDraftStore';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to: _to, params: _params, ...props }: { children: ReactNode; to: string; params: unknown }) =>
    createElement('a', props, children),
  useNavigate: () => vi.fn(),
  useSearch: () => undefined,
}));

const section: SettingsSectionContribution = {
  id: 'voice',
  label: 'Voice',
  detail: 'Talk with Po.',
  groups: [
    { id: 'start', label: 'New sessions start with' },
    { id: 'live', label: 'Live conversation', signInProvider: 'openai-codex' },
  ],
  fields: [
    {
      id: 'mode',
      label: 'New sessions start with',
      kind: 'select',
      keyPath: ['voice', 'mode'],
      group: 'start',
      presentation: 'cards',
      defaultValue: 'legacy',
      options: [
        { value: 'live', label: 'Live conversation', detail: 'Experimental. Talk back and forth.' },
        { value: 'legacy', label: 'Daily work', detail: 'Say a request.' },
      ],
    },
    { id: 'live-voice', label: 'Voice', kind: 'text', keyPath: ['voice', 'live', 'voice'], group: 'live' },
    { id: 'engine', label: 'Transcriber', kind: 'text', keyPath: ['voice', 'engine'] },
    { id: 'stray', label: 'Stray', kind: 'text', keyPath: ['voice', 'stray'], group: 'missing' },
  ],
};

const po: ProviderAuthSummary = { id: 'openai-codex', name: 'OpenAI Codex', methods: [] };

function render(
  values: SettingsConfigView['values'],
  providers: ProviderAuthSummary[] | null = null,
  page: SettingsSectionContribution = section,
  embedded = false,
): string {
  const key = settingsDraftKey({ section: page, scope: 'host', repoRoot: '', workspaceId: undefined });
  settingsDraftStore.setState(() => ({
    [key]: {
      config: { repoRoot: '', values, hashes: { host: 'h', repository: '' } },
      drafts: {},
      busy: false,
      error: '',
      note: '',
    },
  }));
  dashboardStateFor<ProviderAuthSummary[] | null>('providers/list', null).setState(() => providers);
  return renderToStaticMarkup(createElement(ContributedSettings, { section: page, scope: 'host', embedded }));
}

/** The markup from an element to the end of its section. */
function slice(markup: string, testId: string): string {
  const start = markup.indexOf(`data-testid="${testId}"`);
  return start < 0 ? '' : markup.slice(start, markup.indexOf('</section>', start));
}

/** The opening tag of the element carrying a testid. */
function tagOf(markup: string, testId: string): string {
  const at = markup.indexOf(`data-testid="${testId}"`);
  return at < 0 ? '' : markup.slice(markup.lastIndexOf('<', at), markup.indexOf('>', at));
}

afterEach(() => {
  resetDashboardState();
  settingsDraftStore.setState(() => ({}));
  resetWebPlugins();
  resetLocaleForTests();
});

it('translates installed settings metadata at render time without renaming routes or remote hosts', () => {
  const translateCopy: NonNullable<SettingsSectionContribution['translateCopy']> = (t) => ({
    label: t('fixture.settings.title', 'Voice'),
    detail: t('fixture.settings.detail', 'Talk with Po.'),
  });
  installHostWebPlugins([{ id: 'voice', host: { settingsSections: [{ ...section, translateCopy }] } }]);
  const installed = settingsSection('voice')!;
  expect(installed.label).toBe('Voice');
  registerLocaleCatalog('zh-CN', {
    'fixture.settings.title': '语音',
    'fixture.settings.detail': '和 Po 交谈。',
    'webDashboard.home.thisHost': '此主机',
  });
  setLocale('zh-CN');
  expect(settingsSection('voice')).toMatchObject({ id: 'voice', label: '语音', detail: '和 Po 交谈。' });
  expect(render({}, null, installed.contribution)).toContain('和 Po 交谈。');
  const groups = settingsSectionGroups(
    [
      { id: 'local', name: 'This host' },
      { id: 'other', name: 'Studio' },
    ],
    false,
  );
  expect(groups.find(({ id }) => id === 'host')?.hosts?.map(({ label }) => label)).toEqual(['此主机', 'Studio']);
});

it.each([false, true])('keeps one Notifications page title with Cloud=%s', (cloud) => {
  const notification = {
    id: 'notifications',
    label: 'notifications',
    detail: 'how Po tells you a session stopped',
    fields: [],
  };
  installHostWebPlugins([
    {
      id: 'notification',
      packageName: '@agimon-ai/po-notification',
      host: { settingsSections: [notification] },
    },
  ]);
  const page = settingsSection('notifications', cloud)!;
  const navigation = settingsSectionGroups([{ id: 'local', name: 'This host' }], cloud);
  expect(navigation.flatMap(({ sections }) => sections).filter(({ id }) => id === 'notifications')).toHaveLength(1);
  for (const [locale, title, alerts] of [
    ['en', 'Notifications', 'Session alerts'],
    ['vi', 'Thông báo', 'Cảnh báo phiên'],
    ['zh-CN', '通知', '会话提醒'],
  ]) {
    if (locale !== 'en')
      registerLocaleCatalog(locale, {
        'webDashboard.settings.notifications.title': title,
        'webDashboard.settings.notifications.sessionAlerts': alerts,
      });
    setLocale(locale);
    const markup =
      renderToStaticMarkup(createElement(NotificationSettings)) + render({}, null, page.contribution, true);
    expect(markup.match(/data-slot="settings-title"/gu)).toHaveLength(1);
    expect(markup).toContain(`>${title}</h2>`);
    expect(markup).toContain(`>${alerts}</h3>`);
    const labelledBy = tagOf(markup, 'settings-contributed-notifications').match(/aria-labelledby="([^"]+)"/u)?.[1];
    expect(labelledBy).toBeDefined();
    expect(markup).toContain(`id="${labelledBy}"`);
    expect(markup).toMatch(new RegExp(`<h3[^>]*id="${labelledBy}"[^>]*>${alerts}</h3>`, 'u'));
  }
});

it('keeps the page title on a paired host qualified notifications route', () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  webPluginRegistryForHost(hostId).installHostWebPlugins([
    {
      id: `${hostId}/notification`,
      packageName: '@agimon-ai/po-notification',
      host: { settingsSections: [{ id: 'notifications', label: 'Notifications', detail: '', fields: [] }] },
    },
  ]);
  const page = settingsSection(`${hostId}/notifications`)!;
  expect(page.id).toBe(`${hostId}/notifications`);
  expect(page.contribution).toBeDefined();
  const markup = render({}, null, page.contribution, page.id === 'notifications');
  expect(markup.match(/data-slot="settings-title"/gu)).toHaveLength(1);
  expect(markup).toContain('>Notifications</h2>');
  expect(markup).not.toContain('Session alerts');
});

it("offers only a paired computer's plugin pages and keeps its drafts and sign-in apart", () => {
  const hostId = '33333333-3333-4333-8333-333333333333';
  webPluginRegistryForHost(hostId).installHostWebPlugins([
    { id: `${hostId}/voice`, host: { settingsSections: [section] } },
  ]);
  // Providers has a direct-link refusal, not a built-in entry in the paired host menu.
  expect(settingsSection(`${hostId}/providers`)).toMatchObject({ id: `${hostId}/providers`, hostId });
  const groups = settingsSectionGroups([{ id: hostId, name: 'Paired computer' }], false);
  expect(groups.find((group) => group.id === 'host')?.sections.map(({ id }) => id)).toEqual([`${hostId}/voice`]);
  expect(settingsSection(`${hostId}/repositories`)).toBeUndefined();
  expect(settingsSection(`${hostId}/voice`)).toMatchObject({ hostId });

  const local = { section, scope: 'host' as const, repoRoot: '' };
  expect(settingsDraftKey({ ...local, hostId })).not.toBe(settingsDraftKey(local));

  const key = settingsDraftKey({ ...local, hostId });
  settingsDraftStore.setState(() => ({
    [key]: {
      config: { repoRoot: '', values: {}, hashes: { host: 'h', repository: '' } },
      drafts: {},
      busy: false,
      error: '',
      note: '',
    },
  }));
  dashboardStateFor<ProviderAuthSummary[] | null>('providers/list', null).setState(() => [po]);
  const markup = renderToStaticMarkup(createElement(ContributedSettings, { section, scope: 'host', hostId }));
  // This shell's sign-ins say nothing about the paired computer's.
  expect(slice(markup, 'settings-signin-openai-codex')).toContain('Sign in from its own Providers page.');
  expect(markup).not.toContain('settings-signed-in-openai-codex');
  expect(markup).not.toContain('settings-sign-in-openai-codex');
});

describe('contributed settings groups', () => {
  it('draws each group as a titled section and keeps ungrouped fields editable', () => {
    const markup = render({});
    expect(slice(markup, 'settings-group-start')).toContain('New sessions start with');
    expect(slice(markup, 'settings-group-live')).toContain('data-testid="settings-field-live-voice"');
    expect(slice(markup, 'settings-group-live')).not.toContain('settings-field-engine');
    expect(markup.indexOf('settings-group-start')).toBeLessThan(markup.indexOf('settings-group-live'));
    // Ungrouped and unknown-group fields trail every group, still editable.
    expect(markup.lastIndexOf('</section>')).toBeLessThan(markup.indexOf('data-testid="settings-field-engine"'));
    expect(markup.lastIndexOf('</section>')).toBeLessThan(markup.indexOf('data-testid="settings-field-stray"'));
  });

  it('draws a cards field as radio cards, checking the display default while unset', () => {
    const markup = render({});
    expect(markup).toContain('Experimental. Talk back and forth.');
    expect(tagOf(markup, 'settings-card-mode-legacy')).toContain('data-state="checked"');
    expect(tagOf(markup, 'settings-card-mode-live')).toContain('data-state="unchecked"');
    const set = render({ 'voice.mode': { value: 'live', origin: 'host', scope: 'host' } });
    expect(tagOf(set, 'settings-card-mode-live')).toContain('data-state="checked"');
  });

  it("leads a group with its provider's sign-in state", () => {
    const signedOut = slice(render({}, [po]), 'settings-group-live');
    expect(signedOut).toContain('OpenAI Codex');
    expect(signedOut).toContain('data-testid="settings-sign-in-openai-codex"');
    const signedIn = slice(
      render({}, [{ ...po, authenticated: { type: 'oauth', source: 'stored' } }]),
      'settings-group-live',
    );
    expect(signedIn).toContain('data-testid="settings-signed-in-openai-codex"');
    expect(signedIn).not.toContain('settings-sign-in-openai-codex');
  });

  it('keeps a section without groups as one flat card', () => {
    const flat = { ...section, groups: undefined, fields: section.fields.slice(1) };
    const markup = render({}, null, flat);
    expect(markup).not.toContain('settings-group-');
    expect(markup).not.toContain('settings-signin-');
    expect(markup).toContain('data-testid="settings-field-live-voice"');
  });

  it('offers the sign-in link when the provider list cannot be read', () => {
    expect(slice(render({}, null), 'settings-group-live')).toContain('data-testid="settings-sign-in-openai-codex"');
  });
});

it('gives plugin settings panels the active host transport for reads and protected writes', async () => {
  const fallback = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', fallback);
  const hostFetch = vi.fn().mockImplementation(async () => Response.json({ entries: [] }));
  const unbind = bindBrowserTransport({ fetch: hostFetch, active: () => false });
  const captured: { props?: SettingsPanelProps } = {};
  try {
    renderToStaticMarkup(
      createElement(SettingsPanelHost, {
        panel: {
          id: 'vault',
          pluginId: 'vault',
          label: 'Vault',
          detail: 'Manage saved secrets.',
          component: (props: SettingsPanelProps) => {
            captured.props = props;
            return null;
          },
        },
      }),
    );
    expect(captured.props).toBeDefined();
    const route = '/api/plugins/vault/entries';
    expect((await captured.props!.request(route)).status).toBe(200);
    expect((await captured.props!.requestWithStepUp(route, { method: 'PUT', body: '{}' })).status).toBe(200);
    expect(hostFetch).toHaveBeenNthCalledWith(1, route, undefined);
    expect(hostFetch).toHaveBeenNthCalledWith(2, route, { method: 'PUT', body: '{}' });
    expect(fallback).not.toHaveBeenCalled();
  } finally {
    unbind();
    vi.unstubAllGlobals();
  }
});

describe('workspace host-only fields', () => {
  const values: SettingsConfigView['values'] = {
    'voice.mode': { value: 'live', origin: 'host', scope: 'host' },
    'voice.live.voice': { value: 'alloy', origin: 'host', scope: 'host' },
    'voice.engine': { value: 'local', origin: 'default', scope: 'both' },
  };

  it('picks only host-scoped keys, and only on a workspace page', () => {
    expect(hostOnlySettingsFields(section.fields, values, 'repository').map((field) => field.id)).toEqual([
      'mode',
      'live-voice',
    ]);
    expect(hostOnlySettingsFields(section.fields, values, 'host')).toEqual([]);
    expect(hostOnlySettingsFields(section.fields, undefined, 'repository')).toEqual([]);
  });

  it('hides host-only fields behind one link to the computer page', () => {
    const target = { section, scope: 'repository' as const, repoRoot: '/repo', workspaceId: 'repo' };
    settingsDraftStore.setState(() => ({
      [settingsDraftKey(target)]: {
        config: { repoRoot: '/repo', values, hashes: { host: 'h', repository: 'r' } },
        drafts: {},
        busy: false,
        error: '',
        note: '',
      },
    }));
    const markup = renderToStaticMarkup(
      createElement(ContributedSettings, { section, scope: 'repository', repoRoot: '/repo', workspaceId: 'repo' }),
    );
    expect(markup).toContain('data-testid="settings-host-only-link"');
    expect(markup).toContain('Edit on this computer');
    expect(markup).not.toContain('data-testid="settings-group-start"');
    expect(markup).not.toContain('data-testid="settings-group-live"');
    expect(markup).toContain('Transcriber');
    expect(markup).not.toContain('host only');
  });
});

describe('workspace unsaved indicator', () => {
  it('counts drafts from both the contributed draft store and the dashboard state store', () => {
    const contributed = {
      [settingsDraftKey({ section, scope: 'repository', repoRoot: '/repo', workspaceId: 'repo' })]: {
        drafts: { 'voice.engine': 'cloud' },
        busy: false,
        error: '',
        note: '',
      },
      [settingsDraftKey({ section, scope: 'repository', repoRoot: '/other', workspaceId: 'other' })]: {
        drafts: { 'voice.engine': 'x' },
        busy: false,
        error: '',
        note: '',
      },
      [settingsDraftKey({ section, scope: 'host', repoRoot: '' })]: {
        drafts: { 'voice.engine': 'y' },
        busy: false,
        error: '',
        note: '',
      },
    };
    expect(
      workspaceUnsavedCount({
        repositoryId: 'repo',
        contributed,
        repositoryDrafts: { preset: 'minimal' },
        templateDraft: { target: 'workspace:repo', id: 'grid' },
      }),
    ).toBe(3);
    expect(
      workspaceUnsavedCount({ repositoryId: 'other', contributed, repositoryDrafts: {}, templateDraft: null }),
    ).toBe(1);
    expect(workspaceUnsavedCount({ repositoryId: '', contributed, repositoryDrafts: {}, templateDraft: null })).toBe(0);
  });
});

describe('model choice fields', () => {
  const page: SettingsSectionContribution = {
    id: 'autocompact',
    label: 'Autocompact',
    detail: 'Summaries.',
    fields: [
      {
        id: 'model',
        label: 'summarization model',
        kind: 'model',
        keyPath: ['modes', 'autocompact', 'model'],
        thinkingKeyPath: ['modes', 'autocompact', 'thinking'],
        defaultTier: 'fast',
      },
      {
        id: 'subagents',
        label: 'subagent model',
        kind: 'model',
        keyPath: ['modes', 'planning', 'subagents', 'model'],
        thinkingKeyPath: ['modes', 'planning', 'subagents', 'thinking'],
        inheritLabel: "Team's choice",
      },
    ],
  };

  it('draws the shared Model choice trigger instead of separate model and thinking selects', () => {
    const markup = render({}, null, page);
    expect(markup).toContain('data-testid="settings-field-model"');
    expect(markup).toContain('data-testid="settings-model-model"');
    expect(markup).not.toContain('settings-select-model');
    expect(slice(markup, 'settings-field-subagents')).toContain('Team&#x27;s choice');
  });

  it('reads a saved custom model and its thinking key into the trigger', () => {
    const markup = render(
      {
        'modes.autocompact.model': { value: 'anthropic/claude-sonnet-5', origin: 'host', scope: 'host' },
        'modes.autocompact.thinking': { value: 'low', origin: 'host', scope: 'host' },
      },
      null,
      page,
    );
    const field = markup.slice(markup.indexOf('data-testid="settings-field-model"'));
    expect(field).toContain('claude-sonnet-5');
    expect(field).toContain('low');
  });
});
