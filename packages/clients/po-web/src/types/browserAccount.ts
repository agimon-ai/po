import type {
  CloudAccount,
  CloudAccountStatus,
  CloudAccountStore,
  CloudSignInStart,
} from '@agimon-ai/po-identity/desktopAccount';

export interface BrowserAccountState {
  account: CloudAccountStatus;
  pending?: CloudSignInStart;
  error?: string;
}

export interface BrowserAccountOptions {
  issuer: string;
  fetch?: typeof fetch;
  store?: CloudAccountStore;
  onChanged?: () => void;
  onError?: (error: unknown) => void;
}

/** One registered issuer's local browser account. No account cookie is part of its browser-facing contract. */
export interface BrowserAccount {
  begin(): Promise<CloudSignInStart>;
  state(): Promise<BrowserAccountState>;
  restore(): Promise<CloudAccountStatus>;
  cancel(): Promise<void>;
  signOut(): Promise<void>;
  listOrgPlugins: CloudAccount['listOrgPlugins'];
  uploadPersonalPlugin: CloudAccount['uploadPersonalPlugin'];
  downloadOrgPlugin: CloudAccount['downloadOrgPlugin'];
  enrollmentRequest?: CloudAccount['enrollmentRequest'];
  pairingProof: CloudAccount['pairingProof'];
  team: CloudAccount['team'];
  close(options?: { preserveCredential?: boolean }): Promise<void>;
}
