import { PO_REGIONS } from '@agimon-ai/po-core/web';
import {
  DEFAULT_REPOSITORY_SETTINGS_SECTION,
  installHostWebPlugins,
  settingsSection,
  useDashboardRoute,
} from '@agimon-ai/po-web-dashboard';
import {
  seedSettingsStory,
  StoryFrame,
  storyTheme,
  storyTemplate,
  STORY_WORKSPACE_ID,
} from '@agimon-ai/po-web-dashboard/testing';
import { RepositoryWorkspace, SettingsMenu, SettingsSectionBody } from '@agimon-ai/po-web-dashboard/views';
import { Link } from '@tanstack/react-router';

import { studioTemplate } from '../_lib/definition';
import { StudioLayoutPreview } from './StudioLayoutPreview.fixture';

export default { title: 'Studio/StudioSettings', component: StudioSettings, tags: ['style-system', 'mockup'] };
const hosts = [
  { id: 'local', name: 'Studio Mac' },
  { id: 'travel', name: 'Travel Mac' },
];
function StudioSettings({ dark }: { dark: boolean }) {
  const scheme = dark ? 'dark' : 'light';
  const { section, kind } = useDashboardRoute();
  const current = settingsSection(section, false, { canManageHosts: true });
  return (
    <main
      data-theme={scheme}
      style={storyTheme(scheme)}
      data-po-region={PO_REGIONS.settings}
      className="flex h-screen w-screen flex-col bg-po-bg text-base text-po-text pointer-coarse:[&_a]:min-h-11 pointer-coarse:[&_button]:min-h-11"
    >
      <header className="flex items-center gap-4 border-b border-po-border-soft bg-po-panel px-4 py-2">
        <div className="aspect-video h-11 overflow-hidden rounded">
          <StudioLayoutPreview />
        </div>
        <h1 className="font-semibold text-po-hi">3D Studio</h1>
        {kind === 'settings' ? (
          <Link className="ml-auto inline-flex min-h-11 items-center underline" to="/">
            Back to Studio
          </Link>
        ) : (
          <Link
            className="ml-auto inline-flex min-h-11 items-center underline"
            to="/settings/$section"
            params={{ section: 'appearance' }}
          >
            Settings
          </Link>
        )}
      </header>
      {kind === 'home' ? (
        <div className="min-h-0 flex-1">
          <StudioLayoutPreview />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col" data-po-region={PO_REGIONS.content}>
          {current?.workspace === 'repository' ? (
            <RepositoryWorkspace current={current} initialRepositoryId={STORY_WORKSPACE_ID} />
          ) : (
            <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
              <SettingsMenu active={section} hosts={hosts} workspace="general" canManageHosts />
              <div className="min-h-0 min-w-0 flex-1 overflow-auto">
                <div className="mx-auto grid max-w-3xl gap-4 p-5 [&_[data-state=checked]_.text-po-dim]:text-po-text">
                  <SettingsSectionBody current={current} accountSettled />
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </main>
  );
}
function settings(section: string, dark: boolean) {
  seedSettingsStory({
    [`GET /api/workspaces/${STORY_WORKSPACE_ID}`]: {
      workspace: {
        id: STORY_WORKSPACE_ID,
        root: '/workspace/po',
        available: true,
        instructions: 'Run the workspace tests before handing off.',
      },
    },
    'GET /api/plugins/po/models': {
      models: [
        { value: 'anthropic/claude-opus-5', label: 'Claude Opus 5', group: 'Anthropic' },
        { value: 'openai-codex/gpt-5.6-mini', label: 'GPT 5.6 Mini', group: 'OpenAI Codex' },
      ],
    },
    'GET /api/plugins/po/default-model': { model: 'anthropic/claude-opus-5' },
    'GET /api/plugins/po/default-thinking': { thinking: 'high' },
    'GET /api/plugins/po/pinned-models': { models: ['anthropic/claude-opus-5'] },
    'GET /api/hosts': {
      hosts: hosts.map(({ id, name }) => ({ hostKey: id, label: name, origin: 'https://' + id + '.example.com' })),
    },
  });
  installHostWebPlugins([
    { id: storyTemplate.id, host: { templates: storyTemplate.templates ?? [] } },
    {
      id: 'template-3d',
      host: {
        templates: [{ ...studioTemplate, id: 'po-template-3d', preview: () => <StudioLayoutPreview /> }],
      },
    },
  ]);
  return (
    <StoryFrame path={'/settings/' + section} className="h-screen w-screen">
      <StudioSettings dark={dark} />
    </StoryFrame>
  );
}
export const Playground = { render: () => settings('appearance', false) };
export const PlaygroundDark = { render: () => settings('appearance', true) };
export const Appearance = { render: () => settings('appearance', false) };
export const AppearanceDark = { render: () => settings('appearance', true) };
export const Providers = { render: () => settings('providers', false) };
export const ProvidersDark = { render: () => settings('providers', true) };
export const Repository = { render: () => settings(DEFAULT_REPOSITORY_SETTINGS_SECTION, false) };
export const RepositoryDark = { render: () => settings(DEFAULT_REPOSITORY_SETTINGS_SECTION, true) };
export const Hosts = { render: () => settings('hosts', false) };
export const HostsDark = { render: () => settings('hosts', true) };
