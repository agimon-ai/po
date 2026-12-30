import { DEFAULT_BACKDROP_ID } from '@agimon-ai/po-core/native';
import { IdCardIcon, PoNativeProvider, Select } from '@agimon-ai/po-native-components';
import type { RemoteAccessStateView } from '@agimon-ai/po-remote/remoteContract';
import type {
  LoginFlowSnapshot,
  ProviderAuthSummary,
  RepositorySettingsView,
  SettingsRepository,
} from '@agimon-ai/po-web-dashboard/types';
import { useState } from 'react';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { Appearance } from '../app/appearance';
import { NO_REMOTE_ACCESS } from '../services/settingsApi';
import { APPEARANCE_HOST_TARGET, AppearanceScreen, type AppearanceTab } from './AppearanceScreen';
import { LanguageScreen } from './LanguageScreen';
import { ProvidersScreen } from './ProvidersScreen';
import { type RemoteControlModel, RemoteControlScreen } from './RemoteControlScreen';
import { CardBody, GlobalSettingsView, Group, NavRow, SettingsScreen } from './SettingsScreen';
import { WorkspaceDefaultsScreen, WorkspaceHubView } from './WorkspaceSettingsScreen';

/** The runtime Settings screens over fixed data, for comparison with the approved Settings Parity targets. */

const noop = () => {};
const HOSTNAME = 'po-host.example.test';
const NOW = Date.parse('2026-10-29T12:00:00Z');

const REMOTE = {
  status: 'on',
  publicUrl: `https://${HOSTNAME}`,
  devices: [],
  pending: [],
  trustedDevices: [
    { id: 'd1', label: 'iPhone', platform: 'ios', createdAt: '', lastSeenAt: new Date(NOW).toISOString(), self: true },
    {
      id: 'd2',
      label: 'iPad',
      platform: 'ios',
      createdAt: '',
      lastSeenAt: new Date(NOW - 30 * 3_600_000).toISOString(),
      self: false,
    },
  ],
  settings: { tunnel: { kind: 'named', hostname: HOSTNAME, name: 'po' } },
} as unknown as RemoteAccessStateView;

const PROVIDERS: ProviderAuthSummary[] = [
  {
    id: 'po-openai',
    name: 'ChatGPT',
    kind: 'po-feature',
    methods: [{ type: 'oauth', label: 'ChatGPT' }],
    authenticated: { type: 'oauth', source: 'stored' },
  },
  { id: 'anthropic', name: 'Anthropic', methods: [], authenticated: { type: 'oauth', source: 'stored' } },
  { id: 'openai', name: 'OpenAI', methods: [], authenticated: { type: 'api_key', source: 'OPENAI_API_KEY' } },
  { id: 'google', name: 'Google Gemini', methods: [{ type: 'oauth', label: 'Google' }] },
  { id: 'mistral', name: 'Mistral', methods: [{ type: 'api_key', label: 'Mistral API key' }] },
  { id: 'groq', name: 'Groq', methods: [{ type: 'api_key', label: 'Groq API key' }] },
];

const FLOW: LoginFlowSnapshot = {
  id: 'f1',
  providerId: 'anthropic',
  providerName: 'Anthropic',
  type: 'oauth',
  status: 'running',
  remote: true,
  events: [{ type: 'auth_url', url: 'https://claude.ai/oauth/authorize' }],
  prompt: {
    id: 'p1',
    type: 'manual_code',
    message: 'Paste the code',
    placeholder: 'http://localhost:54545/callback?code=…',
  },
};

const providers = {
  providers: PROVIDERS,
  error: '',
  flow: null,
  busy: false,
  begin: noop,
  answer: noop,
  cancel: noop,
  close: noop,
  signOut: noop,
  onRetry: noop,
};

export const meta = {
  title: 'Native/Screens/Settings',
  component: SettingsScreen,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;
export const Playground = {
  render: () => (
    <PoNativeProvider>
      <SettingsScreen
        hostAddress={HOSTNAME}
        providers="3 connected"
        remote={REMOTE}
        appearance="Match iPhone"
        onOpen={noop}
        onOpenComputer={noop}
      />
    </PoNativeProvider>
  ),
};
export const GeneralPluginPlacement = {
  render: () => (
    <Phone scheme="light">
      <SettingsScreen
        hostAddress={HOSTNAME}
        providers="3 connected"
        remote={REMOTE}
        appearance="Match iPhone"
        movedBuiltIns={['SettingsMcp', 'SettingsMetrics']}
        onOpen={noop}
        onOpenComputer={noop}
      />
    </Phone>
  ),
};
export const Providers = {
  render: () => (
    <PoNativeProvider>
      <ProvidersScreen {...providers} />
    </PoNativeProvider>
  ),
};
export const SignIn = {
  render: () => (
    <PoNativeProvider>
      <ProvidersScreen {...providers} flow={FLOW} />
    </PoNativeProvider>
  ),
};
export const RemoteControl = {
  render: () => (
    <PoNativeProvider>
      <RemoteControlScreen remote={REMOTE} host={{}} error="" busy={false} turnOff={noop} revokeDevice={noop} />
    </PoNativeProvider>
  ),
};
function RemoteStory({
  scheme = 'light',
  remote,
  host = {},
  error = '',
}: {
  scheme?: 'light' | 'dark';
  remote?: RemoteAccessStateView;
  host?: RemoteControlModel['host'];
  error?: string;
}) {
  return (
    <Phone scheme={scheme}>
      <RemoteControlScreen
        {...(remote ? { remote } : {})}
        {...(host ? { host } : {})}
        error={error}
        busy={false}
        turnOff={noop}
        revokeDevice={noop}
      />
    </Phone>
  );
}
const offline = (patch: Partial<RemoteAccessStateView>) =>
  ({ ...REMOTE, publicUrl: undefined, ...patch }) as RemoteAccessStateView;
export const RemoteControlOff = { render: () => <RemoteStory remote={offline({ status: 'off' })} /> };
export const RemoteControlStarting = { render: () => <RemoteStory remote={offline({ status: 'starting' })} /> };
export const RemoteControlFailed = {
  render: () => (
    <RemoteStory remote={offline({ status: 'failed', error: 'cloudflared is not installed on this computer.' })} />
  ),
};
export const RemoteControlEmpty = {
  render: () => <RemoteStory remote={{ ...REMOTE, trustedDevices: [] }} />,
};
export const RemoteControlNoRemoteAccessLock = {
  render: () => <RemoteStory error={NO_REMOTE_ACCESS} />,
};
export const RemoteControlDark = { render: () => <RemoteStory scheme="dark" remote={REMOTE} /> };
export const RemoteControlTailcat = {
  render: () => (
    <RemoteStory
      remote={{ ...REMOTE, settings: { ...REMOTE.settings, tunnel: { kind: 'tailcat' } } }}
      host={{ tailcat: true }}
    />
  ),
};
export const RemoteControlConnectedViaCloud = {
  render: () => <RemoteStory scheme="dark" remote={REMOTE} host={{ relayRoute: '/api/private-relay/team/host' }} />,
};

/** iPhone 17 Pro in points, with the theme pinned so light and dark review alike. */
function Phone({ scheme, children }: { scheme: 'light' | 'dark'; children: React.ReactNode }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={frame.phone}>{children}</View>
    </PoNativeProvider>
  );
}

const TEMPLATES = [
  {
    id: 'po-template-advanced',
    label: 'Advanced',
    description: 'Sessions grouped by workspace, with every control in reach.',
    pluginId: 'po-template-advanced',
  },
  { id: 'calm', label: 'Calm', description: 'One list, waiting first.', pluginId: 'po-template-calm' },
];

const BACKDROPS = [
  { id: 'po-backdrop-dunes', label: 'Dunes', description: 'Warm sand at dusk.', fromPlugin: true },
  { id: 'po-backdrop-tide', label: 'Tide', fromPlugin: true },
];

function AppearanceStory({
  scheme,
  initial,
  tab,
}: {
  scheme: 'light' | 'dark';
  initial: Appearance;
  tab?: AppearanceTab;
}) {
  const [theme, setTheme] = useState(initial);
  const [choice, setChoice] = useState('po-template-advanced');
  const [backdrop, setBackdrop] = useState(DEFAULT_BACKDROP_ID);
  return (
    <Phone scheme={scheme}>
      <AppearanceScreen
        theme={theme}
        onTheme={setTheme}
        initialTab={tab}
        backdrop={{
          backdrops: BACKDROPS,
          current: backdrop,
          busy: false,
          loaded: true,
          onChoose: setBackdrop,
          onRetry: noop,
        }}
        target={APPEARANCE_HOST_TARGET}
        repositories={REPOSITORIES}
        templates={TEMPLATES}
        choice={choice}
        configured="po-template-advanced"
        origin="global"
        savedTo="~/.po/config.yaml"
        busy={false}
        loaded
        onTarget={noop}
        onChoose={setChoice}
        onSetDefault={noop}
        onFallback={noop}
        onRetry={noop}
      />
    </Phone>
  );
}
const COMPUTERS = [
  { id: 'a', label: 'MacBook', online: true },
  { id: 'b', label: 'Studio', online: true },
];
/** The Global group as a signed-in teammate sees it: the team, the editor and its saved notice. */
const globalSection = (profile = false) => (
  <Group label="Global" hint="Your portable preferences across hosts.">
    {/* My profile is a page about the person, so it heads the Global card with its own mark. */}
    {profile ? (
      <NavRow Icon={IdCardIcon} title="My profile" value="Your profile, visible to agents." onPress={noop} />
    ) : null}
    <CardBody>
      <Select
        title="Account network"
        value="team"
        options={[
          { value: 'team', label: 'Acme Studio' },
          { value: 'personal', label: 'Personal' },
        ]}
        onValueChange={noop}
      />
    </CardBody>
    <GlobalSettingsView yaml={'voice:\n  language: de'} onChange={noop} onSave={noop} notice="Global settings saved." />
  </Group>
);
const GLOBAL_SECTION = globalSection();
function AllHostsStory({
  scheme,
  updateRequired = false,
  team,
  global = false,
}: {
  scheme: 'light' | 'dark';
  updateRequired?: boolean;
  team?: string;
  global?: boolean;
}) {
  return (
    <Phone scheme={scheme}>
      <SettingsScreen
        hostAddress=""
        phoneOnly
        onChooseComputer={noop}
        computers={COMPUTERS}
        appearance="Match iPhone"
        {...(team ? { team } : {})}
        {...(global ? { globalSection: GLOBAL_SECTION } : {})}
        notices={
          updateRequired
            ? [{ id: 'a', message: 'Update Po to use all plugins from MacBook. Other features still work.' }]
            : []
        }
        onOpen={noop}
        onOpenPanel={noop}
        onOpenComputer={noop}
      />
    </Phone>
  );
}
export const AllHostsLight = { render: () => <AllHostsStory scheme="light" /> };
export const UpdateRequiredLight = { render: () => <AllHostsStory scheme="light" updateRequired /> };
export const UpdateRequiredDark = { render: () => <AllHostsStory scheme="dark" updateRequired /> };
export const AllHostsDark = { render: () => <AllHostsStory scheme="dark" /> };
/** Signed in to a Po Cloud team: its row sits under Account in This phone. */
export const TeamRowLight = { render: () => <AllHostsStory scheme="light" team="Acme Studio" /> };
export const TeamRowDark = { render: () => <AllHostsStory scheme="dark" team="Acme Studio" /> };
/** Global settings on the phone: a card's own controls sit at the inset of its rows. */
export const GlobalLight = { render: () => <AllHostsStory scheme="light" global /> };
export const GlobalDark = { render: () => <AllHostsStory scheme="dark" global /> };
function GlobalProfileStory({ scheme }: { scheme: 'light' | 'dark' }) {
  return (
    <Phone scheme={scheme}>
      <SettingsScreen
        hostAddress="MacBook"
        providers="3 connected"
        appearance="Match iPhone"
        globalSection={globalSection(true)}
        onOpen={noop}
        onOpenPanel={noop}
        onOpenComputer={noop}
      />
    </Phone>
  );
}
/** One computer: My profile leaves Features and heads the Global card. */
export const GlobalProfileLight = { render: () => <GlobalProfileStory scheme="light" /> };
export const GlobalProfileDark = { render: () => <GlobalProfileStory scheme="dark" /> };

export const AppearanceLight = { render: () => <AppearanceStory scheme="light" initial="system" /> };
export const AppearanceDark = { render: () => <AppearanceStory scheme="dark" initial="dark" /> };
export const AppearanceBackgroundLight = {
  render: () => <AppearanceStory scheme="light" initial="system" tab="background" />,
};
export const AppearanceBackgroundDark = {
  render: () => <AppearanceStory scheme="dark" initial="dark" tab="background" />,
};
export const AppearanceTemplateLight = {
  render: () => <AppearanceStory scheme="light" initial="system" tab="template" />,
};
export const AppearanceTemplateDark = {
  render: () => <AppearanceStory scheme="dark" initial="dark" tab="template" />,
};

/** Language packs a computer contributes, named in their own language. */
const LOCALES = [
  { name: 'vi', nativeLabel: 'Tiếng Việt' },
  { name: 'zh-CN', nativeLabel: '简体中文' },
];

function LanguageStory({ scheme }: { scheme: 'light' | 'dark' }) {
  const [locale, setLocale] = useState<string | undefined>(undefined);
  return (
    <Phone scheme={scheme}>
      <LanguageScreen {...(locale === undefined ? {} : { locale })} locales={LOCALES} onLocale={setLocale} />
    </Phone>
  );
}

/** Its own screen under This phone: the language belongs to the phone, not to how Po looks. */
export const LanguageLight = { render: () => <LanguageStory scheme="light" /> };
export const LanguageDark = { render: () => <LanguageStory scheme="dark" /> };

const REPOSITORIES: SettingsRepository[] = [
  { id: 'r1', name: 'sample-site', path: '/Users/dev/workspace/sample-site', active: true },
  { id: 'r2', name: 'notes', path: '/Users/dev/.po/workspace/notes', active: false },
];
const REPOSITORY: RepositorySettingsView = {
  repository: REPOSITORIES[0]!,
  hash: 'h1',
  catalogs: {
    presets: [
      { name: 'copilot', description: 'Interactive development' },
      { name: 'autopilot', description: 'Long runs with checkpoints' },
    ],
    domains: [
      { name: 'development', description: 'Coding tools' },
      { name: 'testing', description: 'Test runners' },
      { name: 'design', description: 'UI review' },
      { name: 'writing', description: 'Docs and briefs' },
    ],
    profiles: [{ name: 'ponytail' }, { name: 'reviewer' }],
  },
  selection: {
    preset: { effective: 'copilot', origin: 'host' },
    domains: { effective: ['development'], repository: ['development', 'testing'], origin: 'repository' },
    profile: { effective: 'ponytail', origin: 'default' },
  },
};
const hub = {
  repositories: REPOSITORIES,
  repositoryId: 'r1',
  defaults: 'copilot · development, testing · ponytail',
  sections: [],
  git: "This machine's git",
  mcp: { text: '3 servers · Up to date', fresh: true },
  onSelectRepository: noop,
  onOpen: noop,
};
const defaults = {
  settings: REPOSITORY,
  busy: false,
  onChange: noop,
  onSave: noop,
  onDiscard: noop,
  onRetry: noop,
};
export const WorkspacesLight = {
  render: () => (
    <Phone scheme="light">
      <WorkspaceHubView {...hub} />
    </Phone>
  ),
};
export const WorkspacesDark = {
  render: () => (
    <Phone scheme="dark">
      <WorkspaceHubView {...hub} />
    </Phone>
  ),
};
export const WorkspacePluginPlacement = {
  render: () => (
    <Phone scheme="dark">
      <WorkspaceHubView {...hub} moveMcp hasMovedPlugins />
    </Phone>
  ),
};
export const WorkspaceDefaults = {
  render: () => (
    <Phone scheme="light">
      <WorkspaceDefaultsScreen
        {...defaults}
        changes={{}}
        note="Saved. The next session in this workspace starts with these."
      />
    </Phone>
  ),
};
/** One change waiting: the profile set for this workspace, not yet saved. */
export const WorkspacesUnsaved = {
  render: () => (
    <Phone scheme="light">
      <WorkspaceDefaultsScreen {...defaults} changes={{ profile: 'reviewer' }} />
    </Phone>
  ),
};

const frame = StyleSheet.create((theme) => ({
  phone: { width: 402, height: 852, backgroundColor: theme.colors.bg },
}));
