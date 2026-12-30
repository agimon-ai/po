/** The `window.poDesktop.platform` a self-hosted Worker's shell sets (po-web `selfHostRuntime`). */
const SELF_HOST_PLATFORM = 'self-host';
/** The meta tag a hosted Po's gateway adds to its shell, naming its Team pages. */
const TEAM_META = 'meta[name="po-team"]';

export interface ShellBridge {
  platform?: string;
  cloud?: { signOut?: () => Promise<unknown> };
}

let captured: ShellBridge | undefined;

/**
 * The shell's platform and Cloud bridge, captured once by po-web's entrypoint. A Worker page builds its bridge in
 * memory and never writes `window.poDesktop`, so reading the global alone missed every hosted page.
 */
export function setShellBridge(next: ShellBridge | undefined): void {
  captured = next;
}

const bridge = (): ShellBridge | undefined =>
  captured ?? (typeof window === 'undefined' ? undefined : (window as { poDesktop?: ShellBridge }).poDesktop);

export type ProviderTargetMode = 'unresolved' | 'local' | 'self-host-owner' | 'hosted-org';

/** Whether this page is a self-hosted or hosted Po Worker's shell rather than a local cockpit. */
export function isSelfHostShell(): boolean {
  return bridge()?.platform === SELF_HOST_PLATFORM;
}

/** Whether a self-hosted or hosted Worker shell exposes an async cloud account bridge to settle. */
export function hasSelfHostCloudBridge(): boolean {
  return isSelfHostShell() && bridge()?.cloud !== undefined;
}

/**
 * Four-mode scope classification for Settings > Providers:
 * - `local`: local web or Po Desktop (even with a Team client bound)
 * - `unresolved`: self-host/hosted Worker whose account bootstrap has not settled yet (fail closed)
 * - `self-host-owner`: self-hosted Worker without Team pages (owner edits enabled)
 * - `hosted-org`: hosted Po Cloud org Worker (writes gated by Team role)
 */
export function resolveProviderTargetMode(input: {
  selfHost: boolean;
  hasTeamPage: boolean;
  accountSettled: boolean;
}): ProviderTargetMode {
  if (!input.selfHost) return 'local';
  if (!input.accountSettled) return 'unresolved';
  return input.hasTeamPage ? 'hosted-org' : 'self-host-owner';
}

/** The host's Team pages, when its shell names a same-origin path for them. */
export function teamPageUrl(
  doc: Pick<Document, 'querySelector'> | undefined = globalThis.document,
): string | undefined {
  const content = doc?.querySelector(TEAM_META)?.getAttribute('content') ?? '';
  return content.startsWith('/') && !content.startsWith('//') ? content : undefined;
}

/** The self-host bridge's sign-out, which ends the owner cookie and returns to the host's sign-in page. */
export function selfHostSignOut(): (() => Promise<unknown>) | undefined {
  const cloud = isSelfHostShell() ? bridge()?.cloud : undefined;
  const signOut = cloud?.signOut;
  return signOut ? () => signOut.call(cloud) : undefined;
}
