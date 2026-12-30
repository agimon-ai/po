export type WorkspaceDecisionBoundaryAuthor =
  | { readonly kind: 'owner' }
  | { readonly kind: 'member'; readonly sessionId: string };

export interface WorkspaceRecord {
  id: string;
  root: string;
  /** Server-owned backing scope for sessions created without choosing a workspace. */
  kind?: 'session';
  /** Display name chosen when the workspace was added; the folder basename stands in when absent. */
  name?: string;
  /** Immutable config declaration key, independent of the display name. */
  declaration?: string;
  /** Stable git marker token shared by sibling workspaces. */
  repositoryId?: string;
  /** Custom instructions for this workspace's main sessions. */
  instructions?: string;
  /**
   * The sandbox provider id that runs this workspace; absent means it runs locally. `add` keeps the stored
   * value when the incoming record's `sandbox` is undefined; `setSandbox` is the only way to change or clear it.
   */
  sandbox?: string;
  /**
   * Plain-text description of which decisions belong to this workspace seat. Host-owned metadata (authored by
   * the owner or the live foreground incumbent coordinator of this workspace), never read from git.
   */
  decisionBoundary?: string;
  /** Monotonic revision bumped on every decisionBoundary set or clear for optimistic concurrency checks. */
  decisionBoundaryRevision?: number;
  /** Host-derived author provenance persisted atomically with `decisionBoundary` and cleared when it clears. */
  decisionBoundaryAuthor?: WorkspaceDecisionBoundaryAuthor;
  /**
   * Monotonic nomination epoch stored outside `coordination` so removing and reapproving a repository chart
   * never resets or reuses a prior epoch.
   */
  delegationAuthorityEpoch?: number;
  /**
   * Owner approval of this workspace as its repository's coordinator: the exact member workspace ids and optional
   * single delegation-authority nominee. Host-owned, never read from the repository.
   */
  coordination?: WorkspaceCoordinationApproval;
}

export interface WorkspaceCoordinationApproval {
  root: string;
  members: string[];
  /** Monotonic revision of this approved chart's membership and nomination state. */
  coordinationRevision?: number;
  /** Optional single workspace seat in this approved chart nominated for optional human escalation. */
  delegationAuthorityWorkspaceId?: string;
}

export type SetDecisionBoundaryResult =
  | { readonly ok: true; readonly record: WorkspaceRecord }
  | { readonly ok: false; readonly reason: 'not_found' | 'stale'; readonly currentRevision?: number };

export type SetDelegationAuthorityResult =
  | { readonly ok: true; readonly record: WorkspaceRecord }
  | {
      readonly ok: false;
      readonly reason: 'not_found' | 'not_coordinator' | 'ineligible' | 'stale';
      readonly currentRevision?: number;
    };

export interface WorkspaceRegistry {
  list(): readonly WorkspaceRecord[];
  add(record: WorkspaceRecord): Promise<void>;
  remove(id: string): Promise<void>;
  /** Sets the sandbox provider of a recorded workspace, or clears it with `undefined`. Unknown ids are ignored. */
  setSandbox(id: string, sandbox: string | undefined): Promise<void>;
  /** Sets or clears workspace instructions. Unknown ids are ignored. */
  setInstructions(id: string, instructions: string | undefined): Promise<void>;
  /** Sets or clears a coordination approval, advancing delegationAuthorityEpoch monotonically. Unknown ids are ignored. */
  setCoordination(id: string, coordination: WorkspaceCoordinationApproval | undefined): Promise<void>;
  /** Sets or clears a workspace's plain-text decisionBoundary with optional CAS revision check. */
  setDecisionBoundary(
    id: string,
    decisionBoundary: string | null,
    author: WorkspaceDecisionBoundaryAuthor,
    expectedRevision?: number,
  ): Promise<SetDecisionBoundaryResult>;
  /** Sets or clears the single optional delegationAuthorityWorkspaceId on an approved coordinator chart. */
  setDelegationAuthority(
    id: string,
    nomineeWorkspaceId: string | null,
    expectedCoordinationRevision?: number,
  ): Promise<SetDelegationAuthorityResult>;
  /** Runs an async multi-store critical section while holding workspaces.json.lock (always acquire before SQLite). */
  withLock<T>(
    fn: (tx: {
      readonly latest: readonly WorkspaceRecord[];
      setCoordination(
        id: string,
        coordination: WorkspaceCoordinationApproval | undefined,
      ): Promise<WorkspaceRecord | undefined>;
      setDecisionBoundary(
        id: string,
        decisionBoundary: string | null,
        author: WorkspaceDecisionBoundaryAuthor,
        expectedRevision?: number,
      ): Promise<SetDecisionBoundaryResult>;
      setDelegationAuthority(
        id: string,
        nomineeWorkspaceId: string | null,
        expectedCoordinationRevision?: number,
      ): Promise<SetDelegationAuthorityResult>;
    }) => Promise<T>,
  ): Promise<T>;
}

export interface WorkspaceRegistryOptions {
  directory: string;
  onNotice?: (message: string) => void;
}

export interface WorkspaceIdentity {
  readonly id: string;
  /** The workspace root. Differs from the checkout when the checkout joins an existing workspace. */
  readonly root: string;
  /** The recorded root no longer exists and this checkout takes its place. */
  readonly moved: boolean;
}

export interface WorkspaceIdentityInput {
  readonly records: readonly WorkspaceRecord[];
  readonly checkoutRoot: string;
  readonly marker?: string;
  readonly declaration?: string;
  readonly newId?: () => string;
}
