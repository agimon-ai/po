import { Button } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { PhoneFrame } from './designFrame';
import { SessionSharingView } from './SessionSharingView';

type State = 'ready' | 'empty' | 'loading' | 'saving' | 'failure' | 'viewer' | 'inherited';
type Permission = 'view' | 'interact' | 'none';
const teammates = [
  { id: 'ari', name: 'Ari Patel', email: 'ari@example.com' },
  { id: 'jules', name: 'Jules Nguyen', email: 'jules@example.com' },
  { id: 'mina', name: 'Mina Ali', email: 'mina@example.com' },
];

/** Mirrors Web/Sessions/SessionSharing. Draft controls only; no request or simulated server runs. */
function SharingTarget({
  state = 'ready',
  team = false,
  dark = false,
}: {
  state?: State;
  team?: boolean;
  dark?: boolean;
}) {
  const [open, setOpen] = useState(true);
  const [visibility, setVisibility] = useState<'team' | 'private'>(team ? 'team' : 'private');
  const [grants, setGrants] = useState<Record<string, Permission>>({ ari: 'view', jules: 'interact' });
  return (
    <PhoneFrame scheme={dark ? 'dark' : 'light'}>
      <View style={styles.screen}>
        <Button onPress={() => setOpen(true)}>Share session</Button>
        <SessionSharingView
          open={open}
          state={state}
          visibility={visibility}
          grants={grants}
          teammates={state === 'empty' ? [] : teammates}
          owner={{
            name: `Maya Chen${state === 'viewer' || state === 'inherited' ? '' : ' (you)'}`,
            email: 'maya@example.com',
          }}
          description="Website refresh · Studio Mac"
          teamName="Studio Team"
          inheritedName="Website refresh"
          canSave
          error={
            state === 'failure' ? 'Could not confirm these changes. Your edits are still here. Try again.' : undefined
          }
          onVisibility={setVisibility}
          onGrant={(id, permission) => setGrants((current) => ({ ...current, [id]: permission }))}
          onSave={() => {}}
          onClose={() => setOpen(false)}
        />
      </View>
    </PhoneFrame>
  );
}
const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg, padding: theme.spacing(5) },
}));

const meta = {
  title: 'Native/Design/Session sharing',
  component: SharingTarget,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = { render: () => <SharingTarget /> };
export const TeamCanView = { render: () => <SharingTarget team /> };
export const Dark = { render: () => <SharingTarget dark /> };
export const Loading = { render: () => <SharingTarget state="loading" /> };
export const Saving = { render: () => <SharingTarget state="saving" /> };
export const Failure = { render: () => <SharingTarget state="failure" /> };
export const NoTeammates = { render: () => <SharingTarget state="empty" /> };
export const ViewOnly = { render: () => <SharingTarget state="viewer" /> };
export const Inherited = { render: () => <SharingTarget state="inherited" /> };
