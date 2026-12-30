import type { FederationProvider } from '@agimon-ai/po-core';
import { Button } from '@agimon-ai/po-native-components';
import { ScrollView } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { PhoneFrame } from './designFrame';
import { ProviderApproval, WorkspaceProvidersView, type ProviderCandidate } from './WorkspaceProviders';

const meta = { title: 'Native/Design/Workspace providers', tags: ['style-system', 'mockup', 'native'] };
export default meta;
const noop = () => undefined;
const candidate: ProviderCandidate = {
  hostId: 'studio',
  packageName: 'po-calendar',
  operations: ['list', 'get', 'history', 'create', 'update', 'action', 'fire'],
};
// Maximum allowlist size, so the smallest approval render exercises a genuinely scrolling body.
const longCandidate: ProviderCandidate = {
  ...candidate,
  operations: [
    'list',
    'get',
    'history',
    ...Array.from({ length: 61 }, (_, index) => `workspace-operation-${String(index + 1).padStart(2, '0')}`),
  ],
};
const providers: FederationProvider[] = [
  {
    hostId: 'home',
    packageName: 'po-notes',
    version: '1.0.0',
    provenance: 'local',
    status: 'available',
    operations: [],
  },
  {
    hostId: 'desk',
    packageName: 'po-calendar',
    version: '1.0.0',
    provenance: 'own',
    status: 'available',
    operations: [],
  },
  {
    hostId: 'team',
    packageName: 'po-reminders',
    version: '1.0.0',
    provenance: 'consented',
    status: 'unavailable',
    reason: 'manifest-expired',
    operations: [],
  },
];
function Target({
  scheme = 'light',
  approval = false,
  empty = false,
  loading = false,
  error,
  notice,
}: {
  scheme?: 'light' | 'dark';
  approval?: boolean;
  empty?: boolean;
  loading?: boolean;
  error?: string;
  notice?: string;
}) {
  return (
    <PhoneFrame scheme={scheme} width={402} height={852}>
      <ScrollView style={styles.screen}>
        {approval ? (
          <>
            <ProviderApproval candidate={longCandidate} hostName="Sam’s studio" error={error} />
            <Button variant="primary" onPress={noop}>
              Approve provider
            </Button>
          </>
        ) : (
          <WorkspaceProvidersView
            providers={empty ? [] : providers}
            candidates={empty ? [] : [candidate]}
            hostNames={{ desk: 'My desk', team: 'Team studio', studio: 'Sam’s studio' }}
            loading={loading}
            error={error}
            notice={notice}
            onRefresh={noop}
            onSelect={noop}
            onApprove={noop}
            onRevoke={noop}
          />
        )}
      </ScrollView>
    </PhoneFrame>
  );
}
const styles = StyleSheet.create((theme) => ({ screen: { backgroundColor: theme.colors.bg } }));
export const Playground = { render: () => <Target /> };
export const Dark = { render: () => <Target scheme="dark" /> };
export const Approval = { render: () => <Target approval /> };
export const ApprovalDark = { render: () => <Target approval scheme="dark" /> };
export const Empty = { render: () => <Target empty /> };
export const Loading = { render: () => <Target empty loading /> };
export const Error = {
  render: () => <Target empty error="Capabilities could not be checked. Try again when your hub is connected." />,
};
export const SignIn = {
  render: () => <Target empty notice="Sign in to manage providers from another person’s hub." />,
};
