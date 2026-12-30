import type { PoHubSessionReservations, PoHubSessionService, PoPendingSessionSetup } from '../../schemas/hubChannel';
import type { SessionMcpCapabilitySnapshot, SessionToolSurface } from './sessionToolSurface';

/** Narrow session host surface needed by Session MCP routes without importing concrete HeadlessSessionHost. */
export interface SessionMcpHostHandlePort {
  readonly mcpSurface: SessionToolSurface;
  readonly runtime: {
    agentLocked(): boolean;
  };
  readonly host?: {
    inspectSessionMcp?(): SessionMcpCapabilitySnapshot | undefined;
  };
}

/** Narrow session entry needed by Session MCP routes without importing concrete HeadlessHubSession. */
export interface SessionMcpHubSessionPort {
  readonly id: string;
  readonly name: string;
  readonly parentSessionId?: string;
  readonly workspaceId?: string;
  readonly cwd: string;
  readonly host: SessionMcpHostHandlePort;
}

/** Narrow workspace entry needed by Session MCP routes. */
export interface SessionMcpHubWorkspacePort {
  readonly id: string;
  readonly root: string;
}

/** Narrow hub event union consumed by Session MCP routes. */
export type SessionMcpHubEvent =
  | { readonly kind: 'upsert'; readonly session: SessionMcpHubSessionPort }
  | { readonly kind: 'removed'; readonly sessionId: string }
  | {
      readonly kind:
        | 'dormant_changed'
        | 'workspace_upsert'
        | 'workspace_removed'
        | 'compositions'
        | 'revisions'
        | 'channel'
        | 'frame'
        | 'deleted'
        | 'workspace_deleted';
    };

/** Narrow hub capability port for Session MCP routes without importing concrete HeadlessHub. */
export interface SessionMcpHubPort {
  readonly sessionService: PoHubSessionService;
  readonly computerUse?: {
    ownsSession?(sessionId: string): boolean;
  };
  snapshot(): readonly SessionMcpHubSessionPort[];
  session(sessionId: string): SessionMcpHubSessionPort | undefined;
  workspaces(): readonly SessionMcpHubWorkspacePort[];
  onEvent(listener: (event: SessionMcpHubEvent) => void): () => void;
  bumpRevision?(reason?: string): void;
  setPendingSessionSetups?(sessionId: string, pending: readonly PoPendingSessionSetup[]): void;
}

/**
 * Which requests belong to Session MCP (Po acting as an MCP server). The remote gateway and the headless server
 * read these to decide what is public, what is host-only and what a phone may manage, without owning the routes.
 */
export interface PoSessionMcpRouteChecks {
  /** The MCP endpoint and its OAuth routes, which authenticate themselves. */
  isPublicRoute(method: string, pathname: string): boolean;
  /** Any Session MCP management route under a session. */
  isHostRoute(pathname: string): boolean;
  /** The management routes a paired phone may reach. */
  isPhoneRoute(method: string, pathname: string): boolean;
}

/** One headless server's Session MCP routes, bound to its hub. */
export interface PoSessionMcpHostRoutes {
  handlePublic(request: Request): Promise<Response | undefined>;
  handleHost(request: Request): Promise<Response | undefined>;
  readonly reservations: PoHubSessionReservations;
  closeSessionBinding(sessionId: string): Promise<void>;
  close(): Promise<void>;
}

export interface PoSessionMcpStartOptions {
  readonly headlessHub: SessionMcpHubPort;
  readonly isSessionPersisted?: (sessionId: string, cwd: string) => boolean;
  readonly onNotice?: (message: string) => void;
}

/** Session MCP as a composition root hands it to the headless server. Absent, no Session MCP route is served. */
export interface PoSessionMcpServer extends PoSessionMcpRouteChecks {
  start(options: PoSessionMcpStartOptions): Promise<PoSessionMcpHostRoutes>;
}
