import {
  defineIntelligenceContributor,
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceAudience,
  type IntelligenceAuthorityContext,
  type IntelligenceCollectContext,
  type IntelligenceContribution,
  type IntelligenceContributorDefinition,
  type IntelligenceDeltaBatch,
  type IntelligenceReference,
  type TypedCorrelationKey,
} from '@agimon-ai/po-core/intelligence';
import type { PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import type { OrgProfilePin, ProfileRuntimeSnapshot, ProfileTenancy } from '@agimon-ai/po-profile';
import type { taskProgress } from '@agimon-ai/po-task/taskService';

import { planRoutines } from '../routine';
import type { RoutineInspection } from '../routine/type';
import { computeRoutineTrajectory, type RoutineTrajectoryItem } from '../routineTrajectory';

export const PO_ROUTINE_CONTRIBUTOR_ID = 'po-routine';

export const ROUTINE_MAX_SIGNALS = 8;
export const ROUTINE_MAX_PAYLOAD_BYTES = 8 * 1024;
export const ROUTINE_MAX_RENDERED_CHARS = 1_200;

const FALLBACK_TTL_MS = 5 * 60 * 1000;
const ACTIVE_SUPPRESSION_TTL_MS = 30 * 60 * 1000;
const MAX_SUBJECT_CHARS = 80;
const ORG_PROFILE_PREFIX = 'org:';

const textEncoder = new TextEncoder();

export type VerifiedRoutineSourceTenancy =
  | {
      readonly scope: 'personal';
      readonly profileName: string;
      readonly generation: number;
      readonly principalIssuer?: string;
      readonly principalSubject?: string;
    }
  | {
      readonly scope: 'org-seat';
      readonly profileName: string;
      readonly generation: number;
      readonly orgProfileId: string;
      readonly version: number;
      readonly workspaceId: string;
      readonly sessionId: string;
      readonly seatId?: string;
      /** Verified routines projected from `profileTenancy.pinOrg`, never mutable settings. */
      readonly routines: readonly NonNullable<OrgProfilePin['routines']>[number][];
    };

export type RoutineSourceTenancyVerifier = (
  snapshot: ProfileRuntimeSnapshot,
  context: IntelligenceCollectContext,
) => Promise<VerifiedRoutineSourceTenancy | undefined> | VerifiedRoutineSourceTenancy | undefined;

export interface RoutineSessionTenancyVerifierOptions {
  readonly readApplied?: () => ProfileRuntimeSnapshot | undefined;
  readonly readTenancy: () => Pick<TenantProfileAccess, 'pinOrg' | 'readMember'> | undefined;
  readonly readStarter: () => PoSessionStarter | undefined;
  readonly readWorkspaceId: () => string | undefined;
  readonly readSessionId: () => string | undefined;
  readonly isActive: () => boolean;
}

/** Structural subset of `TenantProfiles` returned by `PROFILE_TENANCY_CONTRACT`. */
interface TenantProfileAccess {
  pinOrg(
    actor: PoSessionStarter,
    workspaceId: string,
    sessionId: string,
    name: string,
    action?: 'read',
  ): Promise<OrgProfilePin>;
  readMember(
    actor: PoSessionStarter,
    id: string,
  ): Promise<{ readonly ref: { readonly scope: 'member'; readonly id: string } }>;
}

export interface RoutineIntelligenceContributorDeps {
  readonly readApplied: () => ProfileRuntimeSnapshot | undefined;
  readonly verifySourceTenancy: RoutineSourceTenancyVerifier;
  readonly inspect: () => Promise<RoutineInspection>;
  readonly taskProgress: typeof taskProgress;
  readonly isActive: () => boolean;
}

function safeNonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function truncateText(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/gu, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return normalized.slice(0, Math.max(0, maxChars - 3)) + '...';
}

function isPersonalAllowedForAuthority(authority: IntelligenceAuthorityContext): boolean {
  if (authority.lane !== 'private') return false;
  return authority.constituency === 'personal' || authority.constituency === 'hybrid-personal-supporting-org';
}

function isOrgAllowedForAuthority(authority: IntelligenceAuthorityContext): boolean {
  return authority.constituency === 'org-seat' || authority.constituency === 'hybrid-personal-supporting-org';
}

/**
 * Validates that a verified source tenancy strictly matches both the applied snapshot generation
 * and the caller's authority context, and derives the audience from the verified source tenancy
 * (never relabeling private sources with an organizational caller lane).
 */
function resolveAudienceFromVerifiedSource(
  verified: VerifiedRoutineSourceTenancy | undefined,
  snapshot: ProfileRuntimeSnapshot,
  authority: IntelligenceAuthorityContext,
): IntelligenceAudience | undefined {
  if (!verified) return undefined;
  const partitionKey = safeNonEmpty(authority.partitionKey);
  if (!partitionKey) return undefined;
  if (verified.profileName !== snapshot.profileName) return undefined;
  if (verified.generation !== snapshot.generation) return undefined;

  if (verified.scope === 'personal') {
    if (!isPersonalAllowedForAuthority(authority)) return undefined;
    if (verified.principalIssuer !== undefined && verified.principalIssuer !== authority.principalIssuer) {
      return undefined;
    }
    if (verified.principalSubject !== undefined && verified.principalSubject !== authority.principalSubject) {
      return undefined;
    }
    return {
      scope: authority.parentSpaceId ? 'personal-in-space' : 'personal',
      partitionKey,
      ...(authority.workspaceId ? { workspaceId: authority.workspaceId } : {}),
    };
  }

  if (!isOrgAllowedForAuthority(authority)) return undefined;
  const orgProfileId = safeNonEmpty(verified.orgProfileId);
  const workspaceId = safeNonEmpty(verified.workspaceId);
  const sessionId = safeNonEmpty(verified.sessionId);
  if (!orgProfileId || !workspaceId || !sessionId) return undefined;
  if (!Number.isSafeInteger(verified.version) || verified.version < 1) return undefined;
  if (authority.workspaceId !== undefined && authority.workspaceId !== workspaceId) return undefined;
  if (authority.sessionId !== sessionId) return undefined;
  if (verified.seatId !== undefined && verified.seatId !== authority.seatId) return undefined;

  if (authority.lane === 'organizational') {
    if (verified.seatId) {
      return { scope: 'org-seat', partitionKey, workspaceId, seatId: verified.seatId };
    }
    return { scope: 'workspace', partitionKey, workspaceId };
  }

  // Hybrid personal session supporting an org seat stays labeled in the private lane.
  return {
    scope: authority.parentSpaceId ? 'personal-in-space' : 'personal',
    partitionKey,
    workspaceId,
  };
}

/**
 * Builds the production session tenancy verifier backed by `PROFILE_TENANCY_CONTRACT`
 * (`pinOrg` / `readMember`) when hosted, or proven `local-owner` identity when running locally.
 * Uses verified `pinOrg` routine projections for organizational evaluations and fails closed on
 * any mismatch, stale generation, missing hosted credentials, or private routine in an org lane.
 */
export function createRoutineSessionTenancyVerifier(
  options: RoutineSessionTenancyVerifierOptions,
): RoutineSourceTenancyVerifier {
  return async (snapshot, context) => {
    if (!options.isActive() || snapshot.signal.aborted || context.signal.aborted) {
      return undefined;
    }

    const profileName = safeNonEmpty(snapshot.profileName);
    if (!profileName) return undefined;

    const generation = snapshot.generation;
    const hasOrgPrefix = profileName.startsWith(ORG_PROFILE_PREFIX);
    const tenancy = options.readTenancy();
    const { authority } = context;

    const isStillCurrent = (): boolean =>
      options.isActive() &&
      !snapshot.signal.aborted &&
      !context.signal.aborted &&
      (!options.readApplied || options.readApplied()?.generation === generation);

    if (tenancy) {
      const starter = options.readStarter();
      const issuer = safeNonEmpty(starter?.issuer);
      const subject = safeNonEmpty(starter?.subject);
      if (!starter || !issuer || !subject) return undefined;
      if (issuer !== authority.principalIssuer || subject !== authority.principalSubject) return undefined;

      const requiresOrgVerification =
        hasOrgPrefix || authority.lane === 'organizational' || authority.constituency === 'org-seat';

      if (requiresOrgVerification) {
        if (!isOrgAllowedForAuthority(authority)) return undefined;
        const org = safeNonEmpty(starter.org);
        const workspaceId = safeNonEmpty(options.readWorkspaceId());
        const sessionId = safeNonEmpty(options.readSessionId());
        const orgProfileId = safeNonEmpty(hasOrgPrefix ? profileName.slice(ORG_PROFILE_PREFIX.length) : profileName);
        if (!org || !workspaceId || !sessionId || !orgProfileId) return undefined;
        if (authority.workspaceId !== undefined && authority.workspaceId !== workspaceId) return undefined;
        if (authority.sessionId !== sessionId) return undefined;

        let pin: OrgProfilePin;
        try {
          pin = await tenancy.pinOrg(starter, workspaceId, sessionId, orgProfileId, 'read');
        } catch {
          return undefined;
        }
        if (!isStillCurrent()) return undefined;
        if (
          pin.ref.scope !== 'org' ||
          pin.ref.id !== orgProfileId ||
          !Number.isSafeInteger(pin.version) ||
          pin.version < 1
        ) {
          return undefined;
        }

        return {
          scope: 'org-seat',
          profileName,
          generation,
          orgProfileId: pin.ref.id,
          version: pin.version,
          workspaceId,
          sessionId,
          ...(authority.seatId ? { seatId: authority.seatId } : {}),
          routines: pin.routines ?? [],
        };
      }

      if (!isPersonalAllowedForAuthority(authority)) return undefined;
      let member: { readonly ref: { readonly scope: 'member'; readonly id: string } };
      try {
        member = await tenancy.readMember(starter, profileName);
      } catch {
        return undefined;
      }
      if (!isStillCurrent()) return undefined;
      if (member.ref.scope !== 'member' || member.ref.id !== profileName) return undefined;

      return {
        scope: 'personal',
        profileName,
        generation,
        principalIssuer: issuer,
        principalSubject: subject,
      };
    }

    // No hosted tenancy contract bound (local computer host): never grant org-seat or accept org: prefix.
    if (hasOrgPrefix || authority.lane === 'organizational' || authority.constituency === 'org-seat') {
      return undefined;
    }
    if (authority.identityKind !== 'local-owner') return undefined;
    if (!isPersonalAllowedForAuthority(authority)) return undefined;

    return {
      scope: 'personal',
      profileName,
      generation,
      principalIssuer: authority.principalIssuer,
      principalSubject: authority.principalSubject,
    };
  };
}

function resolveExpiresAt(item: RoutineTrajectoryItem, nowMs: number): string {
  if (item.windowEnd) {
    const endMs = Date.parse(item.windowEnd);
    if (Number.isFinite(endMs) && endMs > nowMs) return item.windowEnd;
  }
  return new Date(nowMs + FALLBACK_TTL_MS).toISOString();
}

function buildBindingRef(item: RoutineTrajectoryItem): IntelligenceReference {
  return {
    namespace: PO_ROUTINE_CONTRIBUTOR_ID,
    resourceType: 'routine-binding',
    resourceId: item.bindingId,
    revision: item.definitionHash,
    ...(item.windowId ? { windowId: item.windowId } : {}),
  };
}

function buildCorrelationKeys(item: RoutineTrajectoryItem): TypedCorrelationKey[] {
  const keys: TypedCorrelationKey[] = [
    { namespace: PO_ROUTINE_CONTRIBUTOR_ID, kind: 'binding-id', value: item.bindingId },
    { namespace: PO_ROUTINE_CONTRIBUTOR_ID, kind: 'definition-hash', value: item.definitionHash },
  ];
  if (item.taskId !== undefined) {
    keys.push({ namespace: 'po-task', kind: 'task-id', value: String(item.taskId) });
  }
  return keys;
}

function buildSignalSummary(item: RoutineTrajectoryItem): string {
  const subject = truncateText(item.subject, MAX_SUBJECT_CHARS);
  const pendingNote = item.pendingVerification ? '; pending != done' : '';
  const windowLabel = item.timezone ? ` in ${item.timezone}` : '';
  if (item.state === 'unknown') {
    return `${subject}: unknown${windowLabel}${pendingNote}.`;
  }
  return `${subject}: ${item.verifiedCount}/${item.target} verified, ${item.remaining} left${windowLabel} (${item.state}; pace: ${item.paceHint}${pendingNote}).`;
}

function estimateRenderedChars(item: IntelligenceContribution): number {
  switch (item.kind) {
    case 'signal':
      return item.signalType.length + item.state.length + item.summary.length + 12;
    case 'suppression':
      return item.reason.length + item.until.length + 12;
    case 'opportunity':
      return item.summary.length + item.expectedBenefit.length + 12;
    case 'guidance':
      return item.guidanceType.length + item.text.length + 12;
    case 'direction':
      return item.desiredOutcome.length + 12;
    case 'inspection':
      return item.namespace.length + item.operation.length + 12;
  }
}

function measurePayloadBytes(batch: IntelligenceDeltaBatch): number {
  return textEncoder.encode(JSON.stringify(batch)).byteLength;
}

function compactWindowKey(item: RoutineTrajectoryItem): string {
  return item.windowStart ? item.windowStart.slice(0, 10) : 'no-window';
}

function buildItemsForTrajectory(
  item: RoutineTrajectoryItem,
  audience: IntelligenceAudience,
  observedAt: string,
  nowMs: number,
): IntelligenceContribution[] {
  const emitted: IntelligenceContribution[] = [];
  const subject = truncateText(item.subject, MAX_SUBJECT_CHARS);
  const expiresAt = resolveExpiresAt(item, nowMs);
  const ref = buildBindingRef(item);
  const correlationKeys = buildCorrelationKeys(item);
  const winKey = compactWindowKey(item);
  const revision = `${item.definitionHash}:${winKey}:${item.verifiedCount}/${item.target}:${item.state}`;
  const signalId = `po-routine:signal:${item.bindingId}:${winKey}`;

  const hasValidTarget = Number.isInteger(item.target) && item.target >= 1 && item.target <= 24;
  emitted.push({
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'signal',
    id: signalId,
    revision,
    observedAt,
    expiresAt,
    audience,
    references: [ref],
    correlationKeys,
    signalType: 'routine.trajectory',
    state: item.state,
    summary: buildSignalSummary(item),
    ...(hasValidTarget
      ? {
          measurement: {
            value: item.verifiedCount,
            unit: 'verified-runs',
            target: item.target,
            completed: item.verifiedCount,
            required: item.target,
          },
        }
      : {}),
    ...(item.windowStart && item.windowEnd
      ? { window: { startAt: item.windowStart, endAt: item.windowEnd, label: item.timezone } }
      : {}),
  });

  if (item.state === 'satisfied') {
    // Authoritative domain-scoped suppression until local-day rollover or definition revision.
    emitted.push({
      version: PO_INTELLIGENCE_SCHEMA_VERSION,
      kind: 'suppression',
      id: `po-routine:suppress:${item.bindingId}:${winKey}:sat`,
      revision,
      observedAt,
      expiresAt,
      audience,
      references: [ref],
      correlationKeys,
      targetRefs: [ref],
      reason: 'already-completed',
      until: expiresAt,
      invalidatedBy: [
        {
          namespace: PO_ROUTINE_CONTRIBUTOR_ID,
          resourceType: 'routine-definition',
          resourceId: item.bindingId,
          revision: item.definitionHash,
        },
      ],
    });
  } else if (item.state === 'in-progress' && item.hasActiveWork) {
    // Authoritative suppression while active work or delegation is underway, bounded by TTL and window end.
    const expiresMs = Date.parse(expiresAt);
    const boundedUntil = new Date(
      Math.min(
        Number.isFinite(expiresMs) ? expiresMs : nowMs + ACTIVE_SUPPRESSION_TTL_MS,
        nowMs + ACTIVE_SUPPRESSION_TTL_MS,
      ),
    ).toISOString();
    emitted.push({
      version: PO_INTELLIGENCE_SCHEMA_VERSION,
      kind: 'suppression',
      id: `po-routine:suppress:${item.bindingId}:${winKey}:act`,
      revision,
      observedAt,
      expiresAt: boundedUntil,
      audience,
      references: [ref],
      correlationKeys,
      targetRefs: [ref],
      reason: 'already-in-progress',
      until: boundedUntil,
      invalidatedBy: [ref],
    });
  } else if (item.state === 'at-risk' && item.remaining > 0) {
    emitted.push({
      version: PO_INTELLIGENCE_SCHEMA_VERSION,
      kind: 'opportunity',
      id: `po-routine:opp:${item.bindingId}:${winKey}`,
      revision,
      observedAt,
      expiresAt,
      audience,
      references: [ref],
      correlationKeys,
      intent: 'act',
      summary: `${subject} has ${item.remaining} verified run(s) left in ${item.timezone}.`,
      evidenceRefs: [signalId],
      expectedBenefit: `Meet daily target of ${item.target} before rollover.`,
      ...(item.windowEnd ? { deadline: item.windowEnd } : {}),
      costHint: 'low',
    });
  } else if (item.state === 'blocked') {
    emitted.push({
      version: PO_INTELLIGENCE_SCHEMA_VERSION,
      kind: 'guidance',
      id: `po-routine:guide:${item.bindingId}:${winKey}:blk`,
      revision,
      observedAt,
      expiresAt,
      audience,
      references: [ref],
      correlationKeys,
      appliesTo: [ref],
      guidanceType: 'routine-blocked',
      text: `${subject} is blocked (${item.remaining} left). Inspect blocker first.`,
    });
  }

  return emitted;
}

/**
 * Packs routine trajectory items within the per-contributor budget:
 * at most 8 signals, 8 KiB structured payload, and 1,200 rendered characters.
 * Never emits an opportunity without its referenced signal.
 */
function packBoundedBatch(
  trajectories: readonly RoutineTrajectoryItem[],
  audience: IntelligenceAudience,
  observedAt: string,
  nowMs: number,
): IntelligenceDeltaBatch {
  const items: IntelligenceContribution[] = [];
  const emittedSignalIds = new Set<string>();
  let signalCount = 0;
  let renderedChars = 0;

  for (const item of trajectories) {
    const candidates = buildItemsForTrajectory(item, audience, observedAt, nowMs);
    for (const entry of candidates) {
      if (entry.kind === 'signal' && signalCount >= ROUTINE_MAX_SIGNALS) {
        continue;
      }
      if (entry.kind === 'opportunity' && entry.evidenceRefs.some((ref) => !emittedSignalIds.has(ref))) {
        continue;
      }
      const nextRenderedChars = renderedChars + estimateRenderedChars(entry);
      if (nextRenderedChars > ROUTINE_MAX_RENDERED_CHARS) {
        continue;
      }
      items.push(entry);
      if (measurePayloadBytes({ items, isDelta: false }) > ROUTINE_MAX_PAYLOAD_BYTES) {
        items.pop();
        continue;
      }
      renderedChars = nextRenderedChars;
      if (entry.kind === 'signal') {
        signalCount += 1;
        emittedSignalIds.add(entry.id);
      }
    }
  }

  return { items, isDelta: false };
}

/**
 * Creates the read-only `po-routine` intelligence contributor.
 * Verifies source tenancy BEFORE reading `inspect()`, uses verified `pinOrg` routine projections
 * for organizational evaluations, guards against stale generations, and bounds emitted batches
 * to 8 KiB / 8 signals / 1,200 rendered chars.
 */
export function createRoutineIntelligenceContributor(
  deps: RoutineIntelligenceContributorDeps,
): IntelligenceContributorDefinition {
  return defineIntelligenceContributor({
    id: PO_ROUTINE_CONTRIBUTOR_ID,
    label: 'Routine Trajectory',
    version: '1',
    description:
      'Pure read-only trajectory signals, authoritative suppressions for satisfied or active KPIs, and advisory opportunities over applied routine inspections.',
    families: ['signal', 'suppression', 'opportunity', 'guidance'],
    supportsDelta: false,
    maxSignalCount: ROUTINE_MAX_SIGNALS,
    async collect(context): Promise<IntelligenceDeltaBatch> {
      if (context.signal.aborted || !deps.isActive()) {
        return { items: [], isDelta: false };
      }
      const nowMs = Date.parse(context.now);
      if (!Number.isFinite(nowMs)) {
        return { items: [], isDelta: false };
      }

      const snapshot = deps.readApplied();
      if (!snapshot || snapshot.signal.aborted) {
        return { items: [], isDelta: false };
      }
      const generation = snapshot.generation;

      // Verify source tenancy strictly BEFORE calling deps.inspect().
      const verified = await deps.verifySourceTenancy(snapshot, context);
      if (
        context.signal.aborted ||
        !deps.isActive() ||
        snapshot.signal.aborted ||
        deps.readApplied()?.generation !== generation
      ) {
        return { items: [], isDelta: false };
      }

      const audience = resolveAudienceFromVerifiedSource(verified, snapshot, context.authority);
      if (!verified || !audience) {
        return { items: [], isDelta: false };
      }

      if (verified.scope === 'org-seat' && verified.routines.length === 0) {
        return { items: [], isDelta: false };
      }

      const inspection = await deps.inspect();
      // Reject late results if cancelled, disposed, or applied profile generation changed during inspection.
      if (
        context.signal.aborted ||
        !deps.isActive() ||
        snapshot.signal.aborted ||
        deps.readApplied()?.generation !== generation ||
        !inspection.applied
      ) {
        return { items: [], isDelta: false };
      }

      let effectiveInspection: RoutineInspection = inspection;
      if (verified.scope === 'org-seat') {
        // Use verified pinOrg projection, never mutable snapshot.settings.routines.
        const pinnedSnapshot: ProfileRuntimeSnapshot = {
          profileName: verified.profileName,
          generation,
          signal: snapshot.signal,
          settings: { routines: [...verified.routines] },
        };
        const pinnedBindings = planRoutines(pinnedSnapshot).map((entry) => entry.binding);
        if (pinnedBindings.length === 0) {
          return { items: [], isDelta: false };
        }
        effectiveInspection = {
          applied: true,
          routines: verified.routines,
          bindings: pinnedBindings,
          tasks: inspection.tasks,
          progress: inspection.progress,
        };
      } else if (inspection.bindings.length === 0) {
        return { items: [], isDelta: false };
      }

      const trajectory = computeRoutineTrajectory(effectiveInspection, nowMs, deps.taskProgress);
      const observedAt = new Date(nowMs).toISOString();
      return packBoundedBatch(trajectory.items, audience, observedAt, nowMs);
    },
  });
}

export type { ProfileTenancy };
