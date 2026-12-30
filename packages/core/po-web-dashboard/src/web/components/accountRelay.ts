import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';
import { Data, Effect } from 'effect';
import { useEffect } from 'react';

import { accountStore, type PoAccountDetails, type PoAccountBridge } from '../stores/accountStore';
import type { AccountSnapshot, TeamChoice } from './AccountJourney';

export interface ReviewWorkspace {
  workspaceId: string;
  sessions: { sessionId: string; title: string }[];
}
export interface SelectedWorkspace {
  workspaceId: string;
  sessionIds: readonly string[];
}

// Security validation is pending. Never enable this through a URL, plugin or local setting.
export const ACCOUNT_JOURNEY_ENABLED = false;
interface VerifiedAccount extends PoAccountDetails {
  verified?: boolean;
  subject?: string;
  orgs?: readonly TeamChoice[];
}
interface DesktopBridge extends Pick<PoAccountBridge, 'status'> {
  switchTeam?: (org: string) => Promise<VerifiedAccount>;
}
interface RelayState {
  host?: string;
  linked: boolean;
  origin?: string;
  subject?: string;
  org?: string;
}
interface Grant {
  review?: { account: string; team: string; computer: string; workspaces: ReviewWorkspace[] };
  enabled: boolean;
  link?: string;
  scope?: { workspaces: SelectedWorkspace[] };
}
interface Snapshot extends AccountSnapshot {
  account: VerifiedAccount;
  selection?: SelectedWorkspace[];
  inventory?: ReviewWorkspace[];
}

export function relaySnapshot(account: VerifiedAccount, state?: RelayState, grant?: Grant): Snapshot | undefined {
  if (!account.signedIn || !account.verified || !account.email || !account.issuer || !account.subject || !account.org)
    return;
  const base = {
    account,
    email: account.email,
    name: account.email.split('@')[0] || account.email,
    team: { name: account.team || account.org, org: account.org },
    teams: account.orgs ?? [],
    count: 0,
  };
  const unknown = { ...base, access: 'unknown' as const };
  if (!state || !grant || typeof grant.enabled !== 'boolean') return unknown;
  if (state.linked === false && !grant.link && !grant.enabled) return { ...base, access: 'unlinked', selection: [] };
  if (
    state.linked !== true ||
    !grant.link ||
    !state.host ||
    grant.review?.computer !== state.host ||
    grant.review.account !== account.subject ||
    grant.review.team !== account.org ||
    state.org !== account.org ||
    state.subject !== account.subject ||
    state.origin !== account.issuer
  )
    return unknown;
  const inventory = grant.review.workspaces;
  if (
    !Array.isArray(inventory) ||
    !inventory.every(
      (w) =>
        typeof w?.workspaceId === 'string' &&
        Array.isArray(w.sessions) &&
        w.sessions.every((s) => typeof s?.sessionId === 'string' && typeof s.title === 'string'),
    )
  )
    return unknown;
  if (!grant.enabled) return { ...base, inventory, access: 'off', selection: [] };
  const selection = grant.scope?.workspaces;
  if (
    !Array.isArray(selection) ||
    !selection.length ||
    !selection.every(
      (w) =>
        typeof w?.workspaceId === 'string' &&
        Array.isArray(w.sessionIds) &&
        w.sessionIds.every((id) => typeof id === 'string'),
    )
  )
    return unknown;
  return { ...base, inventory, access: 'on', selection, count: selection.reduce((n, w) => n + w.sessionIds.length, 0) };
}

const snapshot = new Store<Snapshot | undefined>(undefined);
let subscribers = 0;
let pending: AbortController | undefined;
function refresh() {
  pending?.abort();
  const account = accountStore.state.account;
  snapshot.setState(() => relaySnapshot(account ?? { signedIn: false }));
  if (!account || !snapshot.state) return;
  const controller = new AbortController();
  pending = controller;
  async function read(path: string) {
    const response = await browserTransport.fetch('/api/remote/relay/' + path, {
      cache: 'no-store',
      signal: controller.signal,
      headers: { 'x-po-csrf': '1' },
    });
    if (!response.ok) throw new Error();
    return response.json();
  }
  void Promise.all([read('state'), read('grant')])
    .then(([state, grant]) => relaySnapshot(account, state, grant))
    // An unavailable grant is unknown, not proof that access is off.
    .catch(() => relaySnapshot(account))
    .then((next) => {
      if (!controller.signal.aborted && accountStore.state.account === account) snapshot.setState(() => next);
    });
}
export function useAccountRelay() {
  const account = useStore(accountStore, (state) => state.account);
  const current = useStore(snapshot);
  useEffect(() => {
    if (!ACCOUNT_JOURNEY_ENABLED || !accountStore.state.bridge) return;
    if (++subscribers === 1) {
      window.addEventListener('po:account-relay-changed', refresh);
      window.addEventListener('focus', refresh);
    }
    if (snapshot.state?.account !== account) refresh();
    return () => {
      if (--subscribers === 0) {
        pending?.abort();
        window.removeEventListener('po:account-relay-changed', refresh);
        window.removeEventListener('focus', refresh);
        snapshot.setState(() => undefined);
      }
    };
  }, [account]);
  return ACCOUNT_JOURNEY_ENABLED && current?.account === account ? current : undefined;
}

export function openRelay() {
  if (ACCOUNT_JOURNEY_ENABLED) window.dispatchEvent(new CustomEvent('po:account-relay-open'));
}
class AccountRelayError extends Data.TaggedError('AccountRelayError')<{}> {}
export function stopBeforeSwitch() {
  return Effect.runPromise(
    Effect.callback<boolean, AccountRelayError>((resume) => {
      if (!ACCOUNT_JOURNEY_ENABLED) {
        resume(Effect.fail(new AccountRelayError()));
        return;
      }
      const timer = window.setTimeout(() => resume(Effect.fail(new AccountRelayError())), 120000);
      const finish = (stopped: boolean) => {
        window.clearTimeout(timer);
        resume(Effect.succeed(stopped));
      };
      window.dispatchEvent(
        new CustomEvent('po:account-relay-open', {
          detail: { stop: true, onStopped: () => finish(true), onCancel: () => finish(false) },
        }),
      );
      return Effect.sync(() => {
        window.clearTimeout(timer);
      });
    }),
  );
}

/** Revalidate the original account and membership after any asynchronous stop prompt. */
export async function switchVerifiedTeam(
  bridge: DesktopBridge,
  source: VerifiedAccount,
  org: string,
  current: () => boolean,
) {
  if (!bridge.switchTeam || !source.subject || !source.issuer || !source.verified || !current()) throw new Error();
  const live: VerifiedAccount = await bridge.status();
  if (
    !current() ||
    !live.verified ||
    !live.signedIn ||
    live.issuer !== source.issuer ||
    live.subject !== source.subject ||
    live.org !== source.org ||
    !live.orgs?.some((team) => team.org === org)
  )
    throw new Error();
  const next = await bridge.switchTeam(org);
  if (
    !next.verified ||
    !next.signedIn ||
    next.issuer !== source.issuer ||
    next.subject !== source.subject ||
    next.org !== org
  )
    throw new Error();
}
