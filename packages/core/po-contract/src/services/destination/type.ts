/**
 * Who reads the path. `/session/a/b` is session `a` with tab `b` on a local host, but host `a` and session `b`
 * in Po Cloud, so every reader has to say which one it is.
 */
export type DestinationLayout = 'local' | 'cloud';

export interface SessionDestination {
  readonly kind: 'session';
  readonly sessionId: string;
  /** The host that owns the session. Never contains a slash. Required for a tab to survive the `cloud` layout. */
  readonly hostId?: string;
  readonly tabId?: string;
}

/** The only destination a push, Live Activity or app link names: one session on one host. */
export type ActivityDestination = SessionDestination & { readonly hostId: string };

/**
 * Where a URL or a tap asks an app to go. Pairing and invitation links are left out because they carry credentials.
 * A parsed destination is untrusted: check its host and authorize its ids before acting on it.
 */
export type Destination =
  | { readonly kind: 'home' }
  | { readonly kind: 'quickChat' }
  | { readonly kind: 'orgChart' }
  | SessionDestination
  | { readonly kind: 'workspace'; readonly workspaceId: string }
  | { readonly kind: 'settings'; readonly section?: string; readonly workspaceId?: string }
  | { readonly kind: 'page'; readonly pageId: string; readonly workspaceId?: string }
  | { readonly kind: 'plugins'; readonly pluginId?: string; readonly workspaceId?: string }
  | { readonly kind: 'organization'; readonly section?: 'members' | 'invitations' };

export type DestinationKind = Destination['kind'];
