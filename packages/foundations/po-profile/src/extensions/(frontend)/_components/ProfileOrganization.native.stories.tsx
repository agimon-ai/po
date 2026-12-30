import type { ProfileOrganizationView } from '@agimon-ai/po-core/native';
import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { ScrollView, useWindowDimensions } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../types/unistyles.native';
import { ProfileOrganization, type ProfileOrganizationProps } from './ProfileOrganization.native';

const meta = {
  title: 'Native/Profile/Organization',
  component: ProfileOrganization,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

const populated: ProfileOrganizationView = {
  revision: 3,
  profile: { name: 'tuck', origin: 'personal', sourceId: 'personal:tuck' },
  scope: 'host',
  coverage: 'complete',
  unattributedBots: 0,
  workspaces: [
    {
      workspaceId: 'ws-po-studio',
      workspaceName: 'po-studio',
      available: true,
      bots: [
        {
          sessionId: 'sess-tuck-core',
          name: 'Tuck-Core',
          state: 'live',
          coordinator: true,
          reporting: { status: 'implicit-home', sessionId: 'sess-po-home', sessionName: 'Po', bot: true },
          coordinates: [
            {
              workspaceId: 'ws-docs',
              workspaceName: 'docs',
              sessionId: 'sess-pip',
              sessionName: 'Pip (Docs)',
              bot: true,
            },
            {
              workspaceId: 'ws-release',
              workspaceName: 'release',
              sessionId: 'sess-mira',
              sessionName: 'Mira (Release)',
              bot: true,
            },
          ],
        },
        {
          sessionId: 'sess-qa-watch',
          name: 'qa-watch',
          state: 'dormant',
          coordinator: false,
          reporting: {
            status: 'workspace-coordinator',
            workspaceId: 'ws-po-studio',
            sessionId: 'sess-tuck-core',
            sessionName: 'Tuck-Core',
            bot: true,
          },
          coordinates: [],
        },
      ],
    },
    {
      workspaceId: 'ws-site',
      workspaceName: 'marketing-site',
      available: false,
      bots: [
        {
          sessionId: 'sess-site-helper',
          name: 'site-helper',
          state: 'live',
          coordinator: false,
          reporting: { status: 'suspended', workspaceId: 'ws-po-studio' },
          coordinates: [],
        },
      ],
    },
  ],
};
const empty: ProfileOrganizationView = { ...populated, workspaces: [] };
const partial: ProfileOrganizationView = { ...populated, coverage: 'partial', unattributedBots: 2 };
const scoped: ProfileOrganizationView = {
  ...populated,
  scope: 'workspace',
  workspaceId: 'ws-po-studio',
  workspaces: populated.workspaces.slice(0, 1),
};

const noop = () => undefined;
const base = { displayName: 'Tuck (Dev)', workspaceScoped: false, onRetry: noop } as const;
const linked = { onOpenSession: noop, onOpenWorkspace: noop, onCreateAssistant: noop, onOpenOrgChart: noop } as const;

function Story({ dark, ...props }: ProfileOrganizationProps & { dark?: boolean }) {
  const { width, height } = useWindowDimensions();
  // Captures pin a light scheme, so each export sets its theme explicitly.
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(dark ? 'dark' : 'light');
  // Callbacks stay unwired: this is a review target, not a simulated navigation.
  return (
    <PoNativeProvider>
      <ScrollView style={{ width, height }} contentContainerStyle={styles.screen}>
        <ProfileOrganization {...props} />
      </ScrollView>
    </PoNativeProvider>
  );
}
const styles = StyleSheet.create((theme) => ({
  screen: { flexGrow: 1, padding: theme.spacing(4), backgroundColor: theme.colors.bg },
}));

export const Loading = { render: () => <Story {...base} state="loading" /> };
export const Unsupported = { render: () => <Story {...base} state="unsupported" /> };
export const LoadError = { render: () => <Story {...base} state="error" /> };
export const PartialCoverage = { render: () => <Story {...base} {...linked} state="ready" data={partial} /> };
export const WorkspaceScoped = {
  render: () => <Story {...base} {...linked} workspaceScoped state="ready" data={scoped} />,
};
export const EmptyWithOrgChart = { render: () => <Story {...base} {...linked} state="ready" data={empty} /> };
export const EmptyWithoutOrgChart = {
  render: () => <Story {...base} onCreateAssistant={noop} state="ready" data={empty} />,
};
export const Populated = { render: () => <Story {...base} {...linked} state="ready" data={populated} /> };
export const PopulatedWithoutOrgChart = {
  render: () => <Story {...base} onOpenSession={noop} onOpenWorkspace={noop} state="ready" data={populated} />,
};

export const LoadingDark = { render: () => <Story dark {...base} state="loading" /> };
export const UnsupportedDark = { render: () => <Story dark {...base} state="unsupported" /> };
export const LoadErrorDark = { render: () => <Story dark {...base} state="error" /> };
export const PartialCoverageDark = { render: () => <Story dark {...base} {...linked} state="ready" data={partial} /> };
export const WorkspaceScopedDark = {
  render: () => <Story dark {...base} {...linked} workspaceScoped state="ready" data={scoped} />,
};
export const EmptyWithOrgChartDark = { render: () => <Story dark {...base} {...linked} state="ready" data={empty} /> };
export const EmptyWithoutOrgChartDark = {
  render: () => <Story dark {...base} onCreateAssistant={noop} state="ready" data={empty} />,
};
export const PopulatedDark = { render: () => <Story dark {...base} {...linked} state="ready" data={populated} /> };
export const PopulatedWithoutOrgChartDark = {
  render: () => <Story dark {...base} onOpenSession={noop} onOpenWorkspace={noop} state="ready" data={populated} />,
};
