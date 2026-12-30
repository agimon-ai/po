/*
 * Design targets for the plugin catalog on the phone: the catalog, one plugin, the setup sheet and
 * presets. Same fixture as the web targets (Web/Plugins/*): Studio Mac with the sample-site
 * workspace, Image maker on but waiting for its ChatGPT sign-in. Fixed data, no requests.
 */
import { Button, fontOf } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { PhoneFrame } from './designFrame';
import { ALL_CATEGORIES, EXTERNAL_CATEGORY, PluginCatalogScreen } from './PluginCatalogScreen';
import { PluginDetailScreen, type PluginDetailScreenProps } from './PluginDetailScreen';
import type { PluginEntry, PluginScope, PresetSummary } from './pluginModel';
import { type OnboardingSheetState, PluginOnboardingScreen } from './PluginOnboardingScreen';
import { PresetsScreen, type PresetsScreenProps } from './PresetsScreen';
import { NavRow } from './SettingsScreen';

export const meta = { title: 'Native/Design/Plugin marketplace', tags: ['style-system', 'native'] };
export default meta;

const HOST: PluginScope = { kind: 'host', label: 'Studio Mac', host: 'Studio Mac' };
const WORKSPACE: PluginScope = { kind: 'workspace', label: 'sample-site', host: 'Studio Mac' };
const SCOPES = [HOST, WORKSPACE];
const DESTINATION = 'Joins Everyday (host default)';

const IMAGE_MAKER: PluginEntry = {
  id: 'image-gen',
  name: 'Image maker',
  description: 'Makes and edits pictures from a short description, using your ChatGPT account.',
  category: 'Create',
  icon: 'image',
  publisher: 'Agimon',
  source: 'po',
  install: 'installed',
  setup: 'needs-setup',
  inPresets: ['Everyday'],
};
const SCHEDULE: PluginEntry = {
  id: 'calendar',
  name: 'Schedule',
  description: 'Runs a prompt or workflow at a time you pick, once or on repeat.',
  category: 'Organise',
  icon: 'calendar',
  publisher: 'Agimon',
  source: 'po',
  install: 'available',
  setup: 'none',
  inPresets: [],
};
const VOICE: PluginEntry = {
  id: 'local:voice',
  localPluginId: 'voice',
  name: 'Voice',
  description: 'Choose how Po listens and speaks.',
  category: 'Built in',
  icon: 'puzzle',
  publisher: '',
  source: 'po',
  install: 'installed',
  setup: 'none',
  inPresets: [],
  attention: 1,
};
const MCP: PluginEntry = {
  ...VOICE,
  id: 'local:mcp',
  localPluginId: 'mcp',
  name: 'MCP servers',
  description: 'Manage the servers Po can use.',
  attention: undefined,
};
const PLUGINS: readonly PluginEntry[] = [
  IMAGE_MAKER,
  SCHEDULE,
  {
    ...SCHEDULE,
    id: 'web-search',
    name: 'Web search',
    description: 'Looks things up online and tells you where each fact came from.',
    category: 'Research',
    icon: 'search',
    install: 'installed',
    setup: 'ready',
    inPresets: ['Everyday', 'Research'],
  },
  {
    ...SCHEDULE,
    id: 'team',
    name: 'Team',
    description: 'Lets Po hand parts of a big job to helpers that work at the same time.',
    icon: 'users',
    install: 'installed',
    // In a preset that is not the default: the card names it instead of saying On.
    inPresets: ['Research'],
    outsideDefault: true,
  },
  {
    ...SCHEDULE,
    id: 'browser',
    name: 'Browser',
    description: 'Opens real web pages, including ones you are signed in to.',
    category: 'Research',
    icon: 'globe',
    install: 'installing',
  },
  {
    ...SCHEDULE,
    id: 'source-control',
    name: 'Git',
    description: 'Works on a separate copy of your project so risky changes never touch your main one.',
    category: 'Coding',
    icon: 'branch',
    install: 'failed',
  },
  {
    ...SCHEDULE,
    id: 'claude:superpowers',
    name: 'Superpowers',
    description: 'Planning, debugging and code review skills.',
    category: 'Coding',
    icon: 'puzzle',
    publisher: 'superpowers-marketplace',
    source: 'claude',
    install: 'installed',
    domains: ['coding', 'design'],
  },
];
const PRESETS: readonly PresetSummary[] = [
  {
    name: 'Everyday',
    description: 'Pictures and web search for everyday questions.',
    pluginIds: ['image-gen', 'web-search'],
    isDefault: true,
  },
  {
    name: 'Research',
    description: 'Reading and checking sources.',
    pluginIds: ['web-search', 'browser'],
    isDefault: false,
  },
  { name: 'Writing', description: 'Drafting and editing longer pieces.', pluginIds: [], isDefault: false },
];
const WORKSPACE_PRESETS: readonly PresetSummary[] = [
  {
    name: 'Everyday',
    description: 'Everyday plus Git and Team.',
    pluginIds: ['image-gen', 'web-search', 'source-control', 'team'],
    isDefault: true,
    overridesHost: true,
  },
  {
    name: 'Research',
    description: 'Reading and checking sources.',
    pluginIds: ['web-search', 'browser'],
    isDefault: false,
    inherited: true,
  },
];
const noop = () => undefined;

function Catalog({
  dark,
  scope: initial = HOST,
  category: initialCategory = ALL_CATEGORIES,
  offline,
  undo,
}: {
  dark?: boolean;
  scope?: PluginScope;
  category?: string;
  offline?: boolean;
  undo?: boolean;
}) {
  const [scope, setScope] = useState(initial);
  const [category, setCategory] = useState(initialCategory);
  const [query, setQuery] = useState('');
  const shown = (scope.kind === 'workspace' ? [MCP] : [VOICE, MCP, ...PLUGINS]).filter(
    (plugin) =>
      (category === ALL_CATEGORIES ||
        (category === EXTERNAL_CATEGORY ? plugin.source !== 'po' : plugin.category === category)) &&
      `${plugin.name} ${plugin.description}`.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <PhoneFrame scheme={dark ? 'dark' : 'light'} width={390}>
      <View style={styles.screen}>
        <PluginCatalogScreen
          plugins={shown}
          categories={
            scope.kind === 'workspace' ? ['Built in'] : ['Built in', 'Create', 'Organise', 'Research', 'Coding']
          }
          category={category}
          onCategoryChange={setCategory}
          query={query}
          onQueryChange={setQuery}
          scope={scope}
          scopes={[scope]}
          onScopeChange={setScope}
          workspaceName={scope.kind === 'workspace' ? scope.label : undefined}
          destination={DESTINATION}
          status="ready"
          offline={offline}
          justTurnedOn={undo ? { ...SCHEDULE, install: 'installed', inPresets: ['Everyday'] } : undefined}
          onUndo={noop}
          onOpen={noop}
          onInstall={noop}
          onTurnOn={noop}
        />
      </View>
    </PhoneFrame>
  );
}

function Detail({ dark, ...overrides }: Partial<PluginDetailScreenProps> & { dark?: boolean }) {
  return (
    <PhoneFrame scheme={dark ? 'dark' : 'light'} width={390}>
      <View style={styles.screen}>
        <PluginDetailScreen
          plugin={IMAGE_MAKER}
          scope={HOST}
          destination={DESTINATION}
          presets={PRESETS}
          version="1.4.0"
          adds={['Makes a picture from a short description', 'Edits a picture you attach']}
          setupNeed="ChatGPT sign-in for Po features"
          onInstall={noop}
          onTurnOn={noop}
          onTurnOff={noop}
          onChangeDestination={noop}
          onSetUp={noop}
          onRetrySetup={noop}
          onTogglePreset={noop}
          onOpenPreset={noop}
          onManageDomains={noop}
          {...overrides}
        />
      </View>
    </PhoneFrame>
  );
}

/** Image maker's own native body while it needs the sign-in. */
function SignInBody() {
  return (
    <View style={styles.body}>
      <Text style={styles.text}>
        Image maker uses ChatGPT for Po features to make pictures on Studio Mac. Each picture counts toward your ChatGPT
        plan.
      </Text>
      <Text style={styles.small}>
        Separate from OpenAI Codex and your chat model providers. You do not need a chat model connected first.
      </Text>
      <Button variant="primary">Sign in with ChatGPT</Button>
      <Button variant="outline">Open Providers on Studio Mac</Button>
    </View>
  );
}

function Onboarding({
  state,
  dark,
  activation = 'before-setup',
}: {
  state: OnboardingSheetState;
  dark?: boolean;
  activation?: 'before-setup' | 'after-setup';
}) {
  return (
    <PhoneFrame scheme={dark ? 'dark' : 'light'}>
      <View style={styles.screen}>
        <PluginOnboardingScreen
          open
          plugin={IMAGE_MAKER}
          state={state}
          activation={activation}
          destination={
            activation === 'after-setup' ? `${DESTINATION} once setup is done` : 'Joined Everyday (host default)'
          }
          onChangeDestination={noop}
          onRetry={noop}
          onClose={noop}
        >
          {state === 'needs-setup' ? <SignInBody /> : null}
        </PluginOnboardingScreen>
      </View>
    </PhoneFrame>
  );
}

function Presets({ dark, scope: initial = HOST, ...overrides }: Partial<PresetsScreenProps> & { dark?: boolean }) {
  const [scope, setScope] = useState(initial);
  return (
    <PhoneFrame scheme={dark ? 'dark' : 'light'}>
      <View style={styles.screen}>
        <PresetsScreen
          scope={scope}
          scopes={SCOPES}
          onScopeChange={setScope}
          presets={scope.kind === 'host' ? PRESETS : WORKSPACE_PRESETS}
          plugins={PLUGINS}
          status="ready"
          onDraftChange={noop}
          onStartCreate={noop}
          onCreate={noop}
          onCancelCreate={noop}
          onOpenPreset={noop}
          onDismissBlocked={noop}
          {...overrides}
        />
      </View>
    </PhoneFrame>
  );
}

export const Playground = { render: () => <Catalog /> };
export const CatalogDark = { render: () => <Catalog dark /> };
export const CatalogWorkspace = { render: () => <Catalog scope={WORKSPACE} /> };
export const CatalogFromCodexAndClaude = { render: () => <Catalog category={EXTERNAL_CATEGORY} /> };
export const CatalogTurnedOnWithUndo = { render: () => <Catalog undo /> };
export const CatalogOffline = { render: () => <Catalog offline /> };
export const DetailNeedsSetup = { render: () => <Detail initialTab="settings" /> };
export const DetailDark = { render: () => <Detail dark initialTab="settings" /> };
export const DetailVoice = {
  render: () => (
    <Detail
      plugin={VOICE}
      settingsScope={HOST.label}
      settings={<NavRow title="Voice" value="Speech and sign-in" onPress={noop} last />}
    />
  ),
};
export const DetailWorkspaceMcp = {
  render: () => (
    <Detail
      plugin={MCP}
      settingsOnly
      settingsScope={WORKSPACE.label}
      settings={<NavRow title="MCP servers" value="Workspace servers" onPress={noop} last />}
    />
  ),
};
export const DetailAvailable = {
  render: () => <Detail plugin={SCHEDULE} setupNeed={undefined} adds={['Runs a prompt at a set time']} />,
};
export const DetailInstallFailed = {
  render: () => (
    <Detail
      plugin={{ ...SCHEDULE, install: 'failed' }}
      installError="Studio Mac couldn't download it (the network dropped)."
    />
  ),
};
export const DetailVersionClash = {
  render: () => (
    <Detail
      plugin={{ ...IMAGE_MAKER, install: 'available', setup: 'none', inPresets: [] }}
      clash={{ preset: 'Research', installedVersion: '1.2.0', wantedVersion: '1.4.0' }}
    />
  ),
};
export const DetailWorkspaceOverride = {
  render: () => <Detail plugin={{ ...IMAGE_MAKER, setup: 'ready' }} scope={WORKSPACE} presets={WORKSPACE_PRESETS} />,
};
export const DetailClaude = { render: () => <Detail plugin={PLUGINS[6]!} adds={['12 skills', '3 hooks']} /> };
// A local plugin: its settings pages open here; no install, setup, preset or publisher rows.
export const DetailLocalPlugin = {
  render: () => (
    <Detail
      plugin={{
        ...SCHEDULE,
        id: 'local:notes',
        localPluginId: 'notes',
        name: 'Notes',
        description: 'Keeps your private notes on Studio Mac.',
        category: 'Local plugins',
        publisher: '',
        install: 'installed',
      }}
      settings={<NavRow title="Notes" value="Where your notes are kept" onPress={noop} last />}
      adds={[]}
    />
  ),
};
export const OnboardingNeedsSetup = { render: () => <Onboarding state="needs-setup" /> };
export const OnboardingNeedsSetupDark = { render: () => <Onboarding state="needs-setup" dark /> };
export const OnboardingMustFinishFirst = { render: () => <Onboarding state="needs-setup" activation="after-setup" /> };
export const OnboardingFinishOnWeb = { render: () => <Onboarding state="unavailable" /> };
export const OnboardingReady = { render: () => <Onboarding state="ready" /> };
export const OnboardingCheckFailed = { render: () => <Onboarding state="failed" dark /> };
export const PresetsHost = { render: () => <Presets /> };
export const PresetsWorkspaceOverride = { render: () => <Presets scope={WORKSPACE} /> };
export const PresetsDeleteBlocked = {
  render: () => (
    <Presets blocked={{ action: 'delete', preset: 'Research', references: ['Default for the po-notes workspace'] }} />
  ),
};
export const PresetsNew = {
  render: () => <Presets draft={{ name: 'Writing', error: 'You already have a preset called Writing.' }} />,
};

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg, paddingTop: theme.spacing(4) },
  body: { gap: theme.spacing(3), alignItems: 'flex-start' },
  text: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    color: theme.colors.text,
  },
  small: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.dim,
  },
}));
