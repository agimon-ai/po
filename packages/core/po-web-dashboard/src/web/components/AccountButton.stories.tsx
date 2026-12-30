import { type ReactNode, useLayoutEffect } from 'react';

import { AccountButton, type AccountSummary } from './AccountButton.tsx';
import { StoryFrame, storyTheme } from './Story.fixture.tsx';

const mai: AccountSummary = { name: 'Mai', email: 'mai@example.com', cloud: 'ready' };
const noop = (): void => undefined;

/** The foot of a rail, where every template places the account slot. */
function RailFoot({
  children,
  compact = false,
  dark = false,
}: {
  children: ReactNode;
  compact?: boolean;
  dark?: boolean;
}) {
  // The account card opens in a portal outside this frame, so the dark theme goes on the document.
  useLayoutEffect(() => {
    if (!dark) return;
    for (const [name, value] of Object.entries(storyTheme('dark')))
      document.documentElement.style.setProperty(name, String(value));
  }, [dark]);
  return (
    <StoryFrame className="flex min-h-screen bg-po-bg">
      <aside
        data-po-region="rail"
        className={`flex min-h-screen flex-col justify-end border-r border-po-border-soft bg-po-rail p-2 ${compact ? 'w-12 items-center' : 'w-60'}`}
      >
        {children}
      </aside>
    </StoryFrame>
  );
}

const meta = { title: 'Web/Account/AccountButton', component: AccountButton, tags: ['style-system', 'mockup'] };
export default meta;

/** Signed out: one quiet row, never a banner. */
export const Playground = {
  render: () => (
    <RailFoot>
      <AccountButton onSignIn={noop} onOpenSettings={noop} onSignOut={noop} />
    </RailFoot>
  ),
};

export const SignedOutCompact = {
  render: () => (
    <RailFoot compact>
      <AccountButton compact onSignIn={noop} onOpenSettings={noop} onSignOut={noop} />
    </RailFoot>
  ),
};

export const SignedIn = {
  render: () => (
    <RailFoot>
      <AccountButton account={mai} onSignIn={noop} onOpenSettings={noop} onSignOut={noop} />
    </RailFoot>
  ),
};

/** The card the person's initial opens. */
export const SignedInOpen = {
  render: () => (
    <RailFoot>
      <AccountButton account={mai} defaultOpen onSignIn={noop} onOpenSettings={noop} onSignOut={noop} />
    </RailFoot>
  ),
};

/** Signed in, but Po Cloud does not answer: said plainly, without alarm. */
export const CloudUnavailable = {
  render: () => (
    <RailFoot>
      <AccountButton
        account={{ ...mai, cloud: 'unavailable' }}
        defaultOpen
        onSignIn={noop}
        onOpenSettings={noop}
        onSignOut={noop}
      />
    </RailFoot>
  ),
};

/** An account-only sign-in server: the card has no Po Cloud line. */
export const AccountOnly = {
  render: () => (
    <RailFoot>
      <AccountButton
        account={{ name: 'Mai', email: 'mai@example.com' }}
        defaultOpen
        onSignIn={noop}
        onOpenSettings={noop}
        onSignOut={noop}
      />
    </RailFoot>
  ),
};
export const SignedInCompact = {
  render: () => (
    <RailFoot compact>
      <AccountButton account={mai} compact onSignIn={noop} onOpenSettings={noop} onSignOut={noop} />
    </RailFoot>
  ),
};

export const SignedOutDark = {
  render: () => (
    <RailFoot dark>
      <AccountButton onSignIn={noop} onOpenSettings={noop} onSignOut={noop} />
    </RailFoot>
  ),
};

export const SignedInOpenDark = {
  render: () => (
    <RailFoot dark>
      <AccountButton account={mai} defaultOpen onSignIn={noop} onOpenSettings={noop} onSignOut={noop} />
    </RailFoot>
  ),
};
