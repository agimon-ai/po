import { t, useT } from '@agimon-ai/po-core/web';
import {
  ArrowLeftIcon,
  Avatar,
  AvatarFallback,
  Button,
  EmptyState,
  GlobeIcon,
  LoadingState,
  MessageIcon,
  Panel,
  PlusIcon,
  TrashIcon,
} from '@agimon-ai/po-web-components';
import { ACCOUNT_JOURNEY_ENABLED, railSessionStatus, syncAccount, workspaceName } from '@agimon-ai/po-web-dashboard';
import { useCanGoBack, useNavigate, useRouter } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { useEffect, useRef, useState } from 'react';

import { ACCOUNT_RELAY_ENABLED, type PoDesktopCloud } from '../../types/cloud';
import { startRelayRuntime } from '../app/relayRuntime';
import {
  type CloudPageController,
  type CloudPageState,
  createCloudPageStore,
  createProxiedCloudHub,
} from '../lib/cloudPageStore';
import { CloudSignInCard } from './CloudSignInCard';
import { LocalLaunch } from './LocalLaunch';

export interface CloudPageProps {
  state: CloudPageState;
  onRecover: (org: string) => void;
  onBack: () => void;
  onSignIn: () => void;
  onReopen: () => void;
  onCancelSignIn: () => void;
  onRetryStatus: () => void;
  onRetryList: () => void;
  onSignOut: () => void;
  onCreateSession: (workspaceId: string) => void;
  onOpenSession: (sessionId: string) => void;
  onDeleteSession: (workspaceId: string, sessionId: string) => void;
}

const ALERT = 'rounded-md border border-po-edge-red bg-po-tint-red px-3 py-2 text-sm text-po-text';

export function CloudRecovery({
  reason,
  recovery,
  busy,
  error,
  onRecover,
  onSignIn,
}: Pick<CloudPageProps, 'onRecover' | 'onSignIn'> & {
  reason: 'session_expired' | 'access_revoked' | 'identity_changed';
  recovery?: NonNullable<CloudPageState['account']>['recovery'];
  busy: boolean;
  error?: string;
}) {
  const t = useT();
  const teams = recovery?.orgs ?? [];
  const [selection, setSelection] = useState<string>();
  const team = teams.find(({ org }) => org === selection)?.org ?? teams[0]?.org;
  const choose = reason !== 'session_expired' && team;
  return (
    <Panel className="flex w-full max-w-xl flex-col items-start gap-4 break-words p-5">
      <h2 className="text-lg font-semibold text-po-hi">
        {reason === 'identity_changed'
          ? t('web.cloud.changed', 'Your Po account changed')
          : reason === 'access_revoked'
            ? t('web.cloud.revoked', 'You no longer have access to this team')
            : t('web.cloud.expired', 'Your Po Cloud session expired')}
      </h2>
      {choose ? (
        <>
          <p className="text-base text-po-text">
            {t('web.cloud.chooseTeam', 'Choose a team for {email}.', { email: recovery?.email ?? '' })}
          </p>
          <fieldset disabled={busy} className="flex w-full flex-col gap-2">
            <legend className="sr-only">{t('web.cloud.team', 'Team')}</legend>
            {teams.map(({ org, name }) => (
              <label
                key={org}
                className="flex items-center gap-2 break-all rounded-lg border border-po-border-soft p-3"
              >
                <input type="radio" name="team" checked={team === org} onChange={() => setSelection(org)} />
                {name}
              </label>
            ))}
          </fieldset>
        </>
      ) : (
        <p>{t('web.cloud.restart', 'Sign in again to see your cloud sessions.')}</p>
      )}
      {error && (
        <p role="alert" className={ALERT}>
          {error}
        </p>
      )}
      <Button variant="primary" disabled={busy} onClick={() => (choose ? onRecover(team) : onSignIn())}>
        {!choose
          ? t('web.cloud.signInAgain', 'Sign in again')
          : reason === 'access_revoked'
            ? t('web.cloud.switchTeam', 'Switch team')
            : t('web.cloud.continueNew', 'Continue as new account')}
      </Button>
    </Panel>
  );
}

/** The Po Cloud page: sign in, then the org's workspaces and sessions, each opening in the cockpit. */
export function CloudPage({
  state,
  onRecover,
  onBack,
  onSignIn,
  onReopen,
  onCancelSignIn,
  onRetryStatus,
  onRetryList,
  onSignOut,
  onCreateSession,
  onOpenSession,
  onDeleteSession,
}: CloudPageProps) {
  const t = useT();
  const { workspaces, sessions } = state.snapshot;
  const heading = useRef<HTMLHeadingElement>(null);
  const phase = useRef(state.phase);
  // A finished sign-in moves focus to the page heading, so the person hears where they landed.
  useEffect(() => {
    if (phase.current === 'waiting' && state.phase === 'signedIn') heading.current?.focus();
    phase.current = state.phase;
  }, [state.phase]);
  const locked = state.busy || state.unverified;
  const account = state.account;
  const reason = account?.verification;
  const unavailable =
    reason === 'offline'
      ? t('web.cloud.offline', 'You’re offline.')
      : t('web.cloud.unavailable', 'Po Cloud is unavailable.');
  const recheck = {
    label: t('web.cloud.retry', 'Try again'),
    disabled: state.rechecking,
    onAction: onRetryStatus,
  };

  return (
    <main data-testid="cloud-page" className="flex h-full flex-col overflow-y-auto bg-po-bg font-sans text-po-text">
      <header className="flex min-h-16 items-center gap-3 border-b border-po-border-soft px-5 py-3">
        <Button
          variant="ghost"
          size="icon-md"
          aria-label={t('web.common.back', 'Back')}
          title={t('web.common.back', 'Back')}
          onClick={onBack}
        >
          <ArrowLeftIcon className="size-4" />
        </Button>
        <h1 ref={heading} tabIndex={-1} className="flex-1 text-2xl font-semibold text-po-hi outline-none">
          {t('web.cloud.title', 'Po Cloud')}
        </h1>
      </header>
      {state.phase === 'checking' ? (
        <LoadingState size="page" label={t('web.cloud.checking', 'Checking your Po Cloud account…')} />
      ) : reason === 'session_expired' || reason === 'access_revoked' || reason === 'identity_changed' ? (
        <div className="flex flex-1 items-center justify-center p-5">
          <CloudRecovery
            key={account?.recovery?.email}
            reason={reason}
            recovery={account?.recovery}
            busy={state.busy}
            error={state.actionError?.message}
            onRecover={onRecover}
            onSignIn={onSignIn}
          />
        </div>
      ) : (reason === 'offline' || reason === 'service_unavailable' || state.unverified) && !state.listed ? (
        <EmptyState
          icon={<GlobeIcon />}
          title={unavailable}
          description={t('web.cloud.unverifiedDescription', "Your workspaces load once Po confirms it's still you.")}
          action={recheck}
        />
      ) : state.phase !== 'signedIn' ? (
        <div className="flex flex-1 items-center justify-center p-5">
          <CloudSignInCard
            pending={state.pending}
            starting={state.busy}
            signInError={state.signInError}
            statusFailed={state.statusFailed}
            cardError={state.cardError}
            cancelling={state.cancelling}
            reopening={state.reopening}
            onSignIn={onSignIn}
            onReopen={onReopen}
            onCancel={onCancelSignIn}
            onRetryStatus={onRetryStatus}
          />
        </div>
      ) : (
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-5">
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-3">
              <Avatar className="size-9">
                <AvatarFallback className="text-sm">{(account?.email ?? '?').charAt(0).toUpperCase()}</AvatarFallback>
              </Avatar>
              <div data-testid="cloud-account" className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-base font-semibold text-po-hi">
                  {account?.email ?? t('web.cloud.signedIn', 'Signed in')}
                </span>
                {account?.team ? <span className="truncate text-sm text-po-dim">{account.team}</span> : null}
              </div>
              <Button variant="ghost" size="sm" disabled={state.busy} onClick={onSignOut} data-testid="cloud-sign-out">
                {t('web.cloud.signOut', 'Sign out')}
              </Button>
            </div>
            {state.actionError?.scope === 'account' ? (
              <p role="alert" data-testid="cloud-error" className={ALERT}>
                {state.actionError.message}
              </p>
            ) : null}
          </div>
          {account?.cloud === false ? (
            <EmptyState
              icon={<GlobeIcon />}
              title={t('web.cloud.accountOnlyTitle', "You're signed in with Po")}
              description={t(
                'web.cloud.accountOnlyDescription',
                "This sign-in server doesn't host cloud sessions. To use another computer's sessions, pair it with this Po.",
              )}
            />
          ) : state.listFailed && !state.listed ? (
            <EmptyState
              tone="error"
              title={t('web.cloud.unreachableTitle', "Couldn't reach Po Cloud")}
              description={t('web.cloud.unreachableDescription', 'Po keeps trying. Check your connection.')}
              action={{ label: t('web.cloud.retry', 'Try again'), onAction: onRetryList }}
            />
          ) : !state.listed ? (
            <LoadingState label={t('web.cloud.reading', 'Reading your cloud workspaces…')} />
          ) : (
            <>
              {state.unverified ? (
                <Panel className="flex flex-wrap items-center justify-between gap-3 p-4">
                  <output>
                    {unavailable} {t('web.cloud.readOnly', 'Your last list is read-only.')}
                  </output>
                  <Button variant="outline" size="sm" disabled={state.rechecking} onClick={onRetryStatus}>
                    {t('web.cloud.retry', 'Try again')}
                  </Button>
                </Panel>
              ) : state.listFailed ? (
                <output className="text-sm text-po-dim">
                  {t('web.cloud.staleList', "Po Cloud didn't answer. Showing the last list.")}
                </output>
              ) : null}
              {state.openWhenListed ? (
                <output data-testid="cloud-created" className="text-sm text-po-dim">
                  {t('web.cloud.created', 'Your session started. Po opens it when Po Cloud lists it.')}
                </output>
              ) : null}
              {state.actionError?.scope === 'list' ? (
                <p role="alert" data-testid="cloud-error" className={ALERT}>
                  {state.actionError.message}
                </p>
              ) : null}
              {workspaces.length === 0 ? (
                <EmptyState
                  icon={<GlobeIcon />}
                  title={t('web.cloud.noWorkspacesTitle', 'No cloud workspaces yet')}
                  description={t(
                    'web.cloud.noWorkspacesDescription',
                    'Po Cloud lists workspaces here once your organization has one.',
                  )}
                />
              ) : (
                workspaces.map((workspace) => {
                  const owned = sessions.filter((session) => session.workspaceId === workspace.id);
                  return (
                    <section key={workspace.id} data-testid="cloud-workspace" className="flex flex-col gap-2">
                      <div className="flex items-center justify-between gap-2">
                        <h2 className="text-lg font-semibold text-po-hi">{workspaceName(workspace)}</h2>
                        {/* An empty workspace's card offers New session itself, so the header does not repeat it. */}
                        {owned.length === 0 ? null : (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={locked}
                            onClick={() => onCreateSession(workspace.id)}
                            className="gap-1.5"
                          >
                            <PlusIcon className="size-3.5" />
                            {t('web.cloud.newSession', 'New session')}
                          </Button>
                        )}
                      </div>
                      {owned.length === 0 ? (
                        <EmptyState
                          size="compact"
                          icon={<MessageIcon />}
                          title={t('web.cloud.noSessionsTitle', 'No sessions in this workspace yet')}
                          description={t(
                            'web.cloud.noSessionsDescription',
                            'A session here runs on Po Cloud and opens in the cockpit.',
                          )}
                          action={{
                            label: t('web.cloud.newSession', 'New session'),
                            disabled: locked,
                            onAction: () => onCreateSession(workspace.id),
                          }}
                        />
                      ) : (
                        <ul className="flex flex-col gap-1">
                          {owned.map((session) => (
                            <li key={session.id} className="flex items-center gap-2">
                              <Button
                                variant="ghost"
                                size="card"
                                disabled={state.unverified}
                                data-testid="cloud-session"
                                onClick={() => onOpenSession(session.id)}
                                className="min-w-0 flex-1 border border-po-border-soft"
                              >
                                <span className="truncate text-base font-semibold text-po-hi">{session.name}</span>
                                {typeof session.phase === 'string' ? (
                                  <span className="text-sm text-po-dim">
                                    {railSessionStatus({ summary: session, attach: session.attach }, Date.now()).status}
                                  </span>
                                ) : null}
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-md"
                                disabled={locked}
                                aria-label={t('web.cloud.deleteNamed', 'Delete {name}', { name: session.name })}
                                title={t('web.cloud.deleteSession', 'Delete session')}
                                data-testid="cloud-session-delete"
                                onClick={() => onDeleteSession(workspace.id, session.id)}
                              >
                                <TrashIcon className="size-4" />
                              </Button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </section>
                  );
                })
              )}
            </>
          )}
        </div>
      )}
    </main>
  );
}

/**
 * One Po Cloud controller over the proxied hub. On Desktop the window owns it and pushes every account result to the
 * shared account store, so Settings and the rail read the same answer.
 */
export function createCloudController(bridge: PoDesktopCloud, options: { pushAccount: boolean }): CloudPageController {
  return createCloudPageStore({
    bridge,
    hub: createProxiedCloudHub(window.location),
    ...(options.pushAccount && ACCOUNT_RELAY_ENABLED && ACCOUNT_JOURNEY_ENABLED
      ? { accountRelay: 'desktop' as const, startRelay: startRelayRuntime }
      : {}),
    ...(options.pushAccount ? { syncAccount } : {}),
  });
}

/**
 * The routed page. Desktop passes its window's controller, so leaving and coming back keeps the wait and the code; a
 * self-hosted Worker's shell has none and the page keeps its own.
 */
export function CloudPageRoute({ bridge, controller }: { bridge: PoDesktopCloud; controller?: CloudPageController }) {
  const navigate = useNavigate();
  const router = useRouter();
  const canGoBack = useCanGoBack();
  const [local] = useState(() => (controller ? undefined : createCloudController(bridge, { pushAccount: false })));
  const owner = controller ?? local!;
  useEffect(() => local?.connect(), [local]);
  useEffect(
    () => owner.start((sessionId) => void navigate({ to: '/session/$sessionId', params: { sessionId } })),
    [owner, navigate],
  );
  const state = useStore(owner.store, (value) => value);
  if (state.preview && !state.unverified && state.phase === 'signedIn')
    return <CloudAudienceForm state={state} owner={owner} />;
  return (
    <CloudPage
      state={state}
      onRecover={(org) => void owner.recover(org)}
      onBack={() => (canGoBack ? router.history.back() : void navigate({ to: '/' }))}
      onSignIn={() => void owner.signIn()}
      onReopen={() => void owner.reopen()}
      onCancelSignIn={() => void owner.cancel()}
      onRetryStatus={() => void owner.retryStatus()}
      onRetryList={() => owner.retry()}
      onSignOut={() => void owner.signOut()}
      onCreateSession={(workspaceId) => void owner.previewSession(workspaceId)}
      onOpenSession={(sessionId) => void navigate({ to: '/session/$sessionId', params: { sessionId } })}
      onDeleteSession={(workspaceId, sessionId) => {
        // Deleting erases the session's transcript and files for good, so it asks once.
        if (window.confirm(t('web.cloud.deleteConfirm', 'Delete this session and everything in it?')))
          void owner.deleteSession(workspaceId, sessionId);
      }}
    />
  );
}

export function CloudAudienceForm({
  state,
  owner,
}: {
  state: CloudPageState;
  owner: Pick<CloudPageController, 'previewSession' | 'createSession' | 'acceptPreview'>;
}) {
  const t = useT();
  const preview = state.preview;
  if (!preview) return null;
  const team = preview.team?.name || state.account?.team || state.account?.org || 'Po Cloud';
  const audience = preview.team
    ? t('web.cloud.memberCount', '{team} ({count} members)', { team, count: preview.team.memberCount })
    : team;
  const workspace = state.snapshot.workspaces.find((w) => w.id === preview.workspaceId);
  const profile = preview.expectedProfile;
  const resolved = profile
    ? (preview.profiles.find((entry) => entry.name === (profile.scope === 'org' ? 'org:' : '') + profile.id)
        ?.displayName ?? profile.id) + (profile.scope === 'org' ? ' · v' + profile.version : '')
    : t('web.cloud.none', 'No profile');
  const choices = [
    ...preview.profiles.map((entry) => ({
      value: entry.name,
      label: entry.name.startsWith('org:')
        ? t('web.cloud.organization', 'Organization profile')
        : t('web.cloud.personal', 'Personal profile'),
      name: profile?.scope === 'org' && entry.name === 'org:' + profile.id ? resolved : entry.displayName,
    })),
    { value: null, label: t('web.cloud.explicit', 'No profile (explicit)'), name: t('web.cloud.none', 'No profile') },
    {
      value: undefined,
      label: t('web.cloud.inherited', 'Workspace default (inherited)'),
      name: preview.choice === undefined ? resolved : '',
    },
  ];
  return (
    <main className="min-h-screen w-screen bg-po-bg p-4 font-sans text-base text-po-hi">
      <section className="mx-auto max-w-lg space-y-4 rounded-xl border border-po-border bg-po-panel p-5">
        <header>
          <p className="text-sm text-po-dim">
            {team} · {workspace ? workspaceName(workspace) : preview.workspaceId}
          </p>
          <h1 className="mt-1 text-xl font-semibold">{t('web.cloud.newSession', 'New session')}</h1>
        </header>
        <fieldset disabled={state.busy || state.shifted}>
          <legend className="mb-2 font-semibold">{t('web.cloud.assistantProfile', 'Assistant profile')}</legend>
          {choices.map(({ value, label, name }) => (
            <label
              key={JSON.stringify([value, label])}
              className="flex cursor-pointer items-center gap-3 border-t border-po-border-soft py-3"
            >
              <input
                type="radio"
                name="profile"
                checked={preview.choice === value}
                onChange={() => void owner.previewSession(preview.workspaceId, value)}
              />
              <span className="flex-1">{label}</span>
              <span className="text-sm text-po-dim">{preview.choice === value ? resolved : name}</span>
            </label>
          ))}
        </fieldset>
        {state.shifted && (
          <p role="alert" className="text-po-red">
            {t('web.cloud.shifted', 'Nothing created. Review the updated profile and audience.')}
          </p>
        )}
        {state.actionError && (
          <p role="alert" className="text-po-red">
            {state.actionError.message}
          </p>
        )}
        <div aria-live="polite" className="space-y-1 rounded-lg bg-po-tint-green p-4">
          <p className="text-sm text-po-green">
            {t('web.cloud.resolved', 'Resolved by {team} · {profile}', { team, profile: resolved })}
          </p>
          <p>
            {preview.expectedAudience === 'private'
              ? t('web.cloud.privateProfile', 'Private to you · Creation-bound, live-resolved, non-switchable')
              : profile
                ? t('web.cloud.versionPinned', 'Shared with {team} · Version-pinned', { team: audience })
                : t('web.cloud.sharedProfile', 'Shared with {team}', { team: audience })}
          </p>
        </div>
        {preview.expectedAudience === 'org' && (
          <p className="text-sm text-po-dim">
            {t(
              'web.cloud.history',
              'Anyone who gains access can see earlier assistant messages, People-only notes and attachments.',
            )}
          </p>
        )}
        <LocalLaunch key={preview.workspaceId} workspaceId={preview.workspaceId} />
        <footer className="flex justify-end">
          <Button
            variant="primary"
            disabled={state.busy}
            onClick={() => (state.shifted ? owner.acceptPreview() : void owner.createSession(preview.workspaceId))}
          >
            {state.shifted ? t('web.cloud.accept', 'Accept updated preview') : t('web.cloud.create', 'Create session')}
          </Button>
        </footer>
      </section>
    </main>
  );
}
