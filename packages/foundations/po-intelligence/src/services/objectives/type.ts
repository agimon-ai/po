import type { PoHeadlessHostService, PoHeadlessSession } from '@agimon-ai/po-core/headless';
import type { IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';
import {
  defineServiceContract,
  type PoServerHostService,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';

import type { ObjectiveReport } from '../../schemas/objectives';

/** Structural mirror of @agimon-ai/po-config/profiles ProfileObjective. */
export type ProfileObjective = {
  readonly id: string;
  readonly measure: string;
  readonly unit: string;
  readonly target: number;
  readonly doneCondition: string;
  readonly requiredEvidence: string;
} & (
  | { readonly deadline: string; readonly window?: never }
  | {
      readonly deadline?: never;
      readonly window: { readonly period: 'daily' | 'weekly' | 'monthly'; readonly timeZone: string };
    }
);

export type ObjectiveProfileTenancy = 'org-seat' | 'personal' | 'unknown';

/**
 * Verified tenancy fact for the currently applied profile snapshot,
 * structurally matching @agimon-ai/po-profile's VerifiedProfileTenancy
 * (backed by profileTenancy.pinOrg / readMember or proven local-owner identity).
 * Never inferred from profile name prefixes.
 */
export type VerifiedObjectiveProfileTenancy =
  | {
      readonly scope: 'personal';
      readonly profileName: string;
      readonly principalIssuer?: string;
      readonly principalSubject?: string;
    }
  | {
      readonly scope: 'org-seat';
      readonly profileName: string;
      readonly orgProfileId: string;
      readonly org?: string;
      readonly version: number;
      readonly workspaceId: string;
      readonly sessionId: string;
      readonly seatId?: string;
    };

export type ObjectiveProfileTenancyVerifier = (
  authority: IntelligenceAuthorityContext,
  signal: AbortSignal,
) => Promise<VerifiedObjectiveProfileTenancy | undefined> | VerifiedObjectiveProfileTenancy | undefined;

export interface AppliedSelection {
  readonly profileName?: string;
  readonly settings?: { readonly objectives?: readonly ProfileObjective[] };
  readonly playbookHash?: string;
  readonly generation?: number;
  readonly signal: AbortSignal;
}

export interface ObjectiveProfileRuntime {
  readApplied?(): AppliedSelection | undefined;
  /** Optional verified tenancy projection supplied by po-profile (never inferred from profile name). */
  verifyAppliedTenancy?(
    authority: IntelligenceAuthorityContext,
    signal: AbortSignal,
  ): Promise<VerifiedObjectiveProfileTenancy | undefined> | VerifiedObjectiveProfileTenancy | undefined;
}

export const OBJECTIVE_PROFILE = defineServiceContract<ObjectiveProfileRuntime>()('po/profile-runtime', {
  scope: 'session',
  description: 'Read only the applied profile objective definitions for a designated trusted assistant.',
});

export interface ObjectiveOwner {
  workspaceId: string;
  sessionId: string;
}

export interface ObjectiveRegistry {
  watch(owner: ObjectiveOwner, update: (live: boolean) => void): () => void;
  changed(sessionId: string, removed?: boolean): void;
  active(owner: ObjectiveOwner): boolean;
}

export const OBJECTIVE_REGISTRY = defineServiceContract<ObjectiveRegistry>()('po/objective-registry', {
  scope: 'host',
  description: 'Follow host-owned representative trusted assistant designation by workspace and session.',
});

/**
 * Store-owned explicit space artifact link attached to an objective journal receipt.
 * Never inferred from `evidenceRef`, `requiredEvidence`, or free text.
 */
export interface ObjectiveArtifactLink {
  readonly spaceId: string;
  readonly path: string;
  readonly partition?:
    | { readonly kind: 'root' }
    | { readonly kind: 'personal-in-space'; readonly parentSpaceId: string };
}

export interface ObjectiveReceipt extends ObjectiveReport {
  receiptId: string;
  recordedAt: number;
  late: boolean;
  /** Store-owned explicit typed space artifact links. Never accepted from tool input. */
  readonly artifactLinks?: readonly ObjectiveArtifactLink[];
}

export type ObjectiveProgress = ProfileObjective & {
  definitionToken: string;
  windowId: string;
  start: number;
  end: number;
  actual: number;
  gap: string;
  met: boolean;
};

export interface ObjectiveStatus {
  selectionKey: string;
  profileName?: string;
  objectives: ObjectiveProgress[];
  receipt?: ObjectiveReceipt;
}

export interface ObjectiveReceiptIndex {
  /** Returns receipts newest-first for (conversationId, profile), hydrating once from the journal. */
  read(session: PoHeadlessSession, conversationId: string, profile: string): Promise<readonly ObjectiveReceipt[]>;
  /** Prepends a newly committed receipt into the in-memory index without re-scanning the journal. */
  append(conversationId: string, profile: string, receipt: ObjectiveReceipt): void;
  /** Drops cached receipts so the next read rehydrates from the journal. */
  invalidate(): void;
}

export interface ObjectiveService {
  status(input?: { runId?: string }): Promise<ObjectiveStatus>;
  record(
    input: ObjectiveReport,
    signal?: AbortSignal,
  ): Promise<ObjectiveReceipt | { stale: true; current: ObjectiveStatus }>;
  subscribe(listener: () => void): () => void;
}

export interface ObjectiveOptions extends ObjectiveOwner {
  now: () => number;
  active: () => boolean;
  session: () => PoHeadlessSession | undefined;
  applied: () => AppliedSelection | undefined;
  onNotificationFailure: (error: unknown) => void;
  /** Optional shared per-session receipt index; created internally when omitted. */
  receiptIndex?: ObjectiveReceiptIndex;
}

export interface ObjectiveSessionParts {
  readonly agent: PoHeadlessHostService;
  readonly host: PoServerHostService;
  readonly scope: PoServerScopeService;
  readonly signal: AbortSignal;
  readonly observeDelivery?: (name: string, attributes?: Record<string, string | number | boolean>) => void;
}
