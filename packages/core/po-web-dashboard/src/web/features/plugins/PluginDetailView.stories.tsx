import {
  Button,
  SettingsCard,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  Switch,
} from '@agimon-ai/po-web-components';

import type { PluginEntry } from '../../../types/plugins';
import { ScopeSwitch } from '../../components/ScopeSwitch';
import { StoryFrame } from '../../components/Story.fixture.tsx';
import { PluginDetailView, type PluginDetailViewProps } from './PluginDetailView';
import {
  HOST_DESTINATION,
  HOST_PRESETS,
  HOST_SCOPE,
  IMAGE_MAKER,
  PLUGINS,
  SCHEDULE,
  WORKSPACE_DESTINATION,
  WORKSPACE_PRESETS,
  WORKSPACE_SCOPE,
  themeStyle,
} from './plugins.fixture';
import { PluginTarget } from './PluginTarget.fixture';

/**
 * Production view with deterministic fixtures for one plugin's page. Image maker is the worked example: its setup needs the
 * "ChatGPT for Po features" sign-in, and its Settings section is the plugin's own section,
 * drawn here as a stand-in for what the plugin contributes today.
 */
const meta = { title: 'Web/Plugins/Detail', tags: ['style-system'] };
export default meta;

const IMAGE_SETTINGS = (
  <SettingsCard>
    <SettingsRow>
      <SettingsRowText>
        <SettingsRowTitle>Shrink large pictures</SettingsRowTitle>
        <SettingsRowDescription>Keeps saved pictures small enough to share.</SettingsRowDescription>
      </SettingsRowText>
      <Switch aria-label="Shrink large pictures" />
    </SettingsRow>
    <SettingsRow>
      <SettingsRowText>
        <SettingsRowTitle>Ask before making a picture</SettingsRowTitle>
        <SettingsRowDescription>
          Po checks with you first, since each picture uses your ChatGPT allowance.
        </SettingsRowDescription>
      </SettingsRowText>
      <Switch aria-label="Ask before making a picture" defaultChecked />
    </SettingsRow>
  </SettingsCard>
);

function Target({
  dark,
  narrow,
  plugin = IMAGE_MAKER,
  ...overrides
}: Partial<PluginDetailViewProps> & { dark?: boolean; narrow?: boolean; plugin?: PluginEntry }) {
  return (
    <div style={themeStyle(dark ? 'dark' : 'light')} className="min-h-screen w-screen bg-po-bg font-sans text-po-text">
      <StoryFrame
        className={
          narrow
            ? 'mx-auto min-h-screen w-screen max-w-sm bg-po-bg p-4'
            : 'mx-auto min-h-screen w-screen max-w-5xl bg-po-bg p-6'
        }
      >
        <PluginDetailView
          plugin={plugin.setup === 'needs-setup' ? { ...plugin, attention: 1 } : plugin}
          scope={HOST_SCOPE}
          destination={HOST_DESTINATION}
          presets={HOST_PRESETS}
          version="1.4.0"
          adds={[
            'Makes a picture from a short description',
            'Edits a picture you attach',
            'Saves results to your artifacts',
          ]}
          packages={['@agimon-ai/po-image-gen']}
          setupNeed="ChatGPT sign-in for Po features"
          settings={IMAGE_SETTINGS}
          onBack={() => undefined}
          onInstall={() => undefined}
          onTurnOn={() => undefined}
          onTurnOff={() => undefined}
          onChangeDestination={() => undefined}
          onSetUp={() => undefined}
          onRetrySetup={() => undefined}
          onTogglePreset={() => undefined}
          onOpenPreset={() => undefined}
          {...overrides}
        />
      </StoryFrame>
    </div>
  );
}

const off = { ...IMAGE_MAKER, inPresets: [] };
const schedule = { ...SCHEDULE, setup: 'none' as const };
const byId = (id: string) => PLUGINS.find((plugin) => plugin.id === id)!;

export const Playground = { render: () => <Target /> };
export const Dark = { render: () => <Target dark tab="settings" /> };
export const Narrow = { render: () => <Target narrow tab="settings" /> };
export const Presets = { render: () => <Target tab="technical" /> };
export const Available = {
  render: () => (
    <Target
      plugin={schedule}
      version="0.9.2"
      adds={['Runs a prompt at a set time', 'Repeats daily, weekly or on your own pattern']}
      packages={['@agimon-ai/po-calendar']}
      setupNeed={undefined}
      settings={undefined}
    />
  ),
};
export const Installing = {
  render: () => <Target plugin={{ ...schedule, install: 'installing' }} settings={undefined} />,
};
export const InstallFailed = {
  render: () => (
    <Target
      plugin={{ ...byId('source-control'), setup: 'none' }}
      installError="Studio Mac couldn't download the package (the network dropped)."
      settings={undefined}
      setupNeed={undefined}
    />
  ),
};
export const InstalledOff = { render: () => <Target plugin={{ ...off, setup: 'ready' }} /> };
export const OnAndReady = {
  render: () => <Target tab="settings" plugin={{ ...IMAGE_MAKER, setup: 'ready' }} setupDetail="Signed in." />,
};
export const SetupChecking = { render: () => <Target tab="settings" plugin={{ ...IMAGE_MAKER, setup: 'checking' }} /> };
export const SetupCheckFailed = {
  render: () => (
    <Target
      tab="settings"
      plugin={{ ...IMAGE_MAKER, setup: 'failed' }}
      setupDetail="Studio Mac didn't answer in time."
    />
  ),
};
export const SetupUnavailable = {
  render: () => <Target tab="settings" plugin={{ ...IMAGE_MAKER, setup: 'unavailable' }} />,
};
export const VersionClash = {
  render: () => (
    <Target
      plugin={{ ...off, install: 'available', setup: 'none' }}
      clash={{ preset: 'Research', installedVersion: '1.2.0', wantedVersion: '1.4.0' }}
    />
  ),
};
export const WorkspaceOverride = {
  render: () => (
    <Target
      plugin={{ ...IMAGE_MAKER, setup: 'ready' }}
      scope={WORKSPACE_SCOPE}
      destination={WORKSPACE_DESTINATION}
      presets={WORKSPACE_PRESETS}
    />
  ),
};
export const WithDiagnostics = {
  render: () => (
    <Target
      plugin={{ ...IMAGE_MAKER, setup: 'ready' }}
      diagnostics={[
        {
          kind: 'conflict',
          pluginId: 'po-image-gen',
          message: 'Shortcut Cmd+Shift+I was already registered by another plugin.',
        },
      ]}
    />
  ),
};
export const SparseAbout = {
  render: () => <Target plugin={schedule} adds={[]} setupNeed={undefined} settings={undefined} />,
};
export const LocalNoSettings = {
  render: () => (
    <Target
      plugin={{
        id: 'local:acme',
        localPluginId: 'acme',
        name: 'Acme helpers',
        description: 'Built-in workspace helpers.',
        category: 'Local plugins',
        icon: 'puzzle',
        publisher: '',
        source: 'po',
        install: 'installed',
        setup: 'none',
        inPresets: [],
      }}
      adds={[]}
      packages={[]}
      settings={undefined}
      setupNeed={undefined}
    />
  ),
};
export const Offline = { render: () => <Target offline /> };

/*
 * Stage A target (provenance): at workspace scope the page keeps its scope switch, shows what the host
 * already applies as a read-only card with a way to edit it there, then the workspace's own settings.
 */
const INHERITED_SETTINGS = (
  <div className="flex flex-col gap-4">
    <SettingsCard>
      <SettingsRow>
        <SettingsRowText>
          <SettingsRowTitle>Inherited from Studio Mac</SettingsRowTitle>
          <SettingsRowDescription>
            Shrink large pictures is on for every session on Studio Mac, including sample-site.
          </SettingsRowDescription>
        </SettingsRowText>
        <Button variant="outline" size="sm">
          Edit on Studio Mac
        </Button>
      </SettingsRow>
    </SettingsCard>
    <SettingsCard>
      <SettingsRow>
        <SettingsRowText>
          <SettingsRowTitle>Only in sample-site</SettingsRowTitle>
          <SettingsRowDescription>Applies to sessions started inside sample-site.</SettingsRowDescription>
        </SettingsRowText>
      </SettingsRow>
      <SettingsRow>
        <SettingsRowText>
          <SettingsRowTitle>Ask before making a picture</SettingsRowTitle>
          <SettingsRowDescription>Po checks with you first in this workspace.</SettingsRowDescription>
        </SettingsRowText>
        <Switch aria-label="Ask before making a picture" defaultChecked />
      </SettingsRow>
    </SettingsCard>
  </div>
);
const scopeSwitch = (scope: typeof HOST_SCOPE) => (
  <ScopeSwitch scope={scope} scopes={[HOST_SCOPE, WORKSPACE_SCOPE]} onScopeChange={() => undefined} />
);
export const WorkspaceInherited = {
  render: () => (
    <Target
      tab="settings"
      plugin={{ ...IMAGE_MAKER, setup: 'ready' }}
      scope={WORKSPACE_SCOPE}
      scopeSwitch={scopeSwitch(WORKSPACE_SCOPE)}
      destination={WORKSPACE_DESTINATION}
      presets={WORKSPACE_PRESETS}
      settings={INHERITED_SETTINGS}
    />
  ),
};
export const WorkspaceInheritedDark = {
  render: () => (
    <Target
      dark
      tab="settings"
      plugin={{ ...IMAGE_MAKER, setup: 'ready' }}
      scope={WORKSPACE_SCOPE}
      scopeSwitch={scopeSwitch(WORKSPACE_SCOPE)}
      destination={WORKSPACE_DESTINATION}
      presets={WORKSPACE_PRESETS}
      settings={INHERITED_SETTINGS}
    />
  ),
};

export const ImageMakerHome = { render: () => <PluginTarget view="home" /> };

export const ImageMakerHomeDark = { render: () => <PluginTarget view="home" dark /> };

export const ImageMakerHomePhone = { render: () => <PluginTarget view="home" narrow /> };

export const ImageMakerHomePhoneDark = { render: () => <PluginTarget view="home" narrow dark /> };

export const BeforeInstall = { render: () => <PluginTarget view="available" /> };

export const BeforeInstallDark = { render: () => <PluginTarget view="available" dark /> };

export const BeforeInstallPhone = { render: () => <PluginTarget view="available" narrow /> };

export const BeforeInstallPhoneDark = { render: () => <PluginTarget view="available" narrow dark /> };

export const LocalHome = { render: () => <PluginTarget view="local" /> };

export const LocalHomeDark = { render: () => <PluginTarget view="local" dark /> };

export const LocalHomePhone = { render: () => <PluginTarget view="local" narrow /> };

export const LocalHomePhoneDark = { render: () => <PluginTarget view="local" narrow dark /> };

export const WorkspaceSettings = { render: () => <PluginTarget view="settings" /> };

export const WorkspaceSettingsDark = { render: () => <PluginTarget view="settings" dark /> };

export const WorkspaceSettingsPhone = { render: () => <PluginTarget view="settings" narrow /> };

export const WorkspaceSettingsPhoneDark = {
  render: () => <PluginTarget view="settings" narrow dark />,
};

export const WorkspacePresets = { render: () => <PluginTarget view="presets" /> };

export const WorkspacePresetsDark = { render: () => <PluginTarget view="presets" dark /> };

export const WorkspacePresetsPhone = { render: () => <PluginTarget view="presets" narrow /> };

export const WorkspacePresetsPhoneDark = {
  render: () => <PluginTarget view="presets" narrow dark />,
};

export const MissingWorkspace = { render: () => <PluginTarget view="missing" /> };

export const MissingWorkspaceDark = { render: () => <PluginTarget view="missing" dark /> };

export const MissingWorkspacePhone = { render: () => <PluginTarget view="missing" narrow /> };

export const MissingWorkspacePhoneDark = {
  render: () => <PluginTarget view="missing" narrow dark />,
};

export const SetupDiagnostic = { render: () => <PluginTarget view="diagnostic" /> };

export const SetupDiagnosticDark = { render: () => <PluginTarget view="diagnostic" dark /> };

export const SetupDiagnosticPhone = { render: () => <PluginTarget view="diagnostic" narrow /> };

export const SetupDiagnosticPhoneDark = {
  render: () => <PluginTarget view="diagnostic" narrow dark />,
};

export const LocalPreferences = { render: () => <PluginTarget view="preferences" /> };

export const LocalPreferencesDark = { render: () => <PluginTarget view="preferences" dark /> };

export const LocalPreferencesPhone = { render: () => <PluginTarget view="preferences" narrow /> };

export const LocalPreferencesPhoneDark = {
  render: () => <PluginTarget view="preferences" narrow dark />,
};
