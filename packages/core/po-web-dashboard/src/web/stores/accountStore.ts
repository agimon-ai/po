import { Store } from '@tanstack/store';

import { dashboardLogger } from '../lib/dashboardLogger';

/** The signed-in state a host's sign-in bridge reports. Credentials never reach the page. */
export interface PoAccountStatus {
  signedIn: boolean;
  email?: string;
}

/** The full account Po Desktop reports, for Settings and the rail's card. */
export interface PoAccountDetails extends PoAccountStatus {
  org?: string;
  team?: string;
  issuer?: string;
  /** False for an account-only sign-in server. */
  cloud?: boolean;
}

/** Whether the last Po Cloud list answered; undefined before any list and for account-only servers. */
export type PoCloudReachability = 'ready' | 'unavailable';

/**
 * Sign in with Po, as the host offers it: Po Desktop's bridge today. The browser does the signing
 * in; `signIn` opens it and answers the code its page should show.
 */
export interface PoAccountBridge {
  status(): Promise<PoAccountStatus>;
  signIn(): Promise<{ code: string; url: string }>;
  openSignIn(): Promise<void>;
  waitForSignIn(): Promise<PoAccountStatus>;
  cancelSignIn(): Promise<void>;
  signOut(): Promise<PoAccountStatus>;
  /** Tells the page the host's account changed from elsewhere: another window, a sign-out, an expired session. */
  onChange?(listener: () => void): () => void;
}

export interface AccountState {
  /** Undefined where this Po cannot sign in to Po, so no account entry or sign-in step shows. */
  bridge?: PoAccountBridge;
  /** Opens the host's account page, where signing in shows its code and a signed-in person signs out. */
  openAccount?: () => void;
  /** False only while a bound bridge has not answered its first status; with no bridge there is nothing to wait for. */
  checked: boolean;
  status: PoAccountStatus;
  /** Set when another owner (Po Desktop's window controller) reads the bridge and pushes here through `syncAccount`. */
  pushed?: boolean;
  account?: PoAccountDetails;
  reachability?: PoCloudReachability;
  /** Derived owner key for isolating Po Cloud drafts across account switches and sign-out. */
  draftOwnerKey: string | null;
}

const SIGNED_OUT: PoAccountStatus = { signedIn: false };

function deriveDraftOwnerKey(status: PoAccountStatus, account?: PoAccountDetails): string | null {
  if (!status.signedIn) return null;
  const email = account?.email ?? status.email ?? 'signed-in';
  return [account?.issuer ?? '', account?.org ?? '', account?.team ?? '', email].join('|');
}

export const accountStore = new Store<AccountState>({
  checked: true,
  status: SIGNED_OUT,
  draftOwnerKey: null,
});

/** Counts refreshes so a slow, older answer never overwrites a newer one. */
let latestRefresh = 0;

/** Reads the bridge's status again, after a sign-in or sign-out somewhere else. A pushed store has one reader elsewhere. */
export async function refreshAccount(): Promise<void> {
  const { bridge, pushed } = accountStore.state;
  if (bridge === undefined || pushed) return;
  const refresh = ++latestRefresh;
  const current = () => refresh === latestRefresh && accountStore.state.bridge === bridge;
  try {
    const status = await bridge.status();
    if (current()) {
      accountStore.setState((state) => ({
        ...state,
        checked: true,
        status,
        draftOwnerKey: deriveDraftOwnerKey(status, status.signedIn ? state.account : undefined),
      }));
    }
  } catch (error) {
    dashboardLogger.warn('Account status unavailable.', { error });
    if (current()) accountStore.setState((state) => ({ ...state, checked: true }));
  }
}

/**
 * The host binds its bridge once at startup; the returned function unbinds it. With `pushed`, this store never reads
 * the bridge itself: the owner calls `syncAccount` with every result.
 */
export function bindAccount(
  bridge: PoAccountBridge | undefined,
  openAccount?: () => void,
  options: { pushed?: boolean } = {},
): () => void {
  const pushed = bridge !== undefined && options.pushed === true;
  accountStore.setState(() => ({
    bridge,
    openAccount,
    checked: bridge === undefined,
    status: SIGNED_OUT,
    pushed,
    draftOwnerKey: null,
  }));
  void refreshAccount();
  const unsubscribe = pushed ? undefined : bridge?.onChange?.(() => void refreshAccount());
  return () => {
    unsubscribe?.();
    if (accountStore.state.bridge === bridge) {
      accountStore.setState(() => ({ checked: true, status: SIGNED_OUT, draftOwnerKey: null }));
    }
  };
}

/** The pushed owner's latest result: the account, and whether its Po Cloud list answered. */
export function syncAccount(next: {
  checked: boolean;
  status: PoAccountStatus;
  account?: PoAccountDetails;
  reachability?: PoCloudReachability;
}): void {
  accountStore.setState((state) => ({
    ...state,
    checked: next.checked,
    status: next.status,
    account: next.account,
    reachability: next.reachability,
    draftOwnerKey: deriveDraftOwnerKey(next.status, next.account),
  }));
}

export interface ShellAccountBootstrapState {
  /** Undefined until a shell host reports whether its account bootstrap has settled. */
  settled?: boolean;
  orgName?: string;
  issuer?: string;
}

/** Bootstrap settlement state reported by the hosting shell (such as TemplateHost on a Worker). */
export const shellAccountBootstrapStore = new Store<ShellAccountBootstrapState>({});

export function setShellAccountBootstrap(next: ShellAccountBootstrapState): void {
  shellAccountBootstrapStore.setState(() => next);
}

export function resetShellAccountBootstrap(): void {
  shellAccountBootstrapStore.setState(() => ({}));
}

export async function signOutAccount(): Promise<void> {
  const { bridge } = accountStore.state;
  if (bridge === undefined) return;
  const status = await bridge.signOut();
  accountStore.setState((state) => {
    const nextAccount = status.signedIn ? state.account : undefined;
    return {
      ...state,
      status,
      account: nextAccount,
      reachability: undefined,
      draftOwnerKey: deriveDraftOwnerKey(status, nextAccount),
    };
  });
}
