import type { PoHeadlessRefreshAxis } from './headless';
import { defineServiceContract } from './serverScope';

export const PO_HELP_WHEN = {
  state: { mode: 'help' },
  attribution: { kind: 'mode', name: 'help' },
} as const;

/** A host, workspace or session server package whose current build did not load, apply or stay healthy. */
export interface PoPackageFailureRecord {
  /** `host`, `workspace:<id>` or `session:<id>`. */
  readonly scope: string;
  readonly packageName: string;
  /**
   * `load`: its import or shape failed; `apply`: it loaded but did not install; `reconcile`: its restart after a
   * provider change failed while its prior generation kept serving; `runtime`: it mounted, then tripped its
   * probation and was rolled back; `rollback`: that rollback was refused (forward migrations) or failed.
   */
  readonly stage: 'load' | 'apply' | 'reconcile' | 'runtime' | 'rollback';
  readonly reason: string;
  /** `restored` when its previous build runs again, `lost` when that failed too, `none` when it had none. */
  readonly previous?: 'restored' | 'lost' | 'none';
  /** The reload identity of the build that failed. */
  readonly revision?: string;
  /** The generation number that failed, when known. */
  readonly generation?: number;
  /** The reload identity a probation rollback restored. */
  readonly rolledBackTo?: string;
  /** ISO time a later healthy build recovered the package. */
  readonly recoveredAt?: string;
  /** ISO time of the failure. */
  readonly at: string;
}

/** Host-provided record of package failures, cleared per package once a later build applies. */
export interface PoPackageHealth {
  failures(): readonly PoPackageFailureRecord[];
  /** Host-wide lifecycle observations. Omit unavailable signals rather than implying a healthy zero. */
  diagnostics?(): {
    readonly readiness?: 'pending' | 'ready' | 'failed';
    readonly retainedGenerations?: number;
    readonly unresolvedRetirements?: number;
    readonly probation?: number;
    readonly quarantine?: number;
    readonly persistenceDegraded?: boolean;
    readonly busy_host_restart_deferred?: boolean;
    readonly healthState?: 'healthy' | 'degraded' | 'failed';
  };
}

export const PO_PACKAGE_HEALTH_SERVICE = 'po/package-health';
export const PO_PACKAGE_HEALTH_CONTRACT = defineServiceContract<PoPackageHealth>()(PO_PACKAGE_HEALTH_SERVICE, {
  scope: 'host',
  description: 'Record package failures and clear them once a later build of the package applies.',
});

/** What one explicit package reload changed; `failed` packages keep their previous build when they had one. */
export interface PoSelfImproveReloadResult {
  readonly installed: readonly string[];
  readonly removed: readonly string[];
  readonly failed: readonly { readonly packageName: string; readonly reason: string }[];
  /** Packages whose build changed and swapped to a new generation. */
  readonly updated?: readonly string[];
  /** Packages whose reload identity did not change, so nothing remounted. */
  readonly unchanged?: readonly string[];
  /** Packages remounted because a contract they inject changed. */
  readonly reconciledConsumers?: readonly string[];
  /** Source or build output differs from the synced builds: the reload used what was last synced. */
  readonly syncNeeded?: boolean;
  readonly syncDriftReason?: string;
  /** A next step for the agent, such as running `selfImprove.sync()`. */
  readonly advisory?: string;
}

/** What one explicit sync staged; live scopes keep running until a reload. */
export interface PoSelfImproveSyncResult {
  readonly syncedRoots: readonly string[];
  /** Packages whose synced build differs from the generation live in the requested scope. */
  readonly changedPackages: readonly string[];
  readonly reloadRecommended: boolean;
  /** A next step for the agent, such as running `selfImprove.reload({ scope })`. */
  readonly advisory?: string;
}

/** Read-only drift report: per package, the live and the synced reload identity of one scope. */
export interface PoSelfImproveDrift {
  readonly scope: 'session' | 'workspace' | 'host';
  readonly packages: readonly {
    readonly packageName: string;
    readonly loaded: string | null;
    readonly built: string | null;
    /** A host removal binds approval to the installed identity, never to an unmeasured build. */
    readonly removalRevision?: string;
    readonly changed: boolean;
  }[];
  /** Source edits newer than the synced build output, when the host can tell. */
  readonly syncNeeded: boolean;
  readonly syncDriftReason?: string;
}

/** Host-provided reload of Po's own packages, which Help mode offers the main agent. Node hosts only. */
export interface PoSelfImprove {
  /**
   * Reloads one scope's packages from disk: changed and added ones install with per-package rollback,
   * ones no longer declared are disposed. `session` reloads that session between tool rounds;
   * `workspace` reloads that session's workspace.
   */
  reload(request: {
    readonly scope: 'session' | 'workspace' | 'host';
    readonly sessionId: string;
    /** Reload only these packages; the rest of the scope stays as it is. */
    readonly packages?: readonly string[];
    /**
     * Host scope only, and required there: the exact set of changed host packages with the reload identities the
     * person approved, from `status()`. Any missing, extra or different package refuses the reload.
     */
    readonly expectedRevisions?: Readonly<Record<string, string>>;
  }): Promise<PoSelfImproveReloadResult>;
  /**
   * Rebuilds and stages packages for new sessions without touching live scopes; reports what a reload would change.
   * Optional: hosts that predate the split leave it out.
   */
  sync?(request: {
    readonly scope: 'session' | 'workspace' | 'host';
    readonly sessionId: string;
    readonly packages?: readonly string[];
    readonly expectedRevisions?: Readonly<Record<string, string>>;
  }): Promise<PoSelfImproveSyncResult>;
  /** Read-only: what changed between the live and the synced builds of one scope. */
  status?(request: {
    readonly scope: 'session' | 'workspace' | 'host';
    readonly sessionId: string;
  }): Promise<PoSelfImproveDrift>;
  /**
   * Re-applies the session's current preset, domains or profile from config edited on disk,
   * keeping their names, between tool rounds.
   * ponytail: domain code-mode scripts load once when the session opens; reopen it for new ones.
   */
  refresh(request: { readonly sessionId: string; readonly axes: readonly PoHeadlessRefreshAxis[] }): Promise<void>;
}

export const PO_SELF_IMPROVE_SERVICE = 'po/self-improve';
export const PO_SELF_IMPROVE_CONTRACT = defineServiceContract<PoSelfImprove>()(PO_SELF_IMPROVE_SERVICE, {
  scope: 'host',
  description: "Reload Po's own packages from Help mode on Node hosts.",
});

/** What `selfImprove.propose` may change; profiles stay with `profileAdmin`. */
export const PO_IMPROVEMENT_TARGETS = [
  'config',
  'domains',
  'presets',
  'lint-rules',
  'review-rules',
  'mcp-config',
  'model-guidance',
  'skill',
  'prompt-template',
] as const;
export type PoImprovementTarget = (typeof PO_IMPROVEMENT_TARGETS)[number];

/** `pending` awaits the host owner; `applied` wrote the approved bytes; `rolled-back` restored the prior bytes. */
export type PoImprovementState = 'pending' | 'applied' | 'failed' | 'rolled-back';

/** Post-change verification evidence the agent recorded against an applied proposal. */
export interface PoImprovementOutcome {
  readonly verdict: 'improved' | 'unchanged' | 'regressed';
  readonly evidence: string;
  /** ISO time it was recorded. */
  readonly at: string;
}

/** One durable self-improvement proposal: an exact file change, its reason and what happened to it. */
export interface PoImprovementProposal {
  readonly proposalId: string;
  readonly sessionId: string;
  readonly target: PoImprovementTarget;
  /** Path relative to the session's config root. */
  readonly path: string;
  readonly gap: string;
  readonly rationale: string;
  readonly verification: string;
  readonly state: PoImprovementState;
  /** sha256 of the file's bytes when proposed, empty when it did not exist. */
  readonly beforeHash: string;
  /** sha256 of the proposed bytes. */
  readonly afterSha256: string;
  /** Unified diff the owner approved, with secrets redacted. */
  readonly diff: string;
  /** ISO times. */
  readonly createdAt: string;
  readonly appliedAt?: string;
  readonly rolledBackAt?: string;
  readonly error?: string;
  readonly outcomes: readonly PoImprovementOutcome[];
}

/** An admitted host workspace selectable by Help-mode session administration. */
export interface SessionAdminWorkspace {
  readonly id: string;
  readonly name: string;
}

/** Unresolved request to create an independent session through Help mode. */
export interface SessionAdminRequest {
  readonly name: string;
  readonly workspaceId?: string;
  readonly profile?: string;
  readonly assistant?: boolean;
  readonly prompt?: string;
}

/** Host-validated, fully resolved session creation request bound to an approval fingerprint. */
export interface SessionAdminResolved extends SessionAdminRequest {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly assistant: boolean;
  readonly fingerprint: string;
}

/** Another open session whose domains Help mode may propose to change. */
export interface SessionAdminSession {
  readonly id: string;
  readonly name: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
}

/** Full replacement of another session's selected domains. An empty list clears them. */
export interface SessionAdminDomainsRequest {
  readonly sessionId: string;
  readonly domains: readonly string[];
}

/** Host-validated domain change, with the selection the person reviews it against. */
export interface SessionAdminDomainsResolved extends SessionAdminDomainsRequest {
  readonly sessionName: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly currentDomains: readonly string[];
}

/** Narrow host service bound per owner-origin session so Help mode can administer sessions with human approval. */
export interface SessionAdminHostService {
  listWorkspaces(): Promise<readonly SessionAdminWorkspace[]>;
  resolve(request: SessionAdminRequest): Promise<SessionAdminResolved>;
  create(resolved: SessionAdminResolved): Promise<{ readonly sessionId: string }>;
  markAssistant(sessionId: string): Promise<void>;
  prompt(sessionId: string, prompt: string): Promise<void>;
  /** Open sessions of the host owner, without the calling session. */
  listSessions(): Promise<readonly SessionAdminSession[]>;
  resolveDomains(request: SessionAdminDomainsRequest): Promise<SessionAdminDomainsResolved>;
  /** Resolves when the target admits the switch, which may apply later. The same requestId never switches twice. */
  setDomains(
    resolved: SessionAdminDomainsResolved,
    requestId: string,
  ): Promise<{ readonly status: 'accepted' | 'unchanged' }>;
}

export const PO_SESSION_ADMIN_SERVICE = 'po/session-admin';
export const PO_SESSION_ADMIN_CONTRACT = defineServiceContract<SessionAdminHostService>()(PO_SESSION_ADMIN_SERVICE, {
  scope: 'session',
  description: 'Create independent sessions and change other sessions’ domains from Help mode, with human approval.',
});
export const SessionAdminHost = PO_SESSION_ADMIN_CONTRACT;
