/** The parts of an Electron IPC event the guard reads. `senderFrame` is null once the frame has navigated or gone. */
export interface IpcSenderEvent {
  readonly senderFrame: { readonly parent: unknown; readonly origin: string } | null;
}

/**
 * Admits a bridge call only from the cockpit's own top frame. An embedded frame or a page that navigated
 * elsewhere still has the preload, so the main process checks the actual sender, never the renderer's word.
 */
export function assertCockpitTopFrame(event: IpcSenderEvent, cockpitOrigin: string | undefined): void {
  const frame = event.senderFrame;
  if (frame === null || frame.parent !== null) throw new Error('Po Desktop refused a call from an embedded frame.');
  if (cockpitOrigin === undefined || frame.origin !== cockpitOrigin)
    throw new Error('Po Desktop refused a call from outside the cockpit.');
}

/** What a privileged call is about to do, worded for the native confirmation. */
export type ConfirmPrivilegedCall = (event: unknown, message: string) => Promise<boolean>;

interface CloudAccountCalls {
  signIn(): unknown;
  openSignIn(code?: string): unknown;
  waitForSignIn(code?: string): unknown;
  cancelSignIn(code?: string): unknown;
  signOut(): unknown;
  status(): unknown;
  switchTeam?(org: string): unknown;
  acceptIdentityChange?(org?: string): unknown;
  team(call: unknown): unknown;
  pairingProof(request: unknown): unknown;
}

const isTeamWrite = (call: unknown): boolean =>
  !(call !== null && typeof call === 'object' && (call as { method?: unknown }).method === 'GET');

/** The renderer's sign-in code, or none; anything else is not a code. */
const codeOf = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
/**
 * The renderer's Po Cloud bridge, by channel. Team writes and pairing proofs act on the account, so each
 * one waits for the person at this machine to allow it; a declined dialog refuses the call.
 */
export function cloudHandlers(
  cloudAccount: CloudAccountCalls,
  confirm: ConfirmPrivilegedCall,
): Record<string, (event: unknown, ...args: unknown[]) => unknown> {
  const refuse = (): never => {
    throw new Error('Po Desktop did not get permission for this account change.');
  };
  return {
    'po:cloud-sign-in': () => cloudAccount.signIn(),
    'po:cloud-open-sign-in': (_event, code) => cloudAccount.openSignIn(codeOf(code)),
    'po:cloud-wait-sign-in': (_event, code) => cloudAccount.waitForSignIn(codeOf(code)),
    'po:cloud-cancel-sign-in': (_event, code) => cloudAccount.cancelSignIn(codeOf(code)),
    'po:cloud-sign-out': () => cloudAccount.signOut(),
    'po:cloud-switch-team': async (event, org) => {
      if (!cloudAccount.switchTeam || typeof org !== 'string' || !org.trim()) return refuse();
      if (!(await confirm(event, 'Switch your Po Cloud team on this computer?'))) return refuse();
      return cloudAccount.switchTeam(org);
    },
    'po:cloud-accept-identity-change': async (event, org) => {
      if (!cloudAccount.acceptIdentityChange || (org !== undefined && (typeof org !== 'string' || !org.trim())))
        return refuse();
      if (!(await confirm(event, 'Continue with the new Po Cloud account on this computer?'))) return refuse();
      return cloudAccount.acceptIdentityChange(org);
    },
    'po:cloud-status': () => cloudAccount.status(),
    // The Team pages' calls; po-identity admits only Team routes and adds the session here, never in the renderer.
    'po:cloud-team': async (event, call) => {
      if (isTeamWrite(call) && !(await confirm(event, 'Allow the cockpit to change your Po Cloud team?'))) refuse();
      return await cloudAccount.team(call);
    },
    'po:account-pairing-proof': async (event, request) => {
      if (!(await confirm(event, 'Allow pairing a new device with your Po Cloud account?'))) refuse();
      return await cloudAccount.pairingProof(request);
    },
  };
}
