import type { AccountPage } from '../../constants/accountPages';
import type { HostedAccount } from '../hostedAccount';
import type { HostedBootstrap, HostedTeam, HostedWorkspace } from '../hostedAccount/type';

/** What the phone lends hosted sign-in: where it is, and how to keep and connect the Po Cloud host. */
export interface HostedAccountFlowHost<C> {
  readonly account: Pick<
    HostedAccount,
    'discover' | 'sendCode' | 'verifyCode' | 'createTeam' | 'chooseTeam' | 'signOut'
  >;
  /** The Po Cloud host already saved for this person and team, if any. */
  readonly saved: (bootstrap: HostedBootstrap, selectedWorkspace: HostedWorkspace) => Promise<C | undefined>;
  /** Invoked only while this restore is still current. */
  readonly useSaved?: (host: C) => Promise<unknown>;
  /** Saves this person and team's Po Cloud host and connects it. Only called with a usable team. */
  readonly connect: (bootstrap: HostedBootstrap) => Promise<C>;
  /** Forgets every Po Cloud host this phone keeps for the issuer, after signing out. */
  readonly forget: (issuer: string) => Promise<unknown>;
  readonly onScan: () => void;
  /** Leaves hosted sign-in for choosing a self-hosted identity home. */
  readonly onOwnServer: () => void;
}

export interface HostedAccountFlowState<C> {
  page: Extract<AccountPage, 'welcome' | 'email' | 'email-code' | 'team' | 'cloud'>;
  email: string;
  code: string;
  teamName: string;
  busy: boolean;
  error?: string;
  notice?: string;
  bootstrap: HostedBootstrap;
  workspaceChoices?: readonly HostedWorkspace[];
  cloud?: C;
}

/** The data half of the phone's AccountView props for hosted Po Cloud. */
export interface HostedAccountViewModel {
  page: HostedAccountFlowState<unknown>['page'];
  firstRun: boolean;
  hosted: true;
  emailOtp: boolean;
  email: string;
  code: string;
  teamName: string;
  teamMode?: 'create' | 'choose';
  teams: readonly HostedTeam[];
  account?: { email: string; team: string };
  cloud?: { connected: boolean };
  busy: boolean;
  error?: string;
  notice?: string;
}
