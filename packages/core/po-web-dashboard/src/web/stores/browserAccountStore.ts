import type { DeviceApprovalStatus } from '@agimon-ai/po-core/native';
import { Store } from '@tanstack/store';

export interface PoBrowserAccountOwner {
  issuer: string;
  subject: string;
  email?: string;
}

export interface PoBrowserSignIn {
  url: string;
  code: string;
}

/** This computer's Po Cloud account, as its local Po Web server reports it. */
export interface PoBrowserAccountState {
  account: Partial<PoBrowserAccountOwner> & { signedIn: boolean; verified?: boolean };
  pending?: PoBrowserSignIn;
  nonOwner?: boolean;
}

/** Browser registration calls, as the host lends them: po-identity's account trust over this browser's own key. */
export interface PoBrowserAccountClient {
  read(): Promise<PoBrowserAccountState>;
  signIn(): Promise<PoBrowserSignIn>;
  register(
    owner: PoBrowserAccountOwner,
    code?: string,
  ): Promise<{ code?: string; recovery?: string; linked?: boolean }>;
  review(
    owner: PoBrowserAccountOwner,
    code: string,
  ): Promise<{ review: DeviceApprovalStatus; approve(): Promise<void> }>;
}

/** Undefined where this host cannot register browsers, so the enrollment controls do not show. */
export const browserAccountStore = new Store<{ client?: PoBrowserAccountClient }>({});

/** The host binds the browser account client once at startup; the returned function unbinds it. */
export function bindBrowserAccount(client: PoBrowserAccountClient): () => void {
  browserAccountStore.setState(() => ({ client }));
  return () => {
    if (browserAccountStore.state.client === client) browserAccountStore.setState(() => ({}));
  };
}
