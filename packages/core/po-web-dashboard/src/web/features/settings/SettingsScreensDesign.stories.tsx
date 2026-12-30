import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { ArrowLeftIcon, Button, NavTab } from '@agimon-ai/po-web-components';
import type { CSSProperties, ReactNode } from 'react';

import { ContributedSettings } from '../../components/ContributedSettings.tsx';
import { StoryFrame } from '../../components/Story.fixture.tsx';
import { storyTemplate } from '../../components/Template.fixture.tsx';
import { installHostWebPlugins } from '../../lib/pluginRegistry.ts';
import { resetDashboardState } from '../../stores/dashboardStateStore.ts';
import { AppearanceSettings } from './AppearanceSettings.tsx';
import { ImageSettings } from './ImageSettings.tsx';
import { NotificationSettings } from './NotificationSettings.tsx';
import { PresetSettings } from './PresetSettings.tsx';
import { ProviderSettings } from './ProviderSettings.tsx';
import { RepositorySettings } from './RepositorySettings.tsx';
import { repository, section, seedSettingsStory } from './settings.fixture.ts';
import { SettingsMenu } from './SettingsMenu.tsx';

/**
 * The settings pages built from the shared Settings kit, each in the real menu
 * and a story copy of the template's top bar, so pages can be compared side by
 * side for one layout, one type scale, and one voice.
 */

type Scheme = 'light' | 'dark';

function themed(scheme: Scheme): CSSProperties {
  const theme = builtinTheme(`po-one-${scheme}`);
  return (theme ? { ...themeCssVariables(theme), colorScheme: scheme } : {}) as CSSProperties;
}

function seed(responses: Readonly<Record<string, unknown>> = {}): void {
  resetDashboardState();
  seedSettingsStory(responses);
  installHostWebPlugins([
    { id: storyTemplate.id, host: { templates: storyTemplate.templates } },
    {
      id: 'story-elegant',
      host: {
        templates: [
          {
            id: 'story-elegant',
            label: 'Elegant',
            description: 'A quiet single column with the session front and centre.',
            contractVersion: 3,
            app: () => null,
          },
        ],
      },
    },
    { id: 'story-settings', host: { settingsSections: [section] } },
    ...['planning', 'autocompact', 'voice', 'metrics'].map((id) => ({
      id,
      host: { settingsSections: [{ id, label: id, detail: '', fields: [] }] },
    })),
  ]);
}

function SettingsScreen({
  active,
  scheme = 'light',
  children,
}: {
  active: string;
  scheme?: Scheme;
  children: ReactNode;
}) {
  return (
    <StoryFrame path={`/settings/${active}`} className="h-screen w-screen min-w-0">
      <div
        style={themed(scheme)}
        className="flex h-full min-w-0 flex-col overflow-hidden bg-po-bg font-sans text-po-text"
      >
        <header className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-2 border-b border-po-border px-3 py-2 sm:h-14 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] sm:px-6 sm:py-0">
          <h1 className="order-1 min-w-0 truncate text-xl font-semibold text-po-hi sm:order-none">Settings</h1>
          <nav
            aria-label="settings workspace"
            className="order-3 col-span-2 flex w-full items-center gap-1 rounded-lg bg-po-panel p-1 sm:order-none sm:col-span-1 sm:w-auto"
          >
            <NavTab href="#" active className="min-h-8 flex-1 justify-center rounded-md px-4 sm:flex-none">
              General
            </NavTab>
            <NavTab href="#" className="min-h-8 flex-1 justify-center rounded-md px-4 sm:flex-none">
              Workspaces
            </NavTab>
          </nav>
          <Button variant="outline" size="sm" className="order-2 gap-1.5 sm:order-none sm:justify-self-end">
            <ArrowLeftIcon aria-hidden className="size-3.5" />
            <span className="sm:hidden">Back</span>
            <span className="hidden sm:inline">Back to session</span>
          </Button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          <SettingsMenu active={active} workspace="general" />
          <section className="min-w-0 flex-1 overflow-y-auto px-8 py-10">
            <div className="mx-auto flex w-full max-w-5xl flex-col gap-8">{children}</div>
          </section>
        </div>
      </div>
    </StoryFrame>
  );
}

const meta = { title: 'Web/Settings/Screens design', component: SettingsScreen, tags: ['style-system', 'mockup'] };
export default meta;

export const Appearance = {
  render: () => {
    seed();
    return (
      <SettingsScreen active="appearance">
        <AppearanceSettings />
      </SettingsScreen>
    );
  },
};
export const AppearanceDark = {
  render: () => {
    seed();
    return (
      <SettingsScreen active="appearance" scheme="dark">
        <AppearanceSettings />
      </SettingsScreen>
    );
  },
};
export const Images = {
  render: () => {
    seed();
    return (
      <SettingsScreen active="images">
        <ImageSettings />
      </SettingsScreen>
    );
  },
};
export const ImagesUnavailable = {
  render: () => {
    seed({
      'GET /api/settings/images': Response.json({ error: 'Image settings could not be read.' }, { status: 503 }),
    });
    return (
      <SettingsScreen active="images">
        <ImageSettings />
      </SettingsScreen>
    );
  },
};
export const Notifications = {
  render: () => {
    seed();
    return (
      <SettingsScreen active="notifications">
        <NotificationSettings />
      </SettingsScreen>
    );
  },
};
export const Providers = {
  render: () => {
    seed();
    return (
      <SettingsScreen active="providers">
        <ProviderSettings />
      </SettingsScreen>
    );
  },
};

export const Presets = {
  render: () => {
    seed();
    return (
      <SettingsScreen active="presets">
        <PresetSettings />
      </SettingsScreen>
    );
  },
};
export const PluginPage = {
  render: () => {
    seed();
    return (
      <SettingsScreen active="story-settings">
        <ContributedSettings section={section} scope="host" />
      </SettingsScreen>
    );
  },
};
export const RepositoryDefaults = {
  render: () => {
    seed();
    return (
      <SettingsScreen active="repositories">
        <RepositorySettings repository={repository} />
      </SettingsScreen>
    );
  },
};
