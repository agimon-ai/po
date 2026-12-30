import {
  Button,
  SettingsCard,
  SettingsRow,
  SettingsRowText,
  SettingsRowTitle,
  SettingsRowDescription,
  Switch,
} from '@agimon-ai/po-web-components';
import { useState, type ReactNode } from 'react';

import type { ExternalServerRow, PluginEntry, PluginScope } from '../../../types/plugins';
import { ScopeSwitch } from '../../components/ScopeSwitch';
import { StoryFrame } from '../../components/Story.fixture.tsx';
import { ExternalPluginView, type ExternalTab } from './ExternalPluginView';
import { PluginDetailView, type PluginDetailTab } from './PluginDetailView';
import { HOST_SCOPE, IMAGE_MAKER, SCOPES, WORKSPACE_SCOPE, themeStyle } from './plugins.fixture';
import { PluginContextState } from './PluginShell';

export const LINEAR_TOOLS: PluginEntry = {
  id: 'ext:linear-tools',
  name: 'linear-tools',
  description: 'Read and update Linear issues from a session.',
  category: 'Codex and Claude',
  icon: 'puzzle',
  publisher: 'Added by you',
  source: 'external',
  install: 'installed',
  setup: 'none',
  inPresets: [],
  domains: ['research', 'writing'],
};

const SERVER_ROWS: readonly ExternalServerRow[] = [
  { name: 'linear', kind: 'remote', target: 'https://linear.app/mcp', status: 'needs-sign-in', missingKeys: [] },
  { name: 'linear-search', kind: 'local', target: 'node', status: 'connected', missingKeys: [] },
  {
    name: 'sentry',
    kind: 'remote',
    target: 'https://sentry.io/mcp',
    status: 'needs-key',
    missingKeys: ['SENTRY_AUTH_TOKEN', 'SENTRY_ORG'],
  },
];

export const SERVERS = SERVER_ROWS.map((server) => ({
  ...server,
  pluginOwner: { pluginId: 'linear-tools', pluginName: LINEAR_TOOLS.name },
}));

const READER: PluginEntry = {
  id: 'local:reader',
  localPluginId: 'reader',
  name: 'Independent reader',
  description: 'A reader with its own connection settings.',
  category: 'Local plugins',
  icon: 'puzzle',
  publisher: '',
  source: 'po',
  install: 'installed',
  setup: 'none',
  inPresets: [],
};
const PACKAGES = ['@agimon-ai/po-image-gen'];
const SERVER_CHANGED = 'This server changed. Nothing was saved. Check workspace servers again before continuing.';

type View =
  | 'home'
  | 'settings'
  | 'diagnostic'
  | 'presets'
  | 'available'
  | 'local'
  | 'preferences'
  | 'external'
  | 'connections'
  | 'domains'
  | 'loading'
  | 'missing';
type Context = { view: View; scope: PluginScope; scopeSwitch: ReactNode };

function External({ view, scope, scopeSwitch }: Context) {
  const [tab, setTab] = useState<ExternalTab>(
    view === 'connections' ? 'settings' : view === 'domains' ? 'technical' : 'information',
  );
  const [domains, setDomains] = useState<string[] | null>(['research', 'writing']);
  const [changed, setChanged] = useState(false);
  const [keyFor, setKeyFor] = useState<ExternalServerRow>();
  const [deleted, setDeleted] = useState(false);
  if (deleted) return <p role="status">Plugin removed from Studio Mac.</p>;
  return (
    <ExternalPluginView
      plugin={LINEAR_TOOLS}
      version="0.3.0"
      uploaded
      tab={tab}
      onTabChange={setTab}
      scopeSwitch={scopeSwitch}
      skills={['triage-issue', 'write-update', 'close-loop']}
      hooks={2}
      domains={['research', 'writing', 'legal']}
      inDomains={domains ?? []}
      enabled={domains !== null}
      scopeNote={scope.kind === 'host' ? 'Editing Studio Mac. sample-site can keep its own.' : 'Editing sample-site.'}
      servers={SERVERS}
      hostName={scope.host}
      serversNote="Checking contacts every server loaded in sample-site, not just this plugin’s servers. All workspaces share this plugin’s sign-ins and keys."
      canCheck
      removableOnHost={scope.kind === 'workspace'}
      canDelete={scope.kind === 'host'}
      onBack={() => setTab('information')}
      onToggleDomain={(domain, on) => {
        const next = on ? [...(domains ?? []), domain] : domains?.filter((name) => name !== domain);
        setDomains(next?.length ? next : null);
      }}
      onEverywhere={() => setDomains([])}
      onTurnOff={() => setDomains(null)}
      onDelete={() => setDeleted(true)}
      onCheckServers={() => setChanged(false)}
      onSignIn={() => setChanged(true)}
      onAddKey={(name) => setKeyFor(SERVERS.find((server) => server.name === name))}
      onSaveKeys={() => {
        setChanged(true);
        setKeyFor(undefined);
      }}
      onCloseKey={() => setKeyFor(undefined)}
      {...(keyFor ? { keyFor } : {})}
      {...(changed ? { serverError: SERVER_CHANGED } : {})}
    />
  );
}

export function DetailTarget({
  screen,
  scheme,
  scopeSwitch,
}: {
  screen: string;
  scheme: 'dark' | 'light';
  scopeSwitch?: ReactNode;
}) {
  const host = screen === 'User';
  const view = ['Technical', 'SpreadsheetTechnical', 'Overridden', 'MissingMetadata'].includes(screen)
    ? 'presets'
    : ['Settings', 'SignedOut'].includes(screen)
      ? 'settings'
      : 'home';
  return (
    <div style={themeStyle(scheme)} className="relative min-h-screen w-screen bg-po-bg text-base text-po-hi">
      <Detail
        view={view}
        screen={screen}
        scope={host ? HOST_SCOPE : WORKSPACE_SCOPE}
        scopeSwitch={
          scopeSwitch ?? <Button variant="ghost">{host ? 'User · This computer' : 'Workspace · sample-site'} ▾</Button>
        }
      />
    </div>
  );
}

function Detail({ view, scope, scopeSwitch, screen }: Context & { screen?: string }) {
  const sheet = !!screen && ['Workspace', 'User', 'Spaces', 'LongLabels', 'SpreadsheetTechnical'].includes(screen);
  const signedOut = screen === 'SignedOut';
  const packages = sheet ? ['@agimon-ai/po-spreadsheet'] : PACKAGES;
  const [tab, setTab] = useState<PluginDetailTab>(
    view === 'settings' || view === 'preferences' || view === 'diagnostic'
      ? 'settings'
      : view === 'presets'
        ? 'technical'
        : 'information',
  );
  const local = view === 'local' || view === 'preferences';
  const [installed, setInstalled] = useState(view !== 'available');
  const [inPresets, setInPresets] = useState(installed && screen !== 'User' ? ['copilot'] : []);
  const workspace = scope.kind === 'workspace';
  const image: PluginEntry = {
    ...IMAGE_MAKER,
    id: sheet ? 'spreadsheet' : 'image-gen',
    name: sheet ? 'Spreadsheets' : 'Image maker',
    logo: sheet
      ? new URL('../../../../../../../layers/web/po-spreadsheet/store/icon.png', import.meta.url).href
      : new URL('../../../../../../../layers/web/po-image-gen/store/icon.png', import.meta.url).href,
    publisher: 'Po',
    developer: 'Po',
    offeredVersion: '0.3.0',
    category: sheet ? 'Productivity' : 'Creative',
    description: sheet ? 'Edit Excel workbooks.' : 'Create and edit images.',
    baseCatalogPackages: packages,
    ...(!sheet && screen !== 'MissingMetadata'
      ? {
          tools: [{ kind: 'namespace', name: 'imagegen', packageName: PACKAGES[0]! }],
          skills: [
            { name: 'codemode-how-to-image-gen', description: 'Create and edit images.', packageName: PACKAGES[0]! },
          ],
          requirements: ['Requires ChatGPT sign-in.'],
        }
      : {}),
    ...(screen === 'SpreadsheetTechnical'
      ? {
          tools: [
            {
              packageName: '@agimon-ai/po-spreadsheet',
              name: 'spreadsheet',
              description:
                'Read and edit .xlsx workbooks in the session workspace: cells, rows, columns, sheets, sizes and undo.',
              operations: [
                {
                  name: 'read',
                  description: "The workbook's sheets and one sheet's cells; the first sheet when sheet is omitted.",
                },
                {
                  name: 'setCells',
                  description:
                    "Cells such as 'B5'; an input starting with '=' is a formula. Up to 500 cells, applied in order.",
                },
                { name: 'insertRows', description: 'Insert rows at the specified position.' },
                { name: 'deleteRows', description: 'Delete rows starting at the specified position.' },
                { name: 'insertColumns', description: 'Insert columns at the specified position.' },
                { name: 'deleteColumns', description: 'Delete columns starting at the specified position.' },
                { name: 'addSheet', description: 'Add a named sheet to the workbook.' },
                { name: 'setSize', description: 'Pixels: columns up to 1800, rows up to 546.' },
                { name: 'undo', description: 'Undo the last workbook edit.' },
              ],
              kind: 'namespace' as const,
            },
          ],
          skills: [
            {
              packageName: '@agimon-ai/po-spreadsheet',
              name: 'codemode-how-to-spreadsheet',
              description:
                'Read and edit .xlsx workbooks through the spreadsheet namespace, with the same save, protection and consent rules as the canvas. Use when the person asks to change or inspect a workbook.',
            },
            {
              packageName: '@agimon-ai/po-spreadsheet',
              name: 'help-how-to-spreadsheet',
              description:
                'Diagnose and maintain the spreadsheet layer in Help mode: the GridCraft engine package, engine timeouts, save conflicts, consent and protected sheets.',
            },
          ],
        }
      : {}),
    inPresets,
    install: installed ? 'installed' : 'available',
    setup: !installed || sheet ? 'none' : signedOut ? 'needs-setup' : 'ready',
  };
  const enable = () => {
    setInstalled(true);
    setInPresets(['copilot']);
  };
  return (
    <PluginDetailView
      plugin={local ? READER : image}
      scope={scope}
      scopeSwitch={scopeSwitch}
      tab={tab}
      onTabChange={setTab}
      backLabel={screen && ['Information', 'Technical', 'Settings'].includes(screen) ? 'Discover' : 'Installed'}
      destination="Joins copilot on this computer"
      presets={
        local
          ? []
          : ['copilot', 'minimal', 'examples'].map((name) => ({
              name,
              description: name === 'minimal' ? 'Terminal delegation and persistent tasks.' : 'Start without plugins.',
              pluginIds: inPresets.includes(name) ? [image.id] : [],
              isDefault: name === 'copilot',
              inherited: workspace && name === 'copilot' && screen !== 'Overridden',
              overridesHost: name === 'copilot' && screen === 'Overridden',
            }))
      }
      packages={local ? [] : packages}
      adds={local ? ['Reader connection'] : []}
      setupNeed="ChatGPT"
      setupDetail={signedOut ? 'Sign in to create and edit images.' : 'Signed in to OpenAI Codex.'}
      diagnostics={
        view === 'diagnostic'
          ? [{ kind: 'conflict', pluginId: image.id, message: 'Another plugin already uses Cmd+Shift+I.' }]
          : []
      }
      settings={
        local ? (
          <SettingsCard>
            <SettingsRow>
              <SettingsRowText>
                <SettingsRowTitle>Reader connection</SettingsRowTitle>
                <SettingsRowDescription>Managed on Studio Mac</SettingsRowDescription>
              </SettingsRowText>
              <Switch aria-label="Reader connection" disabled={workspace} defaultChecked />
            </SettingsRow>
          </SettingsCard>
        ) : undefined
      }
      onBack={() => setTab('information')}
      onInstall={enable}
      onTurnOn={enable}
      onTurnOff={() => setInPresets([])}
      onChangeDestination={() => setTab('technical')}
      onSetUp={() => setTab('settings')}
      onRetrySetup={() => setTab('settings')}
      onTogglePreset={(name, on) =>
        setInPresets((current) => (on ? [...current, name] : current.filter((item) => item !== name)))
      }
      onOpenPreset={() => setTab('technical')}
    />
  );
}

function ContextTarget({ view }: { view: View }) {
  const [scope, setScope] = useState(WORKSPACE_SCOPE);
  const [missing, setMissing] = useState(view === 'missing');
  const scopeSwitch = (
    <ScopeSwitch
      scope={scope}
      scopes={SCOPES}
      onScopeChange={(next) => {
        setScope(next);
        if (next.kind === 'host') setMissing(false);
      }}
    />
  );
  if (missing || view === 'loading')
    return (
      <PluginContextState
        scopeSwitch={scopeSwitch}
        scope={scope.label}
        host={scope.host}
        loading={!missing}
        onRetry={() => setMissing(false)}
        onViewHost={() => {
          setScope(HOST_SCOPE);
          setMissing(false);
        }}
        onBack={() => setMissing(false)}
      />
    );
  const Page = view === 'external' || view === 'connections' || view === 'domains' ? External : Detail;
  return <Page key={scope.kind} view={view} scope={scope} scopeSwitch={scopeSwitch} />;
}

/** Only data and local actions are simulated. The real views render each approved export. */
export function PluginTarget({ view, narrow, dark }: { view: View; narrow?: boolean; dark?: boolean }) {
  return (
    <div
      style={themeStyle(dark ? 'dark' : 'light')}
      className="min-h-screen w-screen bg-po-bg font-sans text-sm leading-relaxed text-po-text"
    >
      <StoryFrame className={narrow ? 'mx-auto max-w-sm space-y-5 p-4' : 'mx-auto max-w-5xl space-y-6 p-8'}>
        <ContextTarget view={view} />
      </StoryFrame>
    </div>
  );
}
