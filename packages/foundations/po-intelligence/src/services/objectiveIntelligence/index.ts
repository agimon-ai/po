import {
  defineIntelligenceContributor,
  PO_INTELLIGENCE_CONTRACT,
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

import { projectObjectives, type ProjectedObjective } from '../objectiveProjection';
import { sha256 } from '../objectives/receiptIndex';
import {
  OBJECTIVE_PROFILE,
  type AppliedSelection,
  type ObjectiveSessionParts,
  type VerifiedObjectiveProfileTenancy,
} from '../objectives/type';
import {
  MAX_OBJECTIVE_INTELLIGENCE_ITEMS,
  MAX_OBJECTIVE_INTELLIGENCE_PAYLOAD_BYTES,
  MAX_OBJECTIVE_INTELLIGENCE_RENDERED_CHARS,
  MAX_OBJECTIVE_INTELLIGENCE_SIGNALS,
  OBJECTIVE_INTELLIGENCE_CONTRIBUTOR_ID,
  OBJECTIVE_INTELLIGENCE_FAMILIES,
  OBJECTIVE_INTELLIGENCE_VERSION,
  type ObjectiveIntelligenceOptions,
  type SessionObjectiveIntelligenceDeps,
} from './type';

export {
  MAX_OBJECTIVE_INTELLIGENCE_ITEMS,
  MAX_OBJECTIVE_INTELLIGENCE_PAYLOAD_BYTES,
  MAX_OBJECTIVE_INTELLIGENCE_RENDERED_CHARS,
  MAX_OBJECTIVE_INTELLIGENCE_SIGNALS,
  OBJECTIVE_INTELLIGENCE_CONTRIBUTOR_ID,
  OBJECTIVE_INTELLIGENCE_FAMILIES,
  OBJECTIVE_INTELLIGENCE_SOURCE,
  OBJECTIVE_INTELLIGENCE_VERSION,
  type ObjectiveIntelligenceOptions,
  type SessionObjectiveIntelligenceDeps,
} from './type';

const ONE_HOUR_MS = 3_600_000;

export function deriveAudience(authority: IntelligenceAuthorityContext): IntelligenceAudience {
  if (authority.constituency === 'org-seat' && authority.seatId) {
    return {
      scope: 'org-seat',
      partitionKey: authority.partitionKey,
      ...(authority.workspaceId ? { workspaceId: authority.workspaceId } : {}),
      seatId: authority.seatId,
    };
  }
  if (authority.lane === 'organizational' && authority.workspaceId) {
    return {
      scope: 'workspace',
      partitionKey: authority.partitionKey,
      workspaceId: authority.workspaceId,
      ...(authority.seatId ? { seatId: authority.seatId } : {}),
    };
  }
  if (authority.spaceId || authority.parentSpaceId) {
    return {
      scope: 'personal-in-space',
      partitionKey: authority.partitionKey,
      ...(authority.workspaceId ? { workspaceId: authority.workspaceId } : {}),
    };
  }
  return {
    scope: 'personal',
    partitionKey: authority.partitionKey,
  };
}

function safeNonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Validates verified applied profile tenancy facts against the caller's authority.
 * Never infers org-seat or personal tenancy from a profile name prefix.
 * Missing, incomplete, or mismatched facts fail closed.
 */
export function isVerifiedObjectiveTenancyAllowedForAuthority(
  verified: VerifiedObjectiveProfileTenancy | undefined,
  authority: IntelligenceAuthorityContext,
  expectedProfileName?: string,
): boolean {
  if (!verified) return false;
  const profileName = safeNonEmpty(verified.profileName);
  if (!profileName) return false;
  if (expectedProfileName !== undefined && verified.profileName !== expectedProfileName) {
    return false;
  }

  if (verified.scope === 'personal') {
    if (authority.lane !== 'private') return false;
    if (authority.constituency !== 'personal' && authority.constituency !== 'hybrid-personal-supporting-org') {
      return false;
    }
    if (verified.principalIssuer !== undefined && verified.principalIssuer !== authority.principalIssuer) {
      return false;
    }
    if (verified.principalSubject !== undefined && verified.principalSubject !== authority.principalSubject) {
      return false;
    }
    return true;
  }

  if (verified.scope === 'org-seat') {
    if (authority.lane !== 'organizational' || authority.constituency !== 'org-seat') return false;
    if (!safeNonEmpty(verified.orgProfileId)) return false;
    if (typeof verified.version !== 'number' || !Number.isFinite(verified.version) || verified.version < 0) {
      return false;
    }
    const verifiedWorkspaceId = safeNonEmpty(verified.workspaceId);
    const verifiedSessionId = safeNonEmpty(verified.sessionId);
    const verifiedSeatId = safeNonEmpty(verified.seatId);
    const authoritySeatId = safeNonEmpty(authority.seatId);
    if (!verifiedWorkspaceId || !verifiedSessionId || !verifiedSeatId || !authoritySeatId) return false;
    if (verifiedSessionId !== authority.sessionId) return false;
    if (authority.workspaceId === undefined || verifiedWorkspaceId !== authority.workspaceId) return false;
    if (verifiedSeatId !== authoritySeatId) return false;
    return true;
  }

  return false;
}

function isAppliedSelectionUnchanged(initial: AppliedSelection, current: AppliedSelection | undefined): boolean {
  if (!current || current.signal.aborted) return false;
  if (current.signal !== initial.signal) return false;
  if (current.profileName !== initial.profileName) return false;
  if (current.generation !== initial.generation) return false;
  if (current.playbookHash !== initial.playbookHash) return false;
  return true;
}

function buildObjectiveItems(
  obj: ProjectedObjective,
  authority: IntelligenceAuthorityContext,
  audience: IntelligenceAudience,
  nowIso: string,
  nowMs: number,
): IntelligenceContribution[] {
  const items: IntelligenceContribution[] = [];
  const expiresAt = obj.window.end > nowMs ? obj.window.endAt : new Date(nowMs + ONE_HOUR_MS).toISOString();
  // Keep ref namespace 'po-network' for cross-package correlation compatibility.
  const objectiveRef: IntelligenceReference = {
    namespace: 'po-network',
    resourceType: 'profile-objective',
    resourceId: obj.objectiveId,
    revision: obj.definitionToken,
    windowId: obj.windowId,
  };
  const correlationKeys: TypedCorrelationKey[] = [
    { namespace: 'po-network', kind: 'profile-objective', value: obj.objectiveId },
    { namespace: 'po-network', kind: 'objective-window', value: `${obj.objectiveId}@${obj.windowId}` },
    ...obj.explicitTaskLinks.map((link) => ({
      namespace: 'po-task',
      kind: 'task-objective-link',
      value: `${link.taskId}->${link.objectiveId}`,
    })),
  ];
  const baseEnvelope = {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    revision: obj.definitionToken,
    observedAt: nowIso,
    expiresAt,
    audience,
    references: [objectiveRef],
    correlationKeys,
  };

  const timeWindow = {
    startAt: obj.window.startAt,
    endAt: obj.window.endAt,
    label: obj.windowId,
  };

  // Signal: factual read-only measurement window status.
  const signalId = `po-network:objective-signal:${obj.objectiveId}:${obj.windowId}`;
  const receiptNote = obj.receiptFreshness === 'none' ? 'no receipt' : `receipt ${obj.receiptFreshness}`;
  items.push({
    ...baseEnvelope,
    id: signalId,
    kind: 'signal',
    signalType: 'objective-window-status',
    state: obj.state,
    summary: `ProfileObjective ${obj.objectiveId}: ${obj.actual}/${obj.target} ${obj.unit} (${obj.state}, ${receiptNote})`,
    measurement: {
      value: obj.actual,
      target: obj.target,
      completed: obj.actual,
      required: obj.target,
      unit: obj.unit,
    },
    window: timeWindow,
  });

  if (obj.suppressionReason) {
    items.push({
      ...baseEnvelope,
      id: `po-network:objective-suppression:${obj.objectiveId}:${obj.windowId}`,
      kind: 'suppression',
      targetRefs: [objectiveRef],
      reason: obj.suppressionReason,
      until: expiresAt,
      invalidatedBy: [objectiveRef],
    });
    return items;
  }

  if (obj.state === 'open' || obj.state === 'closing-soon') {
    const priority = obj.state === 'closing-soon' ? 'high' : 'normal';
    items.push({
      ...baseEnvelope,
      id: `po-network:objective-direction:${obj.objectiveId}:${obj.windowId}`,
      kind: 'direction',
      constituency: authority.constituency,
      objectiveRef,
      desiredOutcome: `${obj.measure}: reach ${obj.target} ${obj.unit} (${obj.remaining} remaining)`,
      priority,
      window: timeWindow,
    });
    items.push({
      ...baseEnvelope,
      id: `po-network:objective-opportunity:${obj.objectiveId}:${obj.windowId}`,
      kind: 'opportunity',
      intent: 'prepare',
      summary:
        obj.state === 'closing-soon'
          ? `Reporting window closing soon for ${obj.objectiveId} (${obj.remaining} ${obj.unit} remaining)`
          : `Prepare evidence for ${obj.objectiveId} (${obj.remaining} ${obj.unit} remaining)`,
      evidenceRefs: [signalId],
      expectedBenefit: `Close verified gap of ${obj.remaining} ${obj.unit} before window end.`,
      deadline: obj.window.endAt,
      costHint: obj.state === 'closing-soon' ? 'high' : 'low',
    });
  }

  return items;
}

const utf8Encoder = new TextEncoder();

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

function countRenderedChars(items: readonly IntelligenceContribution[]): number {
  let total = 0;
  for (const item of items) {
    switch (item.kind) {
      case 'direction':
        total += item.desiredOutcome.length;
        break;
      case 'signal':
        total += item.summary.length;
        break;
      case 'guidance':
        total += item.text.length;
        break;
      case 'opportunity':
        total += item.summary.length + item.expectedBenefit.length;
        break;
      case 'suppression':
        total += item.reason.length;
        break;
      case 'inspection':
        total += item.namespace.length + item.operation.length;
        break;
    }
  }
  return total;
}

function countSignals(items: readonly IntelligenceContribution[]): number {
  let total = 0;
  for (const item of items) {
    if (item.kind === 'signal') total += 1;
  }
  return total;
}

function computeCursor(items: readonly IntelligenceContribution[]): string {
  return sha256(
    JSON.stringify(
      items.map((item) => ({
        id: item.id,
        kind: item.kind,
        revision: item.revision,
        audience: item.audience,
        ...(item.kind === 'signal' ? { state: item.state, value: item.measurement?.value } : {}),
        ...(item.kind === 'suppression' ? { reason: item.reason, until: item.until } : {}),
      })),
    ),
    'base64url',
  ).slice(0, 24);
}

function buildBoundedBatch(
  groups: readonly (readonly IntelligenceContribution[])[],
  previousCursor: string | undefined,
): IntelligenceDeltaBatch {
  const kept: IntelligenceContribution[] = [];
  let keptSignals = 0;
  let keptRenderedChars = 0;

  for (const group of groups) {
    if (group.length === 0) continue;
    if (kept.length + group.length > MAX_OBJECTIVE_INTELLIGENCE_ITEMS) continue;
    const groupSignals = countSignals(group);
    if (keptSignals + groupSignals > MAX_OBJECTIVE_INTELLIGENCE_SIGNALS) continue;
    const groupRenderedChars = countRenderedChars(group);
    if (keptRenderedChars + groupRenderedChars > MAX_OBJECTIVE_INTELLIGENCE_RENDERED_CHARS) continue;

    const candidate = [...kept, ...group];
    const candidateCursor = computeCursor(candidate);
    const candidateBatch: IntelligenceDeltaBatch = {
      items: candidate,
      nextCursor: candidateCursor,
      isDelta: false,
    };
    if (utf8ByteLength(JSON.stringify(candidateBatch)) > MAX_OBJECTIVE_INTELLIGENCE_PAYLOAD_BYTES) continue;

    kept.push(...group);
    keptSignals += groupSignals;
    keptRenderedChars += groupRenderedChars;
  }

  const nextCursor = computeCursor(kept);
  if (previousCursor && previousCursor === nextCursor) {
    return {
      items: [],
      removedIds: [],
      nextCursor,
      isDelta: true,
    };
  }

  return {
    items: kept,
    nextCursor,
    isDelta: false,
  };
}

export function createObjectiveIntelligenceContributor(
  options: ObjectiveIntelligenceOptions = {},
): IntelligenceContributorDefinition<typeof OBJECTIVE_INTELLIGENCE_FAMILIES> {
  return defineIntelligenceContributor({
    id: OBJECTIVE_INTELLIGENCE_CONTRIBUTOR_ID,
    label: 'Assistant Objectives',
    version: OBJECTIVE_INTELLIGENCE_VERSION,
    description:
      'Read-only projection of ProfileObjective measurement windows, receipt freshness, explicit task-to-objective links, and waitingObjectiveWindow suppressions.',
    families: OBJECTIVE_INTELLIGENCE_FAMILIES,
    supportsDelta: true,
    maxSignalCount: MAX_OBJECTIVE_INTELLIGENCE_SIGNALS,
    async collect(context: IntelligenceCollectContext): Promise<IntelligenceDeltaBatch> {
      context.signal.throwIfAborted();
      const parsedNow = Date.parse(context.now);
      const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
      const nowIso = new Date(nowMs).toISOString();

      const verifiedTenancy = await Promise.resolve()
        .then(() => options.readVerifiedTenancy?.(context.authority, context.signal))
        .catch(() => undefined);

      context.signal.throwIfAborted();

      const canReadObjectives = isVerifiedObjectiveTenancyAllowedForAuthority(verifiedTenancy, context.authority);

      const [status, taskLinks, waitingObjectiveWindows, handledObjectiveKeys] = await Promise.all([
        canReadObjectives
          ? Promise.resolve()
              .then(() => options.readStatus?.(context.authority, context.signal))
              .catch(() => undefined)
          : Promise.resolve(undefined),
        Promise.resolve()
          .then(() => options.readTaskLinks?.(context.authority, context.signal))
          .catch(() => undefined),
        Promise.resolve()
          .then(() => options.readWaitingObjectiveWindows?.(context.authority, context.signal))
          .catch(() => undefined),
        Promise.resolve()
          .then(() => options.readHandledObjectiveKeys?.(context.authority, context.signal))
          .catch(() => undefined),
      ]);

      context.signal.throwIfAborted();

      const verifiedStatus =
        status && isVerifiedObjectiveTenancyAllowedForAuthority(verifiedTenancy, context.authority, status.profileName)
          ? status
          : undefined;

      const projection = projectObjectives({
        now: nowMs,
        status: verifiedStatus,
        taskLinks,
        waitingObjectiveWindows,
        handledObjectiveKeys,
        closingSoonMs: options.closingSoonMs,
      });

      const audience = deriveAudience(context.authority);
      const groups: IntelligenceContribution[][] = [];

      for (const obj of projection.objectives) {
        groups.push(buildObjectiveItems(obj, context.authority, audience, nowIso, nowMs));
      }

      return buildBoundedBatch(groups, context.cursor);
    },
  });
}

/**
 * Builds production session-bound ObjectiveIntelligenceOptions with strict authority,
 * session, workspace, trusted-assistant, and objective-profile tenancy verification.
 */
export function createSessionObjectiveIntelligenceOptions(
  deps: SessionObjectiveIntelligenceDeps,
): ObjectiveIntelligenceOptions {
  const { agent, host, scope } = deps.parts;

  const matchesSessionAuthority = (authority: IntelligenceAuthorityContext, signal: AbortSignal): boolean => {
    if (signal.aborted) return false;
    const sessionId = host.context.sessionId;
    if (!sessionId || agent.context.sessionId !== sessionId || authority.sessionId !== sessionId) {
      return false;
    }
    const workspaceId = host.context.workspaceId;
    if (workspaceId !== authority.workspaceId) {
      return false;
    }
    return true;
  };

  const readApplied = (): AppliedSelection | undefined => scope.resolve(OBJECTIVE_PROFILE)?.readApplied?.();

  const verifyAppliedForAuthority = async (
    applied: AppliedSelection,
    authority: IntelligenceAuthorityContext,
    signal: AbortSignal,
  ): Promise<VerifiedObjectiveProfileTenancy | undefined> => {
    const profileRuntime = scope.resolve(OBJECTIVE_PROFILE);
    if (!deps.verifyTenancy && !profileRuntime?.verifyAppliedTenancy) return undefined;
    const verified = await Promise.resolve()
      .then(() =>
        deps.verifyTenancy
          ? deps.verifyTenancy(authority, signal)
          : profileRuntime?.verifyAppliedTenancy?.(authority, signal),
      )
      .catch(() => undefined);
    if (!matchesSessionAuthority(authority, signal)) return undefined;
    if (applied.signal.aborted) return undefined;
    if (!isAppliedSelectionUnchanged(applied, readApplied())) return undefined;
    if (!isVerifiedObjectiveTenancyAllowedForAuthority(verified, authority, applied.profileName)) {
      return undefined;
    }
    return verified;
  };

  return {
    async readVerifiedTenancy(authority, signal) {
      if (!matchesSessionAuthority(authority, signal)) return undefined;
      if (!authority.trustedAssistant) return undefined;
      const applied = readApplied();
      if (!applied || applied.signal.aborted) return undefined;
      return verifyAppliedForAuthority(applied, authority, signal);
    },
    async readStatus(authority, signal) {
      if (!matchesSessionAuthority(authority, signal)) return undefined;
      if (!authority.trustedAssistant) return undefined;
      const active = deps.getActiveObjectives();
      if (!active) return undefined;
      const applied = readApplied();
      if (!applied || applied.signal.aborted) return undefined;
      const verified = await verifyAppliedForAuthority(applied, authority, signal);
      if (!verified) return undefined;
      const status = await active.status();
      if (!matchesSessionAuthority(authority, signal)) return undefined;
      if (applied.signal.aborted) return undefined;
      if (!isAppliedSelectionUnchanged(applied, readApplied())) return undefined;
      if (status.profileName !== applied.profileName) return undefined;
      if (!isVerifiedObjectiveTenancyAllowedForAuthority(verified, authority, status.profileName)) {
        return undefined;
      }
      return status;
    },
    ...(deps.readTaskLinks
      ? {
          readTaskLinks: (authority, signal) =>
            matchesSessionAuthority(authority, signal) ? (deps.readTaskLinks?.(authority, signal) ?? []) : [],
        }
      : {}),
    ...(deps.readWaitingObjectiveWindows
      ? {
          readWaitingObjectiveWindows: (authority, signal) =>
            matchesSessionAuthority(authority, signal)
              ? (deps.readWaitingObjectiveWindows?.(authority, signal) ?? [])
              : [],
        }
      : {}),
    ...(deps.readHandledObjectiveKeys
      ? {
          readHandledObjectiveKeys: (authority, signal) =>
            matchesSessionAuthority(authority, signal)
              ? (deps.readHandledObjectiveKeys?.(authority, signal) ?? [])
              : [],
        }
      : {}),
  };
}

export function mountObjectiveIntelligence(
  parts: Pick<ObjectiveSessionParts, 'scope' | 'signal'>,
  options: ObjectiveIntelligenceOptions = {},
): () => void {
  if (parts.signal.aborted) return () => {};
  const contributor = createObjectiveIntelligenceContributor(options);
  return parts.scope.follow(PO_INTELLIGENCE_CONTRACT, (intelligence) => {
    if (parts.signal.aborted) return () => {};
    const registration = intelligence.register(contributor);
    return () => {
      registration.dispose();
    };
  });
}
