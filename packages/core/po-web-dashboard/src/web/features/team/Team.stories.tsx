import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { Badge, Button, Panel } from '@agimon-ai/po-web-components';
import { type CSSProperties, useState } from 'react';

import {
  TeamView,
  type TeamInvite,
  type TeamPerson,
  type TeamRole,
  type TeamSection,
  type TeamViewProps,
} from './TeamView';

const meta = { title: 'Web/Team', tags: ['style-system', 'mockup'] };
export default meta;

// One Team throughout, seen by its owner Alex or its member Sam.
const people = (you: string): TeamPerson[] => [
  { id: 'alex', name: 'Alex Chen', email: 'alex@riverside.studio', role: 'owner', you: you === 'alex' },
  { id: 'priya', name: 'Priya Nair', email: 'priya@riverside.studio', role: 'admin', you: you === 'priya' },
  { id: 'sam', name: 'Sam Okafor', email: 'sam@riverside.studio', role: 'member', you: you === 'sam' },
];
const invites: TeamInvite[] = [{ id: 'jo', email: 'jo@riverside.studio', role: 'member', expires: '21 Nov' }];

function Target({
  section = 'overview',
  role = 'owner',
  dark = false,
  ...overrides
}: Partial<TeamViewProps> & { section?: TeamSection; role?: TeamRole; dark?: boolean }) {
  return (
    <div
      style={themeCssVariables(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!) as CSSProperties}
      className="min-h-screen w-screen bg-po-bg text-po-text font-sans"
    >
      <TeamView
        section={section}
        href={(target) => `#${target}`}
        name="Riverside Studio"
        role={role}
        people={people(role === 'owner' ? 'alex' : 'sam')}
        invites={invites}
        status="ready"
        onRename={() => undefined}
        onLeave={() => undefined}
        onDelete={() => undefined}
        onRole={() => undefined}
        onRemove={() => undefined}
        onInvite={() => undefined}
        onCancelInvite={() => undefined}
        {...overrides}
      />
    </div>
  );
}

export const Playground = { render: () => <Target /> };
export const OverviewMember = { render: () => <Target role="member" /> };
export const Rename = { render: () => <Target initial={{ renaming: true }} /> };
export const DeleteConfirm = { render: () => <Target initial={{ dialog: 'delete', deleteTyped: 'Riverside' }} /> };
export const LeaveConfirm = { render: () => <Target role="member" initial={{ dialog: 'leave' }} /> };
export const Members = { render: () => <Target section="members" /> };
export const MembersAsMember = { render: () => <Target section="members" role="member" /> };
export const Invitations = {
  render: () => <Target section="invitations" notice="Invitation sent to jo@riverside.studio. It expires in 7 days." />,
};
export const InvitationsTyping = {
  render: () => <Target section="invitations" initial={{ inviteEmail: 'jo@river' }} />,
};
export const InvitationsEmpty = { render: () => <Target section="invitations" invites={[]} /> };
export const InvitationsAsMember = { render: () => <Target section="invitations" role="member" /> };
export const Loading = { render: () => <Target status="loading" /> };
export const Failure = {
  render: () => (
    <Target
      status="error"
      error="Po could not load your team. Your connection may have dropped."
      onRetry={() => undefined}
    />
  ),
};
export const ChangeFailed = {
  render: () => <Target section="members" error="Sam could not be removed. Nothing changed. Try again." />,
};
export const MembersDark = { render: () => <Target section="members" dark /> };

const roster = [
  { name: 'Alex Chen', title: 'Product lead', role: 'Owner', active: 4, shared: 2 },
  { name: 'Priya Nair', title: 'Design engineer', role: 'Admin', active: 3, shared: 1 },
  { name: 'Sam Okafor', title: 'Researcher', role: 'Member', active: 1, shared: 0 },
];
const sessions = ['Launch checklist', 'Release notes', 'Pricing review', 'Customer interviews'];
function ActivityRoster({ empty = false }: { empty?: boolean }) {
  const [filter, setFilter] = useState<{ person: (typeof roster)[number]; node: boolean } | null>(
    empty ? { person: roster[2]!, node: true } : null,
  );
  const [opened, setOpened] = useState('');
  if (filter) {
    const { person, node } = filter;
    const count = node ? person.shared : person.active;
    return (
      <>
        <Button
          variant="ghost"
          className="min-h-11"
          onClick={() => {
            setFilter(null);
            setOpened('');
          }}
        >
          ← Back to roster
        </Button>
        <h1 className="text-xl font-semibold text-po-hi">{node ? 'Mini Studio' : 'Acme Cloud'}</h1>
        <div className="flex flex-wrap bg-po-rail rounded-lg">
          <aside className="grid flex-1 content-start gap-2 p-4">
            <Badge>{person.name}</Badge>
            <p>
              {count} {node ? 'shared' : 'active'} sessions
            </p>
            {sessions.slice(0, count).map((name) => (
              <Button
                key={name}
                className="min-h-12 justify-start"
                variant="ghost"
                aria-pressed={opened === name}
                onClick={() => setOpened(name)}
              >
                {name}
              </Button>
            ))}
          </aside>
          <Panel className="flex-1 p-5">
            <h2 className="font-semibold text-po-hi">
              {opened || (count ? 'Choose a session' : 'No shared sessions')}
            </h2>
            <p className="text-po-dim">
              {opened
                ? 'Priya Nair · Updated the launch plan.'
                : count
                  ? 'Only matching sessions appear here.'
                  : 'No sessions on Mini Studio are shared with ' + person.name + '. Filtering does not change access.'}
            </p>
          </Panel>
        </div>
      </>
    );
  }
  return (
    <>
      <p className="text-po-dim">Acme / Team</p>
      <h1 className="text-xl font-semibold text-po-hi">Members</h1>
      <p>
        All 12 members can see Acme Cloud sessions. Activity shows participation. Mini Studio counts only sessions
        shared with each person.
      </p>
      <Panel className="divide-y divide-po-border-soft">
        {roster.map((person) => (
          <section key={person.name} className="flex flex-wrap items-center gap-3 p-4">
            <div className="grow">
              <h2 className="font-semibold text-po-hi">
                {person.name} <Badge>{person.role}</Badge>
              </h2>
              <p className="text-po-dim">{person.title}</p>
            </div>
            <Button variant="outline" className="min-h-11" onClick={() => setFilter({ person, node: false })}>
              Acme Cloud: {person.active} active
            </Button>
            <Button variant="outline" className="min-h-11" onClick={() => setFilter({ person, node: true })}>
              Mini Studio: {person.shared} shared
            </Button>
          </section>
        ))}
      </Panel>
      <p className="text-po-dim">Showing 3 of 12 members · Select a count to filter sessions.</p>
    </>
  );
}
function candidate(content: import('react').ReactNode, dark = false) {
  return (
    <main
      data-theme={dark ? 'dark' : 'light'}
      style={themeCssVariables(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!) as CSSProperties}
      className="min-h-screen w-screen bg-po-bg p-6 text-base text-po-text"
    >
      <div className="mx-auto grid max-w-3xl gap-4">{content}</div>
    </main>
  );
}
export const MembersWithHostActivityCounts = { render: () => candidate(<ActivityRoster />, false) };
export const MembersWithHostActivityCountsDark = { render: () => candidate(<ActivityRoster />, true) };
export const MembersNodeFilterEmpty = { render: () => candidate(<ActivityRoster empty />, false) };
export const MembersNodeFilterEmptyDark = { render: () => candidate(<ActivityRoster empty />, true) };
