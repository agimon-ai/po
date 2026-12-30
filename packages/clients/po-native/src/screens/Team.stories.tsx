import { PhoneFrame } from './designFrame';
import { TeamView, type TeamInvite, type TeamPerson, type TeamRole, type TeamViewProps } from './TeamView';

export const teamMeta = { title: 'Native/Design/Team', tags: ['style-system', 'mockup', 'native'] };
export default teamMeta;

// One Team throughout, seen by its owner Alex or its member Sam.
const people = (you: string): TeamPerson[] => [
  { id: 'alex', name: 'Alex Chen', email: 'alex@riverside.studio', role: 'owner', you: you === 'alex' },
  { id: 'priya', name: 'Priya Nair', email: 'priya@riverside.studio', role: 'admin', you: you === 'priya' },
  { id: 'sam', name: 'Sam Okafor', email: 'sam@riverside.studio', role: 'member', you: you === 'sam' },
];
const invites: TeamInvite[] = [{ id: 'jo', email: 'jo@riverside.studio', role: 'member', expires: '21 Nov' }];
const noop = () => undefined;

function Target({
  role = 'owner',
  dark = false,
  ...overrides
}: Partial<TeamViewProps> & { role?: TeamRole; dark?: boolean }) {
  return (
    <PhoneFrame scheme={dark ? 'dark' : 'light'}>
      <TeamView
        name="Riverside Studio"
        role={role}
        people={people(role === 'owner' ? 'alex' : 'sam')}
        invites={invites}
        status="ready"
        onRetry={noop}
        onRename={noop}
        onLeave={noop}
        onDelete={noop}
        onRole={noop}
        onRemove={noop}
        onInvite={noop}
        onCancelInvite={noop}
        {...overrides}
      />
    </PhoneFrame>
  );
}

export const Playground = { render: () => <Target /> };
export const AsMember = { render: () => <Target role="member" /> };
export const Invite = { render: () => <Target initial={{ sheet: 'invite', inviteEmail: 'jo@riverside.studio' }} /> };
export const InviteSent = {
  render: () => <Target notice="Invitation sent to jo@riverside.studio. It expires in 7 days." />,
};
export const Rename = { render: () => <Target initial={{ sheet: 'rename' }} /> };
export const DeleteConfirm = { render: () => <Target initial={{ sheet: 'delete', deleteTyped: 'Riverside' }} /> };
export const LeaveConfirm = { render: () => <Target role="member" initial={{ sheet: 'leave' }} /> };
export const Loading = { render: () => <Target status="loading" /> };
export const Failure = {
  render: () => <Target status="error" error="Your connection may have dropped. Nothing changed." />,
};
export const Dark = { render: () => <Target dark /> };
