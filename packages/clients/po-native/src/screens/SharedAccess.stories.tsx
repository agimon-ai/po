import type { CloudHostRecord } from '../services/cloudHosts';
import { PhoneFrame } from './designFrame';
import { ConnectionEnded, HostPickerView, SelectedSessionsView } from './ScopedAccess';
import { InvitationView, StartScreen, TeamScreen } from './SharedAccount';

const meta = { title: 'Native/Design/Shared access', tags: ['style-system', 'native', 'mockup'] };
export default meta;
const noop = () => undefined;
const target = (content: React.ReactNode, dark = false) => ({
  render: () => (
    <PhoneFrame scheme={dark ? 'dark' : 'light'} width={dark ? 340 : 366}>
      {content}
    </PhoneFrame>
  ),
});
const session = {
  userId: 'alex',
  email: 'alex@example.com',
  name: 'Alex',
  org: null,
  orgName: null,
  role: null,
  needsOrg: 'create' as const,
  orgs: [],
};
const teamProps = { name: 'Studio', busy: false, onName: noop, onAction: noop, onInvite: noop };
export const M02Start = target(<StartScreen onAction={noop} />);
export const M03Create = target(<TeamScreen {...teamProps} session={session} />);
export const M04Invite = target(
  <InvitationView
    busy={false}
    act={noop}
    onRetry={noop}
    preview={{ status: 'pending', team: 'Studio', email: session.email, role: 'member' }}
  />,
);
export const M04Expired = target(
  <InvitationView busy={false} act={noop} onRetry={noop} preview={{ status: 'expired' }} />,
  true,
);
export const M05Teams = target(
  <TeamScreen
    {...teamProps}
    session={{
      ...session,
      needsOrg: 'choose',
      orgs: [
        { org: 'studio', name: 'Studio', role: 'owner' },
        { org: 'northstar', name: 'Northstar', role: 'member' },
      ],
    }}
  />,
);
const cloud: CloudHostRecord = {
  kind: 'cloud',
  id: 'cloud',
  origin: 'https://cloud.example',
  person: { issuer: 'https://cloud.example', subject: 'alex' },
  networkId: 'studio',
  label: 'Studio',
};
function computer(label: string, state: NonNullable<CloudHostRecord['computer']>['state']): CloudHostRecord {
  return {
    ...cloud,
    id: label,
    label,
    computer: {
      hostId: label,
      generation: 1,
      state,
      protocolVersion: 1,
      grantEpoch: '1',
      publicKey: 'fixture',
      authorizedCount: 21,
    },
  };
}
const hosts = [
  computer('Studio Mac', 'online'),
  computer('Laptop', 'offline'),
  computer('Home Mac', 'linked_off'),
  computer('Office Mac', 'host_stopped'),
  computer('Mac mini', 'incompatible'),
];
export const P18Hosts = target(
  <HostPickerView cloud={cloud} team={cloud.label} hosts={hosts} choose={noop} onRetry={noop} />,
);
const selected = {
  label: 'Studio Mac',
  onOpen: noop,
  onPermissions: noop,
  onDisconnect: async () => true,
  rights: { view: true as const, send: true, start: false, reviewApprovals: false },
  groups: [
    {
      id: 'launch',
      name: 'Launch',
      count: 7,
      sessions: [
        { id: 'a', title: 'Launch checklist', review: true },
        { id: 'b', title: 'Release notes', review: false },
      ],
    },
    {
      id: 'engineering',
      name: 'Engineering',
      count: 14,
      sessions: [
        { id: 'c', title: 'Build checks', review: false },
        { id: 'd', title: 'Fix sign-in', review: false },
      ],
    },
  ],
};
export const P19Sessions = target(<SelectedSessionsView {...selected} permissions={false} />);
export const P19Empty = target(<SelectedSessionsView {...selected} groups={[]} permissions={false} />, true);
export const P20Permissions = target(<SelectedSessionsView {...selected} permissions />, true);
export const P22Ended = target(<ConnectionEnded onChoose={noop} />, true);
