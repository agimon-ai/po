import type {
  DeviceApprovalChallenge,
  DeviceApprovalStatus,
  DeviceRecoveryPending,
  IdentityDeviceStatus,
  IdentityProviders,
} from '@agimon-ai/po-core/native';

import type { AccountPage } from '../../constants/accountPages';
import type { AccountRecord } from '../accountTrust';
import type { PhoneAccount } from '../phoneAccount';
import type { PhoneHostRequest, PhonePairedHost } from '../phoneAccount/type';

/** A paired computer as the account screens show it. */
export interface FlowPairedHost extends PhonePairedHost {
  readonly origin: string;
  readonly label?: string;
  readonly displayName?: string;
  readonly accountDeviceKeyId?: string;
}

/** A saved Po Cloud host. The phone owns the record; the flow only reads who it belongs to. */
export interface FlowCloudHost {
  readonly person: { readonly issuer: string; readonly subject: string };
  readonly displayName?: string;
}

export interface RecoveredComputer {
  id: string;
  label: string;
  linked: boolean;
  pinned: boolean;
}

/** What the phone lends the account flow. Every method is a capability, never an account decision. */
export interface PhoneAccountFlowHost<C extends FlowCloudHost> {
  readonly account: Pick<
    PhoneAccount,
    'accountTrust' | 'createAccountClient' | 'selectedIdentityIssuer' | 'selectIdentityIssuer' | 'loadLocalAccount'
  >;
  /** The phone model, already trimmed for display. */
  readonly deviceModel: string;
  readonly loadHosts: () => Promise<readonly FlowPairedHost[]>;
  readonly associateHostAccount: (id: string) => Promise<void>;
  readonly hostRequest: (hostId: string) => PhoneHostRequest;
  readonly ensureCloudHost: (input: {
    origin: string;
    person: { issuer: string; subject: string };
    networkId: string;
    workspaceId?: string;
  }) => Promise<C>;
  readonly loadCloudHosts: () => Promise<readonly C[]>;
  readonly setCloudProviderKey: (host: C, apiKey: string | null) => Promise<unknown>;
  readonly copy: (text: string) => Promise<unknown>;
  /** Resolves true once camera access is granted, asking only when needed. */
  readonly cameraAllowed: () => Promise<boolean>;
  readonly onScan: () => void;
  /** Connects a saved Po Cloud host; the flow only creates the record. */
  readonly onUseCloud?: (host: C) => Promise<unknown>;
  /** Stops and forgets the Po Cloud hosts saved for an identity home that runs no Po Cloud. */
  readonly onForgetCloud?: (issuer: string) => Promise<unknown>;
  readonly now?: () => number;
}

export interface AccountFlowState<C extends FlowCloudHost> {
  page: AccountPage;
  /** First run's "Sign in with Po" leaves the welcome screen for the sign-in methods. */
  cloudSignIn: boolean;
  cloudHost?: C;
  providerKey: string;
  providers: IdentityProviders;
  deviceName: string;
  scanning: boolean;
  foreground: boolean;
  issuer: string;
  hubs: readonly FlowPairedHost[];
  recoveredHubs: readonly RecoveredComputer[];
  issuerDraft: string;
  email: string;
  code: string;
  busy: boolean;
  error?: string;
  errorCode?: 'sign-in-unreachable';
  notice?: string;
  record?: AccountRecord;
  status?: IdentityDeviceStatus;
  recoveryCode?: string;
  challenge?: DeviceApprovalChallenge;
  review?: DeviceApprovalStatus;
  pending?: DeviceRecoveryPending;
}

/** The data half of the phone's AccountView props. Callbacks stay with the phone. */
export interface AccountViewModel {
  page: AccountPage;
  firstRun: boolean;
  welcomeBack: boolean;
  signInUnavailable: boolean;
  issuer: string;
  issuerDraft: string;
  currentDeviceId?: string;
  hubs: readonly { id: string; label: string; linked: boolean; pinned?: boolean }[];
  providers: readonly string[];
  emailOtp: boolean;
  deviceName: string;
  assurance?: 'hardware' | 'software';
  recoveryCodeCreatedAt?: number | null;
  email: string;
  code: string;
  recoveryCode?: string;
  approvalCode?: string;
  dueAt?: string;
  signedIn: boolean;
  locked: boolean;
  devices?: IdentityDeviceStatus['devices'];
  busy: boolean;
  error?: string;
  notice?: string;
  cloud?: { connected: boolean; label?: string };
  /** False when the identity home runs no Po Cloud, so Account offers none. */
  cloudOffered: boolean;
  providerKey: string;
}
