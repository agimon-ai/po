import type { OpenSessionRecord } from '@agimon-ai/po-core/history';
import type { PoHubSessionSelection, PoSessionAssistant, PoWorkspaceReportsTo } from '@agimon-ai/po-core/hubChannel';

/** The persona every coordinator of one person shares. */
export interface CoordinatorSettings {
  readonly profile: string;
  readonly model?: string;
  readonly name: string;
}

export interface CoordinatorResult {
  readonly sessionId: string;
  readonly created: boolean;
}

export type CoordinatorAddResult = CoordinatorResult | { readonly profileRequired: true; readonly error: string };

export interface CoordinatorWorkspace {
  readonly id: string;
  readonly kind?: 'session';
  readonly root: string;
  readonly name?: string;
  readonly available?: boolean;
  readonly sandbox?: string;
  /** The owner-approved repository coordinator this workspace reports to. */
  readonly reportsTo?: PoWorkspaceReportsTo;
}

export interface CoordinatorLiveSession {
  readonly id: string;
  readonly name?: string;
  readonly workspaceId?: string;
  readonly sessionProvenance?: string;
  readonly parentSessionId?: string;
  readonly createdAt: string;
  readonly bot?: PoSessionAssistant;
  readonly profile?: { readonly name: string };
}

export interface CoordinatorCreateRequest {
  readonly name: string;
  readonly sessionProvenance?: string;
  readonly selection?: PoHubSessionSelection;
  readonly model?: string;
}

export interface CoordinatorServiceOptions {
  liveSessions(): readonly CoordinatorLiveSession[];
  /** Every open-session record this host keeps, live or dormant. */
  records(): readonly OpenSessionRecord[];
  saveRecord(record: OpenSessionRecord): boolean | Promise<boolean>;
  workspaces(): readonly CoordinatorWorkspace[];
  revive(record: OpenSessionRecord): Promise<void>;
  /** A session in the general (`kind: 'session'`) workspace, in a folder the host allocates. */
  createGeneral(request: CoordinatorCreateRequest): Promise<{ sessionId: string }>;
  createInWorkspace(
    workspace: CoordinatorWorkspace,
    request: CoordinatorCreateRequest,
    assertCommit?: () => void,
  ): Promise<{ sessionId: string }>;
  prompt(sessionId: string, text: string): Promise<unknown>;
  /** The profile catalog's default under this root, or the personal one when no root is given. */
  defaultProfile(root?: string): string | undefined | Promise<string | undefined>;
  /** Validates a request-local choice through the host profile resolver before creation. */
  validateProfile?(profile: string, workspace?: CoordinatorWorkspace): Promise<void>;
  /** Closes a live session and reopens it under the same id with this provenance, and this profile when given. */
  reopen(
    sessionId: string,
    role: { sessionProvenance?: string; profile?: string; assistant: PoSessionAssistant | null },
  ): Promise<void>;
  now?(): number;
  notice(message: string): void;
}

export interface CoordinatorService {
  /**
   * Finds the oldest live or dormant coordinator of the target (`'home'` or a workspace id), revives it, or creates
   * one. Single-flight per target.
   */
  ensureCoordinator(target: string, settings: CoordinatorSettings): Promise<CoordinatorResult>;
  /** Ensures the home coordinator only; workspaces get their own coordinator through an explicit add. */
  ensureHome(settings: CoordinatorSettings): Promise<CoordinatorResult>;
  /** Validate source scope and spend the shared start budget once per remote attempt. Returns the admitted workspace. */
  reserveRemoteStart?(
    coordinatorSessionId: string,
    request: { name: string; brief: string; workspaceId?: string; attemptId: string },
  ): string | Promise<string>;
  /** Starts a briefed session in the caller's scope, or an uncoordinated workspace targeted by the home coordinator. */
  startSession(
    coordinatorSessionId: string,
    request: { name: string; brief: string; workspaceId?: string },
  ): Promise<{ sessionId: string; promptError?: string; goal?: boolean }>;
  /**
   * The person's explicit add: the home coordinator when no workspace is named, else that workspace's. The persona
   * is the explicit profile when supplied, else the home coordinator's when recorded, else the default profile.
   */
  add(workspaceId?: string, profile?: string): Promise<CoordinatorAddResult>;
  /**
   * Promotes a session to its workspace's coordinator, demoting any other one, or demotes it. A live session
   * restarts to take on its role; a dormant one being demoted only has its record rewritten.
   * A review binds the target workspace and complete set of current coordinator IDs before any change.
   */
  setRole(
    sessionId: string,
    coordinator: boolean,
    review?: { workspaceId: string; coordinatorSessionIds: readonly string[] },
    assistant?: boolean,
  ): Promise<void | { conflict: string }>;
}
