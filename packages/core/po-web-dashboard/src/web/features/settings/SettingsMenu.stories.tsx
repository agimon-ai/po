import { IdCardIcon } from '@agimon-ai/po-web-components';

import { StoryFrame, storyTheme } from '../../components/Story.fixture.tsx';
import { installHostWebPlugins } from '../../lib/pluginRegistry.ts';
import { HostsSettings } from './HostsSettings.tsx';
import { seedPairedScopeStory, seedSettingsStory } from './settings.fixture.ts';
import { SettingsMenu } from './SettingsMenu.tsx';

const meta = { title: 'Web/SettingsMenu', component: SettingsMenu, tags: ['style-system', 'mockup'] };
export default meta;

export const Playground = {
  render: () => {
    seedSettingsStory();
    return (
      <StoryFrame>
        <SettingsMenu active="appearance" workspace="general" />
      </StoryFrame>
    );
  },
};

export const Repository = {
  render: () => {
    seedSettingsStory();
    return (
      <StoryFrame>
        <SettingsMenu active="repositories" workspace="repository" repositoryId="story-workspace" />
      </StoryFrame>
    );
  },
};

/** A page offered in both scopes keeps one entry under Host, lit while its workspace copy is open. */
export const PairedScope = {
  tags: ['mockup'],
  render: () => {
    seedPairedScopeStory();
    return (
      <StoryFrame>
        <SettingsMenu active="repository-voice" workspace="repository" repositoryId="story-workspace" />
      </StoryFrame>
    );
  },
};

export const ByHostAndGlobal = {
  name: 'Settings: by host + Global',
  render: () => (
    <StoryFrame className="min-h-screen bg-po-bg">
      <SettingsMenu
        active="account-preferences"
        workspace="general"
        hosts={[
          { id: '11111111-1111-4111-8111-111111111111', name: 'Desk' },
          { id: '22222222-2222-4222-8222-222222222222', name: 'Studio' },
        ]}
        isSignedInWorkerOrigin={false}
      />
    </StoryFrame>
  ),
};

// Keep the requested story identity while allowing punctuation-free image capture.
export const ByHostAndGlobalCapture = { ...ByHostAndGlobal, name: 'By host and Global capture' };

/** A package page about the person sits under Global with its own mark, not with the host's pages. */
function GlobalProfileTarget({ dark = false }: { dark?: boolean }) {
  seedSettingsStory();
  installHostWebPlugins([
    {
      id: 'profile',
      host: {
        settingsPanels: [
          {
            id: 'person',
            label: 'My profile',
            detail: 'Your profile, visible to agents.',
            icon: IdCardIcon,
            menuGroup: 'global',
            component: () => null,
          },
        ],
      },
    },
  ]);
  return (
    <div style={storyTheme(dark ? 'dark' : 'light')}>
      <StoryFrame path="/settings/person" className="min-h-screen bg-po-bg">
        <SettingsMenu active="person" workspace="general" hosts={[{ id: 'local', name: 'This host' }]} canManageHosts />
      </StoryFrame>
    </div>
  );
}

export const GlobalProfile = { render: () => <GlobalProfileTarget /> };
export const GlobalProfileDark = { render: () => <GlobalProfileTarget dark /> };

const localHostsRequest = async () =>
  Response.json({
    hosts: [
      { hostKey: 'studio-mac', label: 'Studio Mac', origin: 'https://studio.example.com' },
      { hostKey: 'travel-mac', label: 'Travel Mac', origin: 'https://travel.example.com' },
    ],
  });

function LocalHostsTarget({ dark = false }: { dark?: boolean }) {
  seedSettingsStory();
  return (
    <div style={storyTheme(dark ? 'dark' : 'light')}>
      <StoryFrame
        path="/settings/hosts"
        className="flex h-screen w-screen min-w-0 flex-col bg-po-bg text-po-text lg:flex-row"
      >
        <SettingsMenu active="hosts" workspace="general" hosts={[{ id: 'local', name: 'This host' }]} canManageHosts />
        <main className="min-w-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6 sm:py-8 lg:px-8 lg:py-10">
          <div className="mx-auto flex w-full max-w-5xl flex-col gap-8">
            <HostsSettings request={localHostsRequest} />
          </div>
        </main>
      </StoryFrame>
    </div>
  );
}

export const LocalHosts = { render: () => <LocalHostsTarget /> };
export const LocalHostsDark = { render: () => <LocalHostsTarget dark /> };
