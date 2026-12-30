import { useState } from 'react';

import { StoryFrame } from '../../components/Story.fixture.tsx';
import { ExternalPluginView, type ExternalPluginViewProps } from './ExternalPluginView';
import { themeStyle } from './plugins.fixture';
import { LINEAR_TOOLS, PluginTarget, SERVERS } from './PluginTarget.fixture';

const meta = { title: 'Web/Plugins/External plugin', tags: ['style-system'] };
export default meta;

function Variant({ tab: initialTab = 'settings', ...overrides }: Partial<ExternalPluginViewProps>) {
  const [tab, setTab] = useState(initialTab);
  return (
    <ExternalPluginView
      plugin={LINEAR_TOOLS}
      tab={tab}
      onTabChange={setTab}
      version="0.3.0"
      uploaded
      savedIn="~/.po/plugins/linear-tools"
      skills={['triage-issue', 'write-update', 'close-loop']}
      hooks={2}
      domains={['research', 'writing', 'legal']}
      inDomains={['research', 'writing']}
      enabled
      scopeNote="Editing Studio Mac. sample-site can keep its own."
      servers={SERVERS}
      serversNote="Checking contacts every server loaded in sample-site, not just this plugin’s servers."
      canCheck
      onBack={() => undefined}
      onToggleDomain={() => undefined}
      onEverywhere={() => undefined}
      onTurnOff={() => undefined}
      onCheckServers={() => undefined}
      onSignIn={() => undefined}
      onAddKey={() => undefined}
      onSaveKeys={() => undefined}
      onCloseKey={() => undefined}
      {...overrides}
    />
  );
}

function Target({
  dark,
  narrow,
  ...overrides
}: Partial<ExternalPluginViewProps> & { dark?: boolean; narrow?: boolean }) {
  return (
    <div style={themeStyle(dark ? 'dark' : 'light')} className="min-h-screen w-screen bg-po-bg font-sans text-po-text">
      <StoryFrame
        className={
          narrow
            ? 'mx-auto min-h-screen w-screen max-w-sm bg-po-bg p-4'
            : 'mx-auto min-h-screen w-screen max-w-5xl bg-po-bg p-6'
        }
      >
        <Variant {...overrides} />
      </StoryFrame>
    </div>
  );
}

export const Playground = { render: () => <Target /> };
export const Dark = { render: () => <Target dark /> };
export const Narrow = { render: () => <Target narrow /> };
export const AddKey = { render: () => <Target dark keyFor={SERVERS[2]!} /> };
export const AddKeyRefused = {
  render: () => <Target keyFor={SERVERS[2]!} keyError="sentry doesn't ask for SENTRY_ORG." />,
};
export const SigningIn = {
  render: () => (
    <Target
      servers={[
        { ...SERVERS[0]!, signingIn: true, signInUrl: 'https://linear.app/oauth/authorize' },
        SERVERS[1]!,
        SERVERS[2]!,
      ]}
      serverBusy="linear"
    />
  ),
};
export const OnEverywhere = { render: () => <Target tab="technical" inDomains={[]} /> };
export const Off = { render: () => <Target tab="technical" enabled={false} inDomains={[]} /> };
export const Saving = { render: () => <Target tab="technical" busy /> };
export const WriteRefused = {
  render: () => <Target tab="technical" error="sample-site's domains file changed. Try again." />,
};
export const NotChecked = {
  render: () => (
    <Target
      servers={SERVERS.map((server) => ({ name: server.name, status: 'not-checked' as const, missingKeys: [] }))}
    />
  ),
};
export const NoWorkspace = {
  render: () => (
    <Target
      servers={SERVERS.map((server) => ({ name: server.name, status: 'not-checked' as const, missingKeys: [] }))}
      serversNote="Open a workspace to check them: Po connects servers from one."
      canCheck={false}
    />
  ),
};
export const ConnectFailed = {
  render: () => (
    <Target
      servers={[{ ...SERVERS[1]!, status: 'failed', error: 'linear-search exited before it answered.' }]}
      skills={[]}
      hooks={0}
    />
  ),
};
export const MissingFiles = { render: () => <Target missing /> };
export const Deletable = {
  render: () => <Target canDelete onDelete={() => undefined} />,
};

export const ExternalHome = { render: () => <PluginTarget view="external" /> };

export const ExternalHomeDark = { render: () => <PluginTarget view="external" dark /> };

export const ExternalHomePhone = { render: () => <PluginTarget view="external" narrow /> };

export const ExternalHomePhoneDark = { render: () => <PluginTarget view="external" narrow dark /> };

export const Connections = { render: () => <PluginTarget view="connections" /> };

export const ConnectionsDark = { render: () => <PluginTarget view="connections" dark /> };

export const ConnectionsPhone = { render: () => <PluginTarget view="connections" narrow /> };

export const ConnectionsPhoneDark = { render: () => <PluginTarget view="connections" narrow dark /> };

export const DomainChoices = { render: () => <PluginTarget view="domains" /> };

export const DomainChoicesDark = { render: () => <PluginTarget view="domains" dark /> };

export const DomainChoicesPhone = { render: () => <PluginTarget view="domains" narrow /> };

export const DomainChoicesPhoneDark = { render: () => <PluginTarget view="domains" narrow dark /> };

export const CheckingWorkspace = { render: () => <PluginTarget view="loading" /> };

export const CheckingWorkspaceDark = { render: () => <PluginTarget view="loading" dark /> };

export const CheckingWorkspacePhone = { render: () => <PluginTarget view="loading" narrow /> };

export const CheckingWorkspacePhoneDark = {
  render: () => <PluginTarget view="loading" narrow dark />,
};
