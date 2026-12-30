import { StoryFrame, storyTheme } from '@agimon-ai/po-web-dashboard/testing';

import type { CloudPageState } from '../lib/cloudPageStore';
import { CloudPage, CloudAudienceForm, CloudRecovery } from './CloudPage.tsx';

const meta = { title: 'Web/Components/CloudPage', component: CloudPage, tags: ['style-system', 'mockup'] };
export default meta;

const HOST = '00000000-0000-4000-8000-0000000c10d0';
const noop = (): void => undefined;
const actions = {
  onRecover: noop,
  onBack: noop,
  onSignIn: noop,
  onReopen: noop,
  onCancelSignIn: noop,
  onRetryStatus: noop,
  onRetryList: noop,
  onSignOut: noop,
  onCreateSession: noop,
  onOpenSession: noop,
  onDeleteSession: noop,
};

function session(id: string, name: string, workspaceId: string, phase: 'idle' | 'turn', everPrompted: boolean) {
  return {
    id: `${HOST}/${id}`,
    workspaceId: `${HOST}/${workspaceId}`,
    name,
    cwd: '/workspace',
    createdAt: '2026-01-01T09:00:00.000Z',
    updatedAt: '2026-01-01T09:00:00.000Z',
    phase,
    phaseSince: '2026-01-01T09:00:00.000Z',
    attach: 'attached' as const,
    pendingMessageCount: 0,
    everPrompted,
    awaitingInput: false,
    backgroundWorkActive: false,
  };
}

const signedIn: CloudPageState = {
  phase: 'signedIn',
  account: { signedIn: true, email: 'mai@example.com', org: 'org_1' },
  busy: false,
  statusFailed: false,
  unverified: false,
  rechecking: false,
  cancelling: false,
  reopening: false,
  listFailed: false,
  recheckAfterWait: false,
  reachability: 'ready',
  listed: true,
  snapshot: {
    workspaces: [
      { id: `${HOST}/personal`, root: '/personal', name: 'Personal' },
      { id: `${HOST}/travel`, root: '/travel', name: 'Travel plans' },
    ],
    sessions: [
      session('s1', 'Plan a quiet weekend', 'personal', 'idle', true),
      session('s2', 'Draft the newsletter', 'personal', 'idle', false),
    ],
  },
};

function preview(state: CloudPageState) {
  return (
    <StoryFrame className="h-screen w-screen bg-po-bg">
      <CloudPage state={state} {...actions} />
    </StoryFrame>
  );
}

/** Signed in: the org's workspaces with their sessions, each row opening in the cockpit, with its delete action. */
export const Playground = { render: () => preview(signedIn) };
/** Signed out: the sign-in card is the whole page. */
export const SignedOut = {
  render: () => preview({ ...signedIn, phase: 'signedOut', account: undefined, listed: false }),
};
export const Empty = { render: () => preview({ ...signedIn, snapshot: { workspaces: [], sessions: [] } }) };
export const Loading = { render: () => preview({ ...signedIn, listed: false }) };
/** The first list failed: nothing to show yet, so the page offers a retry. */
export const ListFailed = { render: () => preview({ ...signedIn, listed: false, listFailed: true }) };
/** A later list failed: the last list stays with a quiet note. */
export const StaleList = { render: () => preview({ ...signedIn, listFailed: true, reachability: 'unavailable' }) };
/** Desktop could not confirm the account: the last list stays, changes are refused until a recheck. */
export const Unverified = { render: () => preview({ ...signedIn, unverified: true }) };
/** Desktop could not confirm the account before any list: a recheck is the only action. */
export const UnverifiedNoList = { render: () => preview({ ...signedIn, unverified: true, listed: false }) };
export const Checking = { render: () => preview({ ...signedIn, phase: 'checking', listed: false }) };
export const Waiting = {
  render: () =>
    preview({
      ...signedIn,
      phase: 'waiting',
      account: undefined,
      listed: false,
      pending: { code: 'WDJB-MJHT', url: 'https://po.example.test/api/owner/device?user_code=WDJBMJHT' },
    }),
};
/** An account-only sign-in server: signed in with Po, no cloud sessions to list. */
export const AccountOnly = {
  render: () =>
    preview({
      ...signedIn,
      account: { signedIn: true, email: 'mai@example.com', cloud: false },
      reachability: undefined,
    }),
};
export const ActionError = {
  render: () =>
    preview({ ...signedIn, actionError: { scope: 'list', message: "Po couldn't delete Plan a quiet weekend." } }),
};
/** Sign out failed: the account line keeps the alert and the list stays. */
export const SignOutFailed = {
  render: () => preview({ ...signedIn, actionError: { scope: 'account', message: "Po couldn't sign you out." } }),
};
/** A created session not yet listed: the page says it opens once Po Cloud lists it. */
export const CreateListed = {
  render: () => preview({ ...signedIn, openWhenListed: { sessionId: `${HOST}/s3`, visit: 1 } }),
};
/** Desktop's account line names the team this device signed in to. */
export const TeamLine = {
  render: () =>
    preview({ ...signedIn, account: { signedIn: true, email: 'mai@example.com', org: 'org_1', team: 'Ngo family' } }),
};

export const CloudCreateAudiencePreview = {
  render: () => (
    <StoryFrame className="h-screen w-screen bg-po-bg">
      <CloudAudienceForm
        state={{
          ...signedIn,
          account: { signedIn: true, team: 'Acme Cloud' },
          snapshot: { workspaces: [{ name: 'Launch', root: '/launch', id: 'launch' }], sessions: [] },
          preview: {
            workspaceId: 'launch',
            team: { name: 'Acme Cloud', memberCount: 12 },
            choice: undefined,
            profiles: [
              { name: 'maya', displayName: 'Maya' },
              { name: 'org:reviewer', displayName: 'Reviewer' },
            ],
            expectedAudience: 'org',
            expectedProfile: { scope: 'org', id: 'reviewer', version: 3 },
          },
        }}
        owner={{ previewSession: async () => undefined, acceptPreview: noop, createSession: async () => undefined }}
      />
    </StoryFrame>
  ),
};

function ProposedRecovery({
  reason,
  hasTeams = true,
}: {
  reason: 'session_expired' | 'access_revoked' | 'identity_changed';
  hasTeams?: boolean;
}) {
  return (
    <StoryFrame className="flex min-h-screen items-start justify-center bg-po-bg p-6 pt-16">
      <CloudRecovery
        reason={reason}
        busy={false}
        onSignIn={noop}
        onRecover={noop}
        recovery={{
          email: 'mai@example.com',
          orgs: hasTeams
            ? [
                { name: 'Personal', org: 'personal' },
                { name: 'Travel plans', org: 'travel' },
              ]
            : [],
        }}
      />
    </StoryFrame>
  );
}
function cached(offline: boolean) {
  return preview({
    ...signedIn,
    unverified: true,
    account: { ...signedIn.account, signedIn: true, verification: offline ? 'offline' : 'service_unavailable' },
  });
}
export const ProposedOffline = { render: () => cached(true) };
export const ProposedUnavailable = { render: () => cached(false) };
export const ProposedExpired = { render: () => <ProposedRecovery reason="session_expired" /> };
export const ProposedRevoked = { render: () => <ProposedRecovery reason="access_revoked" /> };
export const ProposedNoTeams = { render: () => <ProposedRecovery reason="access_revoked" hasTeams={false} /> };
export const ProposedIdentityChanged = { render: () => <ProposedRecovery reason="identity_changed" /> };

export const ProposedExpiredDark = { render: () => <div style={storyTheme('dark')}>{ProposedExpired.render()}</div> };
export const ProposedRevokedDark = { render: () => <div style={storyTheme('dark')}>{ProposedRevoked.render()}</div> };
