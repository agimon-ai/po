import { useState } from 'react';

import { StoryFrame } from '../../components/Story.fixture.tsx';
import type { ServerEnvironmentAuth } from '../../lib/pluginEnvironmentAuth';
import { PluginEnvironmentAuthCard } from './PluginEnvironmentAuthCard';
import { themeStyle } from './plugins.fixture';

const meta = {
  title: 'Web/Plugins/Plugin environment authentication',
  tags: ['style-system', 'mockup'],
};

export default meta;

const DEMO_OWNER = {
  pluginName: 'linear-tools',
  pluginId: 'a'.repeat(64),
};

const POPULATED_ENVIRONMENTS: readonly ServerEnvironmentAuth[] = [
  {
    serverName: 'linear',
    environment: { id: 'production', label: 'Production', isDefault: false },
    savedAuth: { state: 'saved-direct', label: 'Saved for Production' },
    connection: { state: 'connected', missingKeys: [] },
    account: {
      kind: 'verified',
      subject: 'alex@acme.example',
      issuer: 'linear.app',
      label: 'alex@acme.example at linear.app',
    },
    oauthEligible: true,
    ownerVerified: true,
    pluginOwner: DEMO_OWNER,
    canCheck: true,
  },
  {
    serverName: 'linear',
    environment: { id: 'staging', label: 'Staging', isDefault: false },
    savedAuth: { state: 'saved-inherited', inheritedFrom: 'default', label: 'Inherited from Default' },
    connection: { state: 'not-checked', missingKeys: [] },
    account: {
      kind: 'verified',
      subject: 'alex@acme.example',
      issuer: 'linear.app',
      label: 'alex@acme.example at linear.app',
    },
    oauthEligible: true,
    ownerVerified: true,
    pluginOwner: DEMO_OWNER,
    canCheck: true,
  },
  {
    serverName: 'linear',
    environment: { id: 'personal', label: 'Personal', isDefault: false },
    savedAuth: { state: 'none', label: 'No saved sign-in' },
    connection: { state: 'needs-sign-in', missingKeys: [] },
    account: { kind: 'none' },
    oauthEligible: true,
    ownerVerified: true,
    pluginOwner: DEMO_OWNER,
    canCheck: true,
  },
  {
    serverName: 'linear',
    environment: { id: 'default', label: 'All environments (Default)', isDefault: true },
    savedAuth: { state: 'saved-direct', label: 'Saved for All environments (Default)' },
    connection: { state: 'connected', missingKeys: [] },
    account: {
      kind: 'verified',
      subject: 'alex@acme.example',
      issuer: 'linear.app',
      label: 'alex@acme.example at linear.app',
    },
    oauthEligible: true,
    ownerVerified: true,
    pluginOwner: DEMO_OWNER,
    canCheck: true,
  },
];

const NEEDS_KEY_ENVIRONMENTS: readonly ServerEnvironmentAuth[] = [
  {
    serverName: 'sentry',
    environment: { id: 'production', label: 'Production', isDefault: false },
    savedAuth: { state: 'none', label: 'No saved sign-in' },
    connection: { state: 'needs-key', missingKeys: ['SENTRY_AUTH_TOKEN'] },
    account: { kind: 'none' },
    oauthEligible: false,
    ownerVerified: true,
    pluginOwner: { pluginName: 'sentry-tools', pluginId: 'b'.repeat(64) },
    canCheck: true,
  },
  {
    serverName: 'sentry',
    environment: { id: 'default', label: 'All environments (Default)', isDefault: true },
    savedAuth: { state: 'none', label: 'No saved sign-in' },
    connection: { state: 'needs-key', missingKeys: ['SENTRY_AUTH_TOKEN'] },
    account: { kind: 'none' },
    oauthEligible: false,
    ownerVerified: true,
    pluginOwner: { pluginName: 'sentry-tools', pluginId: 'b'.repeat(64) },
    canCheck: true,
  },
];

const OWNER_CHANGED_ENVIRONMENTS: readonly ServerEnvironmentAuth[] = [
  {
    serverName: 'linear',
    environment: { id: 'production', label: 'Production', isDefault: false },
    savedAuth: { state: 'unavailable', label: 'Unavailable' },
    connection: { state: 'not-checked', missingKeys: [] },
    account: { kind: 'none' },
    oauthEligible: false,
    ownerVerified: false,
    canCheck: false,
  },
];

interface MockupProps {
  serverName?: string;
  pluginName?: string;
  workspaceName?: string;
  environments?: readonly ServerEnvironmentAuth[];
  checkingEnvironmentId?: string;
  refreshing?: boolean;
  error?: string;
  lastReadLabel?: string;
  dark?: boolean;
  narrow?: boolean;
}

function MockupView({
  serverName = 'linear',
  pluginName = 'linear-tools',
  workspaceName = 'Studio',
  environments = POPULATED_ENVIRONMENTS,
  checkingEnvironmentId,
  refreshing = false,
  error,
  lastReadLabel = 'Refreshed automatically',
  dark = false,
  narrow = false,
}: MockupProps) {
  const [activeCheck, setActiveCheck] = useState<string | undefined>(checkingEnvironmentId);
  return (
    <div style={themeStyle(dark ? 'dark' : 'light')} className="min-h-screen w-screen bg-po-bg font-sans text-po-text">
      <StoryFrame
        className={
          narrow
            ? 'mx-auto min-h-screen w-screen max-w-sm bg-po-bg p-4'
            : 'mx-auto min-h-screen w-screen max-w-3xl bg-po-bg p-6'
        }
      >
        <PluginEnvironmentAuthCard
          serverName={serverName}
          pluginName={pluginName}
          workspaceName={workspaceName}
          environments={environments}
          refreshing={refreshing}
          lastReadLabel={lastReadLabel}
          {...(activeCheck === undefined ? {} : { checkingEnvironmentId: activeCheck })}
          {...(error === undefined ? {} : { error })}
          onCheck={(environmentId) => setActiveCheck(environmentId)}
        />
      </StoryFrame>
    </div>
  );
}

export const Playground = { render: () => <MockupView /> };

export const AutomaticRefresh = {
  render: () => <MockupView refreshing checkingEnvironmentId="staging" />,
};

export const NeedsKey = {
  render: () => <MockupView serverName="sentry" pluginName="sentry-tools" environments={NEEDS_KEY_ENVIRONMENTS} />,
};

export const OwnerChanged = {
  render: () => (
    <MockupView
      environments={OWNER_CHANGED_ENVIRONMENTS}
      error="This server changed. Refresh and check this server again before continuing."
    />
  ),
};

export const EmptyEnvironments = {
  render: () => <MockupView environments={[]} />,
};

export const Dark = { render: () => <MockupView dark /> };

export const Phone = { render: () => <MockupView narrow /> };

export const PhoneDark = { render: () => <MockupView narrow dark /> };
