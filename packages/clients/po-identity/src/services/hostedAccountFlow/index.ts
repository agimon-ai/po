import { formatMessage } from '@agimon-ai/po-core/locale';
import { Store } from '@tanstack/store';

import type { HostedAccount } from '../hostedAccount';
import type { HostedBootstrap } from '../hostedAccount/type';
import type { HostedAccountFlowHost, HostedAccountFlowState, HostedAccountViewModel } from './type';

type AccountText = typeof import('@agimon-ai/po-core/native').t;
const english: AccountText = (_key, fallback, vars) => formatMessage(fallback, vars);

type CodeState = { limitedUntil?: number | undefined; sentAt?: number | undefined; reconciling?: boolean };
type CodeHost<C> = Omit<HostedAccountFlowHost<C>, 'account'> & {
  account: Omit<HostedAccountFlowHost<C>['account'], 'verifyCode'> & Pick<HostedAccount, 'signInWithCode'>;
};

const CODE_LIFETIME = 300_000;
const RESEND_DELAY = 30_000;

/** Recalculate from wall time on each tick and when the app returns to the foreground. */
export function hostedCodeStatus(state: CodeState & { code: string; busy: boolean }, now = Date.now()) {
  const age = state.sentAt === undefined ? Infinity : Math.max(0, now - state.sentAt);
  const seconds = (limit: number) => Math.max(0, Math.ceil((limit - age) / 1000));
  const resendAt =
    Math.max(state.limitedUntil ?? 0, state.sentAt === undefined ? 0 : state.sentAt + RESEND_DELAY) || undefined;
  return {
    expiresAt: state.sentAt === undefined ? undefined : state.sentAt + CODE_LIFETIME,
    resendAt,
    expiresIn: seconds(CODE_LIFETIME),
    resendIn: Math.max(0, Math.ceil(((resendAt ?? now) - now) / 1000)),
    canVerify: !state.busy && !state.reconciling && age < CODE_LIFETIME && /^\d{6}$/u.test(state.code),
    reconciling: state.reconciling === true,
  };
}

const TEAM_ACTION = 'team:';
const workspaceList = (next: HostedBootstrap) => next.workspaces ?? (next.workspace ? [next.workspace] : []);

/** The data the phone's AccountView renders for hosted Po Cloud. */
export function hostedAccountViewModel<C>(
  state: HostedAccountFlowState<C> & CodeState,
  options: { firstRun: boolean },
): HostedAccountViewModel & ReturnType<typeof hostedCodeStatus> {
  const session = state.bootstrap.session;
  return {
    ...hostedCodeStatus(state),
    page: state.page,
    firstRun: options.firstRun && state.page === 'welcome',
    hosted: true,
    emailOtp: state.bootstrap.emailOtp,
    email: state.email,
    code: state.code,
    teamName: state.teamName,
    ...(session?.needsOrg ? { teamMode: session.needsOrg } : {}),
    teams: session?.orgs ?? [],
    ...(session?.org ? { account: { email: session.email, team: session.orgName ?? session.org } } : {}),
    ...(state.page === 'cloud' ? { cloud: { connected: state.cloud !== undefined } } : {}),
    busy: state.busy,
    error: state.error,
    notice: state.notice,
  };
}

/**
 * Hosted Po Cloud on the phone: an email code, then this device's one team, then Po Cloud. Nothing connects
 * before the session acts in a team the person still belongs to. Switching teams requires a fresh authorization.
 */
export function createHostedAccountFlow<C>(
  host: CodeHost<C>,
  bootstrap: HostedBootstrap,
  options: { firstRun?: boolean; resume?: { page: 'welcome' | 'email'; email: string }; t?: AccountText } = {},
) {
  const t = options.t ?? english;
  const resume = !bootstrap.session ? options.resume : undefined;
  const state = new Store<HostedAccountFlowState<C> & CodeState>({
    page: resume?.page ?? (options.firstRun && !bootstrap.session ? 'welcome' : 'email'),
    email: resume?.email ?? '',
    code: '',
    teamName: '',
    busy: false,
    bootstrap,
  });
  let networkUntil = 0;
  const inboxUntil = new Map<string, number>();
  function sendLimit(email: string) {
    const inbox = inboxUntil.get(email.trim().toLowerCase()) ?? 0;
    const limitedUntil = Math.max(networkUntil, inbox);
    if (limitedUntil <= Date.now()) return undefined;
    const error =
      networkUntil >= inbox
        ? t('identity.hosted.networkLimit', 'This network can request 3 codes per minute. Try again shortly.')
        : t('identity.hosted.inboxLimit', 'This email can receive 3 messages in 10 minutes. Try again later.');
    return { limitedUntil, error };
  }
  let disposed = false;
  let working = false;
  let generation = 0;
  const patch = (next: Partial<HostedAccountFlowState<C> & CodeState>) => {
    if (!disposed) state.setState((current) => ({ ...current, ...next }));
  };
  const read = () => state.state;
  const failureMessage = (failure: unknown, fallback: string) =>
    failure instanceof TypeError
      ? t('identity.hosted.cantReach', "Po can't reach Po Cloud. Check your connection and try again.")
      : failure instanceof Error
        ? failure.message
        : fallback;

  /** Moves to where this bootstrap leaves the person. `restore` reuses a saved host instead of connecting again. */
  async function advance(next: HostedBootstrap, restore = false, workspaceId?: string): Promise<void> {
    if (disposed) return;
    const attempt = generation;
    patch({ bootstrap: next, workspaceChoices: undefined, cloud: undefined });
    if (next.pendingOrgId && next.session) {
      const active = await host.account.chooseTeam(next, next.pendingOrgId);
      if (disposed || generation !== attempt) return;
      return advance(active, restore);
    }
    const session = next.session;
    if (!session) return patch({ page: read().page === 'welcome' ? 'welcome' : 'email', cloud: undefined });
    if (session.needsOrg || !session.org) return patch({ page: 'team', cloud: undefined });
    const workspaces = workspaceList(next);
    if (workspaces.length > 1 && !workspaceId) return patch({ workspaceChoices: workspaces });
    const selected = workspaceId ? workspaces.find((item) => item.id === workspaceId) : workspaces[0];
    if (!selected)
      throw new Error(
        t('identity.hosted.settingUpTeam', 'Po Cloud is still setting up your team. Try again in a moment.'),
      );
    next = { ...next, workspace: selected };
    const saved = restore ? await host.saved(next, selected) : undefined;
    if (disposed || generation !== attempt) return;
    if (saved !== undefined) await host.useSaved?.(saved);
    const cloud = saved ?? (await host.connect(next));
    if (disposed || generation !== attempt) return;
    patch({ page: 'cloud', cloud, teamName: '' });
  }

  async function act(action: string): Promise<void> {
    const { bootstrap: current, email, code, teamName, reconciling } = read();
    const attempt = generation;
    const stale = () => disposed || generation !== attempt;
    if (reconciling && ['send-email', 'verify-email'].includes(action)) action = 'retry';
    if (action === 'scan') return host.onScan();
    if (action === 'methods') return host.onOwnServer();
    // Stepping back from the code page drops the old code, so a fresh send starts empty.
    if (action === 'cloud-sign-in' || action === 'Email code')
      return patch({ page: 'email', code: '', reconciling: false });
    if (action === 'welcome')
      return patch({ page: options.firstRun ? 'welcome' : 'email', code: '', reconciling: false });
    if (action === 'send-email') {
      if (!email.trim()) throw new Error(t('identity.hosted.enterEmail', 'Enter your email first.'));
      const limit = sendLimit(email);
      if (limit) return patch(limit);
      if (hostedCodeStatus(read()).resendIn) return patch({ page: 'email-code' });
      await host.account.sendCode(current, email.trim());
      if (!stale()) patch({ page: 'email-code', code: '', sentAt: Date.now() });
      return;
    }
    if (action === 'verify-email') {
      if (!code.trim()) throw new Error(t('identity.hosted.enterCode', 'Enter the code from your email.'));
      if (!hostedCodeStatus({ ...read(), busy: false }).canVerify)
        throw new Error(t('identity.hosted.incompleteCode', 'Enter a current six-digit code.'));
      await host.account.signInWithCode(current, email.trim(), code);
      if (stale()) return;
      patch({ code: '', reconciling: true, sentAt: undefined });
      action = 'retry';
    }
    if (action.startsWith('workspace:') && read().workspaceChoices) {
      const id = action.slice('workspace:'.length);
      const next = await host.account.discover(current.issuer);
      if (stale()) return;
      if (
        !next ||
        next.issuer !== current.issuer ||
        next.session?.userId !== current.session?.userId ||
        next.session?.org !== current.session?.org
      )
        throw new Error(t('identity.hosted.checkSession', 'Could not confirm this account. Check sign-in again.'));
      const authorized = workspaceList(next);
      if (!authorized.some((item) => item.id === id)) {
        patch({ bootstrap: next, workspaceChoices: authorized.length ? authorized : undefined });
        if (!authorized.length)
          throw new Error(
            t('identity.hosted.settingUpTeam', 'Po Cloud is still setting up your team. Try again in a moment.'),
          );
        return;
      }
      return advance(next, true, id);
    }
    if (action === 'create-team') {
      let created: HostedBootstrap;
      try {
        created = await host.account.createTeam(current, teamName);
      } catch (failure) {
        if (stale()) return;
        const checked = await host.account.discover(current.issuer);
        if (stale()) return;
        if (
          checked?.session &&
          checked.session.userId === current.session?.userId &&
          (checked.pendingOrgId || checked.session.orgs.length)
        )
          return advance(checked);
        throw failure;
      }
      if (!stale()) await advance(created);
      return;
    }
    if (action.startsWith(TEAM_ACTION)) {
      const org = action.slice(TEAM_ACTION.length);
      const next = await host.account.chooseTeam(current, org);
      if (stale()) return;
      if (
        next.issuer !== current.issuer ||
        next.session?.userId !== current.session?.userId ||
        next.session?.org !== org
      )
        throw new Error(t('identity.hosted.checkSession', 'Could not confirm this account. Check sign-in again.'));
      await advance(next, !!current.session?.org);
      return;
    }
    if (action === 'retry') {
      const next = await host.account.discover(current.issuer);
      if (stale()) return;
      if (
        read().reconciling &&
        (!next?.session ||
          next.issuer !== current.issuer ||
          next.session.email.toLowerCase() !== email.trim().toLowerCase())
      )
        throw new Error(t('identity.hosted.checkSession', 'Could not confirm this account. Check sign-in again.'));
      if (!next) throw new Error(t('identity.hosted.notReachable', 'Po Cloud is not reachable here right now.'));
      await advance(next);
      if (!stale()) patch({ reconciling: false });
      return;
    }
    if (action === 'sign-out') {
      await host.account.signOut(current);
      await host.forget(current.issuer);
      return patch({
        bootstrap: { ...current, session: null, workspace: null, workspaces: undefined, pendingOrgId: undefined },
        workspaceChoices: undefined,
        cloud: undefined,
        page: options.firstRun ? 'welcome' : 'email',
        code: '',
        teamName: '',
        sentAt: undefined,
        reconciling: false,
        notice: t('identity.hosted.signedOut', 'Signed out of Po Cloud on this phone.'),
      });
    }
  }

  async function run(action: string): Promise<void> {
    if (working || disposed) return;
    const attempt = generation;
    working = true;
    patch({ busy: true, error: undefined, notice: undefined });
    try {
      await act(action);
    } catch (failure) {
      if (disposed || attempt !== generation) return;
      if (failure && typeof failure === 'object' && 'status' in failure && failure.status === 429) {
        if (action === 'send-email' && !read().reconciling) {
          const email = read().email.trim().toLowerCase();
          if ('inboxLimited' in failure && failure.inboxLimited === true) inboxUntil.set(email, Date.now() + 600_000);
          else if ('retryAfter' in failure && typeof failure.retryAfter === 'number' && failure.retryAfter > 0)
            networkUntil = Date.now() + failure.retryAfter * 1000;
          const limit = sendLimit(email);
          if (limit) return patch(limit);
        }
        return patch({
          error: t('identity.hosted.rateLimited', 'Too many requests. Wait a few minutes and try again.'),
        });
      }
      const message = failureMessage(
        failure,
        t('identity.hosted.requestFailed', 'Po could not finish this request. Try again.'),
      );
      if (/cancel/iu.test(message))
        patch({ notice: t('identity.hosted.cancelled', 'Cancelled. You can try again whenever you are ready.') });
      else patch({ error: message });
    } finally {
      if (attempt === generation) {
        working = false;
        patch({ busy: false });
      }
    }
  }

  return {
    state,
    run,
    /** Picks up where this device's session is: signed out, choosing a team, or already in one. */
    start(): void {
      const attempt = ++generation;
      disposed = false;
      working = true;
      patch({ busy: true });
      void advance(read().bootstrap, true)
        .catch((failure: unknown) => {
          if (attempt !== generation) return;
          patch({
            error: failureMessage(failure, t('identity.hosted.restoreFailed', 'Could not restore Po Cloud.')),
          });
        })
        .finally(() => {
          if (attempt !== generation) return;
          working = false;
          patch({ busy: false });
        });
    },
    dispose(): void {
      generation++;
      disposed = true;
    },
    setEmail(email: string) {
      if (email.trim() === read().email.trim()) return patch({ email });
      generation++;
      working = false;
      patch({
        email,
        busy: false,
        code: '',
        sentAt: undefined,
        reconciling: false,
        error: undefined,
        limitedUntil: undefined,
        ...sendLimit(email),
        ...(read().page === 'email-code' ? { page: 'email' } : {}),
      });
    },
    setCode(value: string) {
      if (disposed || working || read().reconciling || read().page !== 'email-code') return;
      const code = value.replace(/\D/gu, '').slice(0, 6);
      if (code === read().code) return;
      patch({ code, error: undefined });
      if (hostedCodeStatus(read()).canVerify) void run('verify-email');
    },
    setTeamName: (teamName: string) => patch({ teamName }),
  };
}

export type HostedAccountFlow = ReturnType<typeof createHostedAccountFlow>;
