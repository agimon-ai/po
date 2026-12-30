import { StoryFrame, storyTheme } from '@agimon-ai/po-web-dashboard/testing';

import { CloudSignInCard } from './CloudSignInCard.tsx';

const meta = { title: 'Web/Components/CloudSignInCard', component: CloudSignInCard, tags: ['style-system', 'mockup'] };
export default meta;

const noop = (): void => undefined;
const actions = { onSignIn: noop, onReopen: noop, onCancel: noop, onRetryStatus: noop };
const pending = {
  code: 'WDJB-MJHT',
  url: 'https://po.example.test/api/owner/device?user_code=WDJBMJHT',
  expiresAt: Date.UTC(2026, 0, 1, 10, 30),
};

function preview(props: Partial<Parameters<typeof CloudSignInCard>[0]>) {
  return (
    <StoryFrame className="flex min-h-screen items-start justify-center bg-po-bg p-6 pt-16">
      <CloudSignInCard starting={false} now={pending.expiresAt - 272000} {...actions} {...props} />
    </StoryFrame>
  );
}

/** Signed out: one Sign in with Po button. */
export const Playground = { render: () => preview({}) };
/** The browser holds the sign-in: the code to match, reopen and cancel. */
export const Waiting = { render: () => preview({ pending }) };
/** A denied, expired or failed sign-in stays calm: the card says what happened and offers a retry. */
export const Denied = { render: () => preview({ signInError: 'denied' }) };
export const Expired = { render: () => preview({ signInError: 'expired' }) };
export const NoTeam = { render: () => preview({ signInError: 'noTeam' }) };
export const NotConfigured = { render: () => preview({ signInError: 'notConfigured' }) };
export const Failed = { render: () => preview({ signInError: 'failed' }) };
/** Desktop could not report the account: retry the read, sign-in stays available. */
export const StatusFailed = { render: () => preview({ statusFailed: true }) };
export const Starting = { render: () => preview({ starting: true }) };
/** The browser did not open; the code stays so the person can open the link by hand. */
export const BrowserFailed = { render: () => preview({ pending, cardError: 'browser' }) };
export const CancelFailed = { render: () => preview({ pending, cardError: 'cancel' }) };
export const Cancelling = { render: () => preview({ pending, cancelling: true }) };

export const ProposedStart = { render: () => preview({}) };
export const ProposedOpened = { render: () => preview({ pending }) };
export const ProposedFailed = { render: () => preview({ pending, cardError: 'browser' }) };
export const ProposedFallback = { render: () => preview({ artwork: false }) };
export const ProposedStartDark = { render: () => <div style={storyTheme('dark')}>{ProposedStart.render()}</div> };
