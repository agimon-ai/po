import { useState, type ReactNode } from 'react';

import {
  AccountStart,
  AccountMenu,
  AccountTrigger,
  AccessCard,
  SwitchTeam as SwitchView,
  type Access,
} from './AccountJourney';
import { storyTheme } from './Story.fixture.tsx';

export default { title: 'Web/Account/AccountJourney', tags: ['style-system', 'mockup'] };

function Frame({ children, dark = true }: { children: ReactNode; dark?: boolean }) {
  return (
    <div style={storyTheme(dark ? 'dark' : 'light')} className="min-h-screen bg-po-bg text-base text-po-text">
      {children}
    </div>
  );
}

const team = { name: 'Acme Cloud', org: 'acme', role: 'Member' };
const other = { name: 'Riverside Studio', org: 'riverside', role: 'Owner' };
const identity = { name: 'Alex Chen', email: 'alex@example.com', team, teams: [team, other] };
const noop = () => undefined;
export const Playground = {
  render: () => (
    <Frame>
      <AccountStart step="welcome" local={noop} signIn={noop} />
    </Frame>
  ),
};
export const NoTeam = {
  render: () => (
    <Frame>
      <AccountStart step="create" email={identity.email} create={noop} openInvitation={noop} initial={team.name} />
    </Frame>
  ),
};
function Invitation({ state }: { state: 'ready' | 'wrong' | 'expired' | 'used' }) {
  return (
    <Frame>
      {state === 'expired' || state === 'used' ? (
        <AccountStart step={state} />
      ) : (
        <AccountStart
          step={state}
          team={team.name}
          email={identity.email}
          current="sam@example.com"
          role={team.role}
          switchAccount={noop}
          accept={noop}
          decline={noop}
        />
      )}
    </Frame>
  );
}
export const InvitedMember = { render: () => <Invitation state="ready" /> };
export const WrongAccount = { render: () => <Invitation state="wrong" /> };
export const Expired = { render: () => <Invitation state="expired" /> };
export const AlreadyUsed = { render: () => <Invitation state="used" /> };
export const SeveralMemberships = {
  render: () => (
    <Frame>
      <AccountStart step="choose" {...identity} choose={noop} />
    </Frame>
  ),
};
function SwitchTeam({
  state,
  cancel = noop,
  access = 'on',
}: {
  state: 'confirm' | 'waiting' | 'failed';
  cancel?: () => void;
  access?: Access;
}) {
  return (
    <SwitchView source={team.name} target={other.name} state={state} access={access} cancel={cancel} confirm={noop} />
  );
}
function Home({
  access,
  compact = false,
  bar = false,
  dark = true,
}: {
  access: Access;
  compact?: boolean;
  bar?: boolean;
  dark?: boolean;
}) {
  const [open, setOpen] = useState(true);
  const [switching, setSwitching] = useState(false);
  const account = { ...identity, access, count: 21 };
  return (
    <Frame dark={dark}>
      {switching ? (
        <SwitchTeam state="confirm" access={access} cancel={() => setSwitching(false)} />
      ) : (
        <div className={bar ? 'flex flex-col' : 'flex min-h-screen'}>
          <nav className="relative bg-po-rail p-2">
            <AccountTrigger account={account} compact={compact} open={open} onClick={() => setOpen(!open)} />
            {open && (
              <div className="absolute left-2 z-10">
                <AccountMenu account={account} choose={() => setSwitching(true)} remote={noop} settings={noop} />
              </div>
            )}
          </nav>
          <main className="min-w-0 flex-1 p-4">
            <h1 className="text-xl font-semibold text-po-hi">Home</h1>
            <AccessCard account={account} open={noop} />
          </main>
        </div>
      )}
    </Frame>
  );
}
export const ElegantOff = { render: () => <Home access="off" /> };
export const ElegantOn = { render: () => <Home access="on" /> };
export const AdvancedCompactOff = { render: () => <Home access="off" compact dark={false} /> };
export const AdvancedCompactOn = { render: () => <Home access="on" compact dark={false} /> };
export const DesktopOff = { render: () => <Home access="off" bar /> };
export const DesktopOn = { render: () => <Home access="on" bar /> };
export const Unlinked = { render: () => <Home access="unlinked" /> };
export const SwitchTeams = {
  render: () => (
    <Frame>
      <SwitchTeam state="confirm" />
    </Frame>
  ),
};
export const StopPending = {
  render: () => (
    <Frame>
      <SwitchTeam state="waiting" />
    </Frame>
  ),
};
export const StopFailed = {
  render: () => (
    <Frame>
      <SwitchTeam state="failed" />
    </Frame>
  ),
};
