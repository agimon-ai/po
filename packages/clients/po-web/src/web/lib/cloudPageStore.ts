import { t } from '@agimon-ai/po-core/web';
import {
  announceStatusToast,
  applySessionInteractions,
  applySessionLifecycleSnapshot,
  applySessionsSnapshot,
  dropHostThreads,
  dropThreads,
  qualifyHostId,
  sessionsStore,
  applyWorkspacesSnapshot,
  createCloudHub,
  teamStore,
  workspaceName,
  type CloudHub,
  type CloudSessionPreview,
  type CloudProfileChoice,
  type PoAccountDetails,
  type PoCloudReachability,
} from '@agimon-ai/po-web-dashboard';
import type { CloudHubSnapshot } from '@agimon-ai/po-web-dashboard';
import { poRequestInit } from '@agimon-ai/po-web-security/browser';
import { Store } from '@tanstack/store';
import { FetchHttpClient } from 'effect/http';

import { CLOUD_HOST_ID, CLOUD_PROXY_PREFIX, type CloudAccountStatus, type PoDesktopCloud } from '../../types/cloud';
import { defaultWebLogger, type WebLogger } from '../../types/logger';
import { createAccountRelays, type StartRelay } from './accountRelay';
import { refreshClientDeviceName } from './clientIdentity';

/** Where the sign-in stands: asking Desktop, signed out, waiting for the browser, or signed in. */
export type CloudPagePhase = 'checking' | 'signedOut' | 'waiting' | 'signedIn';

/** Why the last sign-in ended without an account; the card shows fixed copy for each. */
export type CloudSignInError = 'denied' | 'expired' | 'noTeam' | 'notConfigured' | 'failed';

export interface CloudPageState {
  phase: CloudPagePhase;
  preview?: CloudSessionPreview;
  shifted?: boolean;
  /** While waiting: the code the browser page should show, and that page. */
  pending?: { code: string; url: string; expiresAt?: number };
  account?: CloudAccountStatus;
  /** A sign-in start, sign-out, create or delete is in flight. */
  busy: boolean;
  signInError?: CloudSignInError;
  /** The status read failed with no account to fall back on. */
  statusFailed: boolean;
  /** A status read failed with an account cached: the page keeps it, stops listing and refuses changes. */
  unverified: boolean;
  /** The status read the person asked for is in flight. */
  rechecking: boolean;
  cancelling: boolean;
  reopening: boolean;
  listFailed: boolean;
  /** An account notice arrived during the wait; the status is read once the wait settles. */
  recheckAfterWait: boolean;
  /** The waiting card's alert: the browser did not open, or cancelling failed. The code stays. */
  cardError?: 'browser' | 'cancel';
  actionError?: { scope: 'account' | 'list'; message: string };
  /** A created session opens once a list names it, if the visit that created it is still on the page. */
  openWhenListed?: { sessionId: string; visit: number };
  reachability?: PoCloudReachability;
  /** Set once the first cloud list answered. */
  listed: boolean;
  snapshot: CloudHubSnapshot;
}

export interface CloudPageDeps {
  startRelay?: StartRelay;
  accountRelay?: 'hosted' | 'desktop';
  logger?: WebLogger;
  bridge: PoDesktopCloud;
  hub: CloudHub;
  /** Publishes a cloud list to the cockpit stores; the default fills the shared rail and session view. */
  publish?: (snapshot: CloudHubSnapshot) => void;
  /** Pushes each account result to the shared account store, so Settings and the rail match this page. */
  syncAccount?: (next: {
    checked: boolean;
    status: { signedIn: boolean; email?: string };
    account?: PoAccountDetails;
    reachability?: PoCloudReachability;
  }) => void;
  /** Drops this page's private state for every Po Cloud session, after a sign-out or an account change. */
  dropSessions?: () => void;
  /** Confirms an interactive sign-in. */
  announce?: (title: string, body?: string) => void;
  pollMs?: number;
}

const EMPTY: CloudHubSnapshot = { workspaces: [], sessions: [] };

/**
 * Bumped by every account change and every committed create or delete. A list read captures it before fetching, so
 * an answer that started before the change never brings back a row or an account the change removed.
 */
let cloudListEpoch = 0;

// One renderer owns one account. Never derive the target organization from ambient cookies.
let cloudOrg: string | undefined;

interface PendingSessionReturn {
  hostId: string;
  workspaceId: string;
  sessionId: string;
  principal: { issuer: string; subject: string; org: string };
  authGeneration: number;
}

type CloseHandler = (code: 4401 | 4403) => boolean;
let captureClose: ((workspaceId: string, sessionId: string) => CloseHandler) | undefined;

/** Capture the account generation when opening the socket, not when it closes. */
export function cloudAuthClose(workspaceId: string, sessionId: string): CloseHandler {
  return captureClose?.(workspaceId, sessionId) ?? (() => false);
}

// Retire the focused socket before exposing reused ids on the shared Cloud host.
let channels: { sessionId: string; stop: () => void } | undefined;

export function bindCloudChannels(sessionId: string, stop: () => void): () => void {
  channels?.stop();
  channels = { sessionId, stop };
  return () => {
    if (channels?.stop === stop) channels = undefined;
  };
}

function clearCloudProjections(): void {
  channels?.stop();
  applySessionInteractions({}, CLOUD_HOST_ID);
  applySessionLifecycleSnapshot({}, CLOUD_HOST_ID);
}

export function setCloudOrg(org: string | undefined): void {
  if (cloudOrg === org) return;
  cloudListEpoch++;
  clearCloudProjections();
  dropHostThreads(CLOUD_HOST_ID);
  cloudOrg = org;
}

export function currentCloudOrg(): string | undefined {
  return cloudOrg;
}

export function currentCloudListEpoch(): number {
  return cloudListEpoch;
}

/** Publishes a cloud list into the shared rail and session stores, under the cloud host id. A stale epoch drops it. */
export function publishToCockpit(snapshot: CloudHubSnapshot, epoch?: number): void {
  if (epoch !== undefined && epoch !== cloudListEpoch) return;
  const incoming = new Map(
    snapshot.sessions.map(({ id, workspaceId }) => [
      qualifyHostId(CLOUD_HOST_ID, id),
      workspaceId === undefined ? undefined : qualifyHostId(CLOUD_HOST_ID, workspaceId),
    ]),
  );
  for (const { summary } of Object.values(sessionsStore.state.byId)) {
    if (!summary.id.startsWith(CLOUD_HOST_ID + '/')) continue;
    if (incoming.has(summary.id) && incoming.get(summary.id) === summary.workspaceId) continue;
    if (channels?.sessionId === summary.id) clearCloudProjections();
    dropThreads(summary.id);
  }
  applySessionsSnapshot({ sessions: snapshot.sessions }, CLOUD_HOST_ID);
  applyWorkspacesSnapshot({ workspaces: snapshot.workspaces }, CLOUD_HOST_ID);
}

/** The app layer's drop for every Po Cloud session's page state; a store without its own `dropSessions` uses it. */
let cloudSessionDrop: (() => void) | undefined;

export function bindCloudSessionDrop(drop: () => void): () => void {
  cloudSessionDrop = drop;
  return () => {
    if (cloudSessionDrop === drop) cloudSessionDrop = undefined;
  };
}

/**
 * Same-origin fetch whose mutating requests carry `x-po-csrf: 1`. A self-hosted Worker requires that header
 * next to its owner cookie; the Desktop proxy passes it through and Po Cloud ignores it.
 */
export const cloudRequest: typeof fetch = (input, init = {}) => {
  const request = input instanceof Request ? input : undefined;
  const method = (init.method ?? request?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers ?? request?.headers);
  if (method !== 'GET' && method !== 'HEAD') headers.set('x-po-csrf', '1');
  const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (cloudOrg && new URL(target, location.origin).origin === location.origin) {
    if (headers.has('x-po-relay-subject') && headers.get('x-po-org') !== cloudOrg)
      return Promise.reject(new Error('Relay organization changed.'));
    headers.set('x-po-org', cloudOrg);
  }
  return FetchHttpClient.Fetch.defaultValue()(
    input,
    poRequestInit(target, { ...init, headers, credentials: 'same-origin' }),
  );
};

/** Lists, creates and deletes Po Cloud sessions through the same origin; Desktop, the proxy or the Worker own credentials. */
export function createProxiedCloudHub(
  location: Pick<Location, 'origin'>,
  request: typeof fetch = cloudRequest,
): CloudHub {
  return createCloudHub({
    hostId: CLOUD_HOST_ID,
    origin: `${location.origin}${CLOUD_PROXY_PREFIX}`,
    fetch: (url, init) => request(url, init),
  });
}

/**
 * Names a main-process sign-in failure by its fixed sentence; Electron may prefix "Error invoking remote method".
 * A cancelled or replaced attempt is silent (undefined). Raw text goes to the console only.
 */
export function signInErrorOf(error: unknown, logger: WebLogger = defaultWebLogger): CloudSignInError | undefined {
  const text = error instanceof Error ? error.message : String(error);
  if (text.includes('was cancelled') || text.includes('was replaced')) return undefined;
  logger.warn('Po Cloud sign-in did not finish.', error);
  if (text.includes('denied in the browser')) return 'denied';
  if (text.includes('code expired')) return 'expired';
  if (text.includes('has no team')) return 'noTeam';
  if (text.includes('PO_DESKTOP_CLOUD_ISSUER')) return 'notConfigured';
  return 'failed';
}

const identityOf = (account: CloudAccountStatus): string =>
  `${account.issuer ?? ''}|${account.email ?? ''}|${account.org ?? ''}`;

/**
 * The Po Cloud account and list for one renderer window. Desktop creates one above the route switch, so every visit
 * to `/cloud` shares one wait and one code, and pushes each result to the shared account store as its only reader.
 * Signed in, the list is polled through the proxied hub while the page is open and published into the cockpit
 * stores, so the existing rail rows and session view render cloud sessions like any other.
 *
 * ponytail: the pending code lives in this window only; a full reload while waiting loses it. A `pendingSignIn()`
 * bridge read would let a reloaded page pick the wait back up.
 */
export function createCloudPageStore(deps: CloudPageDeps) {
  const relays =
    deps.accountRelay && createAccountRelays(cloudRequest, deps.accountRelay === 'desktop', deps.startRelay);
  const publish = deps.publish ?? publishToCockpit;
  const announce = deps.announce ?? ((title: string, body?: string) => void announceStatusToast(title, body));
  const logger = deps.logger ?? defaultWebLogger;
  const store = new Store<CloudPageState>({
    phase: 'checking',
    busy: false,
    statusFailed: false,
    unverified: false,
    rechecking: false,
    cancelling: false,
    reopening: false,
    listFailed: false,
    recheckAfterWait: false,
    listed: false,
    snapshot: EMPTY,
  });
  let disposed = false;
  let stopPolling: (() => void) | undefined;
  // The route's visit: open, the session opener it brought, and its number.
  let active = false;
  let visits = 0;
  let openSession: ((sessionId: string) => void) | undefined;
  // Counters: only the newest status read, sign-in attempt and mutation apply their result.
  let reads = 0;
  let attempts = 0;
  let ops = 0;
  let waiting = false;
  let pendingRead: number | undefined;
  /** Bumped on sign-out and on an account change, never on a same-account read; it owns mutation results. */
  let revision = 0;
  let pendingReturn: PendingSessionReturn | undefined;
  let signedInAs: string | undefined;
  let verifiedSubject: string | undefined;

  const sync = (state: CloudPageState): void => {
    const signedIn = state.phase === 'signedIn';
    deps.syncAccount?.({
      checked: state.phase !== 'checking',
      status: signedIn ? { signedIn, ...(state.account?.email ? { email: state.account.email } : {}) } : { signedIn },
      ...(signedIn && state.account ? { account: state.account } : {}),
      ...(signedIn && state.reachability ? { reachability: state.reachability } : {}),
    });
  };
  const patch = (next: Partial<CloudPageState>): void => {
    if (disposed) return;
    store.setState((state) => ({ ...state, ...next }));
    sync(store.state);
  };
  const stopListing = (): void => {
    stopPolling?.();
    stopPolling = undefined;
  };
  const changeRevision = (): void => {
    revision += 1;
    cloudListEpoch += 1;
  };
  const canList = (): boolean => {
    const state = store.state;
    return !disposed && state.phase === 'signedIn' && !state.unverified && state.account?.cloud !== false;
  };

  const applySnapshot = (snapshot: CloudHubSnapshot, epoch: number): void => {
    if (epoch !== cloudListEpoch || !canList()) return;
    publish(snapshot);
    patch({ snapshot, listed: true, listFailed: false, reachability: 'ready' });
    const target = pendingReturn;
    pendingReturn = undefined;
    if (
      target &&
      active &&
      target.authGeneration === revision &&
      target.hostId === CLOUD_HOST_ID &&
      snapshot.workspaces.some(({ id }) => id === target.workspaceId) &&
      snapshot.sessions.some(({ id, workspaceId }) => id === target.sessionId && workspaceId === target.workspaceId)
    ) {
      openSession?.(target.sessionId);
      return;
    }
    const intent = store.state.openWhenListed;
    if (intent === undefined || !snapshot.sessions.some((session) => session.id === intent.sessionId)) return;
    patch({ openWhenListed: undefined });
    if (active && intent.visit === visits) openSession?.(intent.sessionId);
  };
  const listFailed = (error: unknown): void => {
    logger.warn('Po Cloud list failed.', error);
    if (canList()) patch({ listFailed: true, reachability: 'unavailable' });
  };
  const startPolling = (): void => {
    if (!active || !canList()) return;
    stopListing();
    const epoch = cloudListEpoch;
    stopPolling = deps.hub.poll({
      intervalMs: deps.pollMs,
      onSnapshot(snapshot) {
        applySnapshot(snapshot, epoch);
        // Registry absence or failure cannot discard an otherwise valid cloud list.
        void refreshClientDeviceName(() => cloudRequest(`${CLOUD_PROXY_PREFIX}/api/client-devices`)).catch(
          () => undefined,
        );
      },
      onError: listFailed,
    });
  };
  /** Lists once with the page closed, so the rail fills after a sign-in or a change made elsewhere. */
  const listOnce = async (): Promise<void> => {
    const epoch = cloudListEpoch;
    try {
      applySnapshot(await deps.hub.list(), epoch);
    } catch (error) {
      listFailed(error);
    }
  };
  const refreshList = (): void => {
    if (active) startPolling();
    else void listOnce();
  };

  /** Back to signed out. Only an account that was signed in empties the rail and drops its sessions' page state. */
  const clearSignedIn = (account?: CloudAccountStatus): void => {
    relays?.stop();
    stopListing();
    changeRevision();
    if (signedInAs !== undefined) {
      publish(EMPTY);
      (deps.dropSessions ?? cloudSessionDrop)?.();
    }
    signedInAs = undefined;
    verifiedSubject = undefined;
    setCloudOrg(undefined);
    patch({
      phase: 'signedOut',
      account,
      statusFailed: false,
      pending: undefined,
      cancelling: false,
      reopening: false,
      preview: undefined,
      shifted: false,
      snapshot: EMPTY,
      listed: false,
      listFailed: false,
      unverified: false,
      rechecking: false,
      reachability: undefined,
      actionError: undefined,
      cardError: undefined,
      openWhenListed: undefined,
    });
  };
  const leaveWaiting = (): Partial<CloudPageState> => ({
    pending: undefined,
    cancelling: false,
    reopening: false,
    cardError: undefined,
  });
  const applyAccount = (account: CloudAccountStatus, interactive: boolean): void => {
    const verification =
      account.verification ??
      (account.offline ? 'offline' : account.verified === false ? 'service_unavailable' : 'live');
    const principal = pendingReturn?.principal;
    if (
      principal &&
      (verification !== 'live' ||
        !account.signedIn ||
        account.cloud === false ||
        principal.issuer !== account.issuer ||
        principal.subject !== account.subject ||
        principal.org !== account.org)
    )
      pendingReturn = undefined;
    const unavailable = verification === 'offline' || verification === 'service_unavailable';
    if (!account.signedIn || (!unavailable && verification !== 'live')) {
      clearSignedIn(account.verification ? account : undefined);
      return;
    }
    const identity = identityOf(account);
    if (
      signedInAs !== undefined &&
      (signedInAs !== identity ||
        (!unavailable && verifiedSubject !== undefined && account.subject !== verifiedSubject))
    )
      clearSignedIn();
    if (!unavailable) verifiedSubject = account.subject;
    signedInAs = identity;
    setCloudOrg(account.org);
    if (unavailable) {
      relays?.stop();
      stopListing();
      changeRevision();
      patch({
        ...leaveWaiting(),
        phase: 'signedIn',
        account,
        unverified: true,
        rechecking: false,
        statusFailed: false,
        preview: undefined,
        shifted: false,
        openWhenListed: undefined,
        reachability: 'unavailable',
      });
      return;
    }
    patch({
      ...leaveWaiting(),
      phase: 'signedIn',
      account,
      signInError: undefined,
      statusFailed: false,
      unverified: false,
      rechecking: false,
    });
    if (!disposed) void relays?.refresh(account);
    if (account.cloud === false) {
      stopListing();
      patch({ snapshot: EMPTY, listed: true, reachability: undefined });
    } else if (active) {
      if (stopPolling === undefined) startPolling();
    } else if (interactive) void listOnce();
    if (interactive)
      announce(
        account.cloud === false
          ? t('web.cloud.toast.signedInPo', 'Signed in to Po')
          : t('web.cloud.toast.signedIn', 'Signed in to Po Cloud'),
        account.cloud === false ? undefined : account.email,
      );
  };
  /** The newest read wins. A failure is never a sign-out: with an account it marks the page unverified. */
  const readStatus = async (): Promise<void> => {
    const read = ++reads;
    pendingRead = read;
    let account: CloudAccountStatus;
    try {
      account = await deps.bridge.status();
    } catch (error) {
      if (read !== reads || disposed) return;
      logger.warn('Po Cloud status unavailable.', error);
      if (store.state.phase === 'signedIn') {
        applyAccount(
          { ...store.state.account, signedIn: true, verification: 'service_unavailable', verified: false },
          false,
        );
      } else if (store.state.phase !== 'waiting') patch({ phase: 'signedOut', statusFailed: true });
      return;
    } finally {
      if (pendingRead === read) pendingRead = undefined;
    }
    if (read !== reads || disposed) return;
    if (store.state.phase !== 'waiting') applyAccount(account, false);
  };
  const failedAction = (scope: 'account' | 'list', message: string, error: unknown): void => {
    logger.warn(message, error);
    patch({ actionError: { scope, message } });
  };
  const readPreview = async (workspaceId: string, choice?: CloudProfileChoice): Promise<CloudSessionPreview> => {
    const org = store.state.account?.org;
    const preview = await deps.hub.previewSession(workspaceId, choice);
    // Do not count invitations or a different account's roster. Preview remains authoritative without a roster.
    if (org && preview.expectedAudience === 'org') {
      const team = await teamStore.state.client?.read().catch(() => undefined);
      if (team?.id === org) return { ...preview, team: { name: team.name, memberCount: team.people.length } };
    }
    return preview;
  };
  /** Runs one create or delete under the busy flag. Only the newest op releases it; another account drops the result. */
  const mutate = async (failure: string, action: (owned: () => boolean) => Promise<void>): Promise<void> => {
    if (store.state.busy || !canList()) return;
    const op = ++ops;
    const owner = revision;
    patch({ busy: true, actionError: undefined });
    try {
      await action(() => owner === revision);
    } catch (error) {
      if (op === ops && owner === revision) failedAction('list', failure, error);
    } finally {
      if (op === ops) patch({ busy: false });
    }
  };

  return {
    store,
    relayConnections: relays?.connections,
    /** Reads the account once and follows change notices from every window. Returns the disposer. */
    connect(showRecovery?: () => void): () => void {
      disposed = false;
      const bind = (workspaceId: string, sessionId: string): CloseHandler => {
        const generation = revision;
        const { issuer, subject, org } = store.state.account ?? {};
        return (code) => {
          if (disposed || generation !== revision || !canList()) return false;
          pendingReturn = undefined;
          if (code === 4403) return false;
          reads++;
          clearSignedIn({ signedIn: false, verification: 'session_expired' });
          if (issuer && subject && org)
            pendingReturn = {
              hostId: CLOUD_HOST_ID,
              workspaceId,
              sessionId,
              principal: { issuer, subject, org },
              authGeneration: revision,
            };
          showRecovery?.();
          return true;
        };
      };
      if (showRecovery) captureClose = bind;
      const unsubscribe = deps.bridge.onChange?.(() => {
        relays?.stop();
        if (waiting) patch({ recheckAfterWait: true });
        else void readStatus();
      });
      void readStatus();
      return () => {
        disposed = true;
        relays?.stop();
        if (captureClose === bind) captureClose = undefined;
        pendingReturn = undefined;
        unsubscribe?.();
        stopListing();
      };
    },
    /** One visit to `/cloud`: reads the account again, unless a wait is in flight, and lists while open. */
    start(open: (sessionId: string) => void): () => void {
      active = true;
      openSession = open;
      const visit = ++visits;
      if (!waiting && store.state.account?.verification !== 'session_expired' && pendingRead !== reads)
        void readStatus();
      return () => {
        if (visit !== visits) return;
        pendingReturn = undefined;
        active = false;
        openSession = undefined;
        stopListing();
        patch({ openWhenListed: undefined, preview: undefined, shifted: false });
      };
    },
    /** Sign in with Po: Desktop opens the browser, then this waits until the browser allows or denies it. */
    async signIn(): Promise<void> {
      if (store.state.busy || store.state.phase === 'signedIn') return;
      reads++;
      const attempt = ++attempts;
      waiting = true;
      patch({
        ...leaveWaiting(),
        phase: 'signedOut',
        account: undefined,
        busy: true,
        signInError: undefined,
        statusFailed: false,
        recheckAfterWait: false,
      });
      let started: Awaited<ReturnType<PoDesktopCloud['signIn']>>;
      try {
        started = await deps.bridge.signIn();
      } catch (error) {
        if (attempt === attempts) {
          waiting = false;
          patch({ busy: false, signInError: signInErrorOf(error, logger) });
          if (store.state.recheckAfterWait) void readStatus();
        }
        return;
      }
      if (attempt !== attempts) return;
      const { browserFailed, ...pending } = started;
      patch({ busy: false, phase: 'waiting', pending, cardError: browserFailed ? 'browser' : undefined });

      try {
        const account = await deps.bridge.waitForSignIn(pending.code);
        if (attempt === attempts) applyAccount(account, true);
      } catch (error) {
        if (attempt === attempts && store.state.phase === 'waiting')
          patch({ ...leaveWaiting(), phase: 'signedOut', signInError: signInErrorOf(error, logger) });
      } finally {
        if (attempt === attempts) waiting = false;
        // Another window may have finished signing in while this one waited; its notice was held until now.
        if (attempt === attempts && store.state.recheckAfterWait) {
          patch({ recheckAfterWait: false });
          void readStatus();
        }
      }
    },
    /** Opens the browser page again, for a closed tab. It never blocks a new sign-in. */
    async reopen(): Promise<void> {
      const { phase, pending, reopening } = store.state;
      if (phase !== 'waiting' || pending === undefined || reopening) return;
      const attempt = attempts;
      patch({ reopening: true, cardError: undefined });
      const current = () => attempt === attempts && store.state.phase === 'waiting';
      try {
        await deps.bridge.openSignIn(pending.code);
        if (current()) patch({ reopening: false });
      } catch (error) {
        logger.warn('Po could not open the browser.', error);
        if (current()) patch({ reopening: false, cardError: 'browser' });
      }
    },
    /** Cancels this attempt's code. A refused cancel keeps the code, and the wait still reports the outcome. */
    async cancel(): Promise<void> {
      const { phase, pending, cancelling } = store.state;
      if (phase !== 'waiting' || pending === undefined || cancelling) return;
      const attempt = attempts;
      patch({ cancelling: true, cardError: undefined });
      const current = () => attempt === attempts && store.state.phase === 'waiting';
      try {
        await deps.bridge.cancelSignIn(pending.code);
      } catch (error) {
        logger.warn('Po Cloud sign-in could not be cancelled.', error);
        if (current()) patch({ cancelling: false, cardError: 'cancel' });
        return;
      }
      if (!current()) return;
      pendingReturn = undefined;
      attempts += 1;
      waiting = false;
      patch({ ...leaveWaiting(), phase: 'signedOut', recheckAfterWait: false });
      // An approval that committed just before the cancel still signed this window in.
      void readStatus();
    },
    /** Reads the account again after a failed read; with an account cached the page stays as it is meanwhile. */
    retryStatus(): Promise<void> {
      if (store.state.phase === 'signedIn') {
        if (store.state.rechecking) return Promise.resolve();
        patch({ rechecking: true });
      } else patch({ phase: 'checking', statusFailed: false });
      return readStatus();
    },
    /** The bridge confirms and revalidates the recovery session before changing the proxy. */
    async recover(org?: string): Promise<void> {
      const { account, busy, phase } = store.state;
      if (busy || phase !== 'signedOut' || !account?.recovery?.orgs.length) return;
      if (org !== undefined && !account.recovery.orgs.some((team) => team.org === org)) return;
      const { switchTeam, acceptIdentityChange } = deps.bridge;
      const action =
        account.verification === 'access_revoked' && org && switchTeam
          ? () => switchTeam(org)
          : account.verification === 'identity_changed' && acceptIdentityChange
            ? () => acceptIdentityChange(org)
            : undefined;
      if (!action) return;
      const read = ++reads;
      patch({ busy: true, actionError: undefined });
      try {
        const next = await action();
        if (!disposed && read === reads) applyAccount(next, false);
      } catch (error) {
        if (read === reads)
          failedAction('account', t('web.cloud.recoveryFailed', 'Account not changed. Try again.'), error);
      } finally {
        patch({ busy: false });
      }
    },
    /** Lists again after the list failed. */
    retry(): void {
      if (!canList()) return;
      patch({ listFailed: false });
      startPolling();
    },
    async signOut(): Promise<void> {
      pendingReturn = undefined;
      if (store.state.busy) return;
      const op = ++ops;
      patch({ busy: true, actionError: undefined });
      try {
        reads++;
        relays?.stop();
        await deps.bridge.signOut();
        reads++;
        clearSignedIn();
      } catch (error) {
        if (op === ops)
          failedAction('account', t('web.cloud.signOutFailed', "Po couldn't sign you out. Try again."), error);
      } finally {
        if (op === ops) patch({ busy: false });
      }
    },
    previewSession(workspaceId: string, choice?: CloudProfileChoice): Promise<void> {
      const visit = visits;
      return mutate(t('web.cloud.previewFailed', 'Could not confirm the profile and audience.'), async (owned) => {
        const preview = await readPreview(workspaceId, choice).catch((error: unknown) => {
          if (owned() && active && visit === visits) patch({ preview: undefined });
          throw error;
        });
        if (owned() && active && visit === visits) patch({ preview, shifted: false });
      });
    },
    acceptPreview() {
      patch({ shifted: false });
    },
    /** Starts a cloud session in a workspace; it opens once a list names it, if this visit is still on the page. */
    createSession(workspaceId: string): Promise<void> {
      const preview = store.state.preview;
      if (!preview || preview.workspaceId !== workspaceId || store.state.shifted) return Promise.resolve();
      const workspace = store.state.snapshot.workspaces.find((entry) => entry.id === workspaceId);
      const visit = visits;
      return mutate(
        t('web.cloud.createFailed', "Po couldn't start a session in {workspace}.", {
          workspace: workspace ? workspaceName(workspace) : workspaceId,
        }),
        async (owned) => {
          let sessionId: string;
          try {
            sessionId = await deps.hub.createSession(workspaceId, undefined, preview);
          } catch (error) {
            if (!owned() || !active || visit !== visits) return;
            patch({ preview: undefined });
            if (!(error instanceof Error && error.message === 'cloud_preview_changed')) throw error;
            const updated = await readPreview(workspaceId, preview.choice);
            if (owned() && active && visit === visits) patch({ preview: updated, shifted: true });
            return;
          }
          if (!owned()) return;
          cloudListEpoch += 1;
          if (active && visit === visits) patch({ preview: undefined, openWhenListed: { sessionId, visit } });
          refreshList();
        },
      );
    },
    /** Deletes a cloud session; the page and rail drop it at once, then the list is read again. */
    deleteSession(workspaceId: string, sessionId: string): Promise<void> {
      const session = store.state.snapshot.sessions.find((entry) => entry.id === sessionId);
      return mutate(
        t('web.cloud.deleteFailed', "Po couldn't delete {session}.", { session: session?.name ?? sessionId }),
        async (owned) => {
          await deps.hub.deleteSession(workspaceId, sessionId);
          if (!owned()) return;
          cloudListEpoch += 1;
          const current = store.state.snapshot;
          const snapshot = { ...current, sessions: current.sessions.filter((entry) => entry.id !== sessionId) };
          publish(snapshot);
          patch({ snapshot });
          refreshList();
        },
      );
    },
  };
}

export type CloudPageController = ReturnType<typeof createCloudPageStore>;
