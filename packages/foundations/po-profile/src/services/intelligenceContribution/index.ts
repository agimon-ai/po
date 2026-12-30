import {
  defineIntelligenceContributor,
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceAudience,
  type IntelligenceAuthorityContext,
  type IntelligenceCollectContext,
  type IntelligenceContribution,
  type IntelligenceDeltaBatch,
  type IntelligenceDirection,
  type IntelligenceGuidance,
  type IntelligencePriority,
  type IntelligenceReference,
  type IntelligenceSuppression,
  type IntelligenceTimeWindow,
  type TypedCorrelationKey,
} from '@agimon-ai/po-core/intelligence';

import type { ProfileRuntimeSnapshot } from '../profileRuntime/type';
import type {
  ProfileDirectionScope,
  ProfileIntelligenceContributor,
  ProfileIntelligenceContributorOptions,
  ProfileSessionTenancyVerifierOptions,
  ProfileTenancyVerifier,
  VerifiedProfileTenancy,
} from './type';

export const PROFILE_INTELLIGENCE_CONTRIBUTOR_ID = 'po-profile';
export const PROFILE_INTELLIGENCE_NAMESPACE = 'po-profile';
export const DEFAULT_PROFILE_INTELLIGENCE_TTL_MS = 5 * 60 * 1000;
export const MAX_PROFILE_INTELLIGENCE_ITEMS = 64;
export const MAX_PROFILE_INTELLIGENCE_PAYLOAD_BYTES = 8 * 1024;
export const MAX_PROFILE_INTELLIGENCE_SIGNALS = 8;
export const MAX_PROFILE_INTELLIGENCE_RENDERED_CHARS = 1_200;

const PROFILE_INTELLIGENCE_FAMILIES = ['direction', 'guidance', 'suppression'] as const;
const ORG_PROFILE_PREFIX = 'org:';
const utf8Encoder = new TextEncoder();

interface ProfileCursorState {
  readonly v: 1;
  readonly partitionKey: string;
  readonly lane: IntelligenceAuthorityContext['lane'];
  readonly seatId?: string;
  readonly revision: string;
  readonly profileName: string;
  readonly generation: number;
  readonly directionScope: ProfileDirectionScope;
  readonly itemIds: readonly string[];
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error(typeof signal.reason === 'string' ? signal.reason : 'Collection aborted');
  error.name = 'AbortError';
  return error;
}

function safeNonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isDirectionAllowedForAuthority(
  directionScope: ProfileDirectionScope,
  authority: IntelligenceAuthorityContext,
): boolean {
  if (directionScope === 'personal') {
    if (authority.lane !== 'private') return false;
    return authority.constituency === 'personal' || authority.constituency === 'hybrid-personal-supporting-org';
  }
  return authority.constituency === 'org-seat' || authority.constituency === 'hybrid-personal-supporting-org';
}

function validateVerifiedTenancy(
  verified: VerifiedProfileTenancy | undefined,
  profileName: string,
  authority: IntelligenceAuthorityContext,
): VerifiedProfileTenancy | undefined {
  if (!verified) return undefined;
  if (verified.profileName !== profileName) return undefined;

  if (verified.scope === 'personal') {
    if (!isDirectionAllowedForAuthority('personal', authority)) return undefined;
    if (verified.principalIssuer !== undefined && verified.principalIssuer !== authority.principalIssuer) {
      return undefined;
    }
    if (verified.principalSubject !== undefined && verified.principalSubject !== authority.principalSubject) {
      return undefined;
    }
    return verified;
  }

  if (verified.scope === 'org-seat') {
    if (!isDirectionAllowedForAuthority('org-seat', authority)) return undefined;
    const orgProfileId = safeNonEmpty(verified.orgProfileId);
    const workspaceId = safeNonEmpty(verified.workspaceId);
    const sessionId = safeNonEmpty(verified.sessionId);
    if (!orgProfileId || !workspaceId || !sessionId) return undefined;
    if (!Number.isSafeInteger(verified.version) || verified.version < 1) return undefined;
    if (authority.workspaceId !== undefined && authority.workspaceId !== workspaceId) return undefined;
    if (authority.sessionId !== sessionId) return undefined;
    if (verified.seatId !== undefined && verified.seatId !== authority.seatId) return undefined;
    return verified;
  }

  return undefined;
}

function buildAudience(
  directionScope: ProfileDirectionScope,
  authority: IntelligenceAuthorityContext,
): IntelligenceAudience | undefined {
  if (directionScope === 'org-seat') {
    if (authority.seatId) {
      return {
        scope: 'org-seat',
        partitionKey: authority.partitionKey,
        seatId: authority.seatId,
        ...(authority.workspaceId ? { workspaceId: authority.workspaceId } : {}),
      };
    }
    if (authority.workspaceId) {
      return {
        scope: 'workspace',
        partitionKey: authority.partitionKey,
        workspaceId: authority.workspaceId,
      };
    }
    return undefined;
  }
  if (authority.parentSpaceId && authority.workspaceId) {
    return {
      scope: 'personal-in-space',
      partitionKey: authority.partitionKey,
      workspaceId: authority.workspaceId,
    };
  }
  return {
    scope: 'personal',
    partitionKey: authority.partitionKey,
  };
}

function computeRevision(snapshot: ProfileRuntimeSnapshot, verified: VerifiedProfileTenancy): string {
  const hashSuffix = snapshot.playbookHash ? '#' + snapshot.playbookHash.slice(0, 12) : '';
  const pinSuffix = verified.scope === 'org-seat' ? '#pin' + String(verified.version) : '';
  return (snapshot.profileName ?? 'none') + '@g' + String(snapshot.generation) + pinSuffix + hashSuffix;
}

function encodeCursor(state: ProfileCursorState): string {
  return JSON.stringify(state);
}

function parseMatchingCursor(
  cursor: string | undefined,
  authority: IntelligenceAuthorityContext,
): ProfileCursorState | undefined {
  if (!cursor) return undefined;
  try {
    const parsed: unknown = JSON.parse(cursor);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const candidate = parsed as Record<string, unknown>;
    if (candidate.v !== 1) return undefined;
    if (candidate.partitionKey !== authority.partitionKey) return undefined;
    if (candidate.lane !== 'private' && candidate.lane !== 'organizational') return undefined;
    if (candidate.lane !== authority.lane) return undefined;
    const candidateSeat = typeof candidate.seatId === 'string' ? candidate.seatId : undefined;
    if (candidateSeat !== authority.seatId) return undefined;
    if (typeof candidate.revision !== 'string' || candidate.revision.length === 0) return undefined;
    if (typeof candidate.profileName !== 'string' || candidate.profileName.length === 0) return undefined;
    if (typeof candidate.generation !== 'number' || !Number.isInteger(candidate.generation)) return undefined;
    if (candidate.directionScope !== 'personal' && candidate.directionScope !== 'org-seat') return undefined;
    if (
      !Array.isArray(candidate.itemIds) ||
      candidate.itemIds.some((id) => typeof id !== 'string' || id.length === 0)
    ) {
      return undefined;
    }
    return {
      v: 1,
      partitionKey: candidate.partitionKey,
      lane: candidate.lane,
      ...(candidateSeat !== undefined ? { seatId: candidateSeat } : {}),
      revision: candidate.revision,
      profileName: candidate.profileName,
      generation: candidate.generation,
      directionScope: candidate.directionScope,
      itemIds: [...candidate.itemIds],
    };
  } catch {
    return undefined;
  }
}

function computeExpiresAt(nowIso: string, ttlMs: number): string {
  const baseMs = Date.parse(nowIso);
  const effectiveNow = Number.isFinite(baseMs) ? baseMs : Date.now();
  return new Date(effectiveNow + ttlMs).toISOString();
}

function profileRef(profileName: string, revision: string): IntelligenceReference {
  return {
    namespace: PROFILE_INTELLIGENCE_NAMESPACE,
    resourceType: 'profile',
    resourceId: profileName,
    revision,
  };
}

function baseCorrelationKeys(
  directionScope: ProfileDirectionScope,
  generation: number,
  profileName: string,
): TypedCorrelationKey[] {
  return [
    { namespace: PROFILE_INTELLIGENCE_NAMESPACE, kind: 'direction-scope', value: directionScope },
    { namespace: PROFILE_INTELLIGENCE_NAMESPACE, kind: 'profile-generation', value: String(generation) },
    { namespace: PROFILE_INTELLIGENCE_NAMESPACE, kind: 'profile-name', value: profileName },
  ];
}

function formatObjectiveWindow(
  window: { readonly period: 'daily' | 'weekly' | 'monthly'; readonly timeZone: string } | undefined,
  deadline: string | undefined,
  observedAt: string,
): IntelligenceTimeWindow | undefined {
  if (deadline) {
    return {
      startAt: observedAt,
      endAt: deadline,
      label: 'deadline',
    };
  }
  if (window) {
    return {
      startAt: observedAt,
      endAt: observedAt,
      label: window.period + ' (' + window.timeZone + ')',
    };
  }
  return undefined;
}

function createSupersessionItem(args: {
  previous: ProfileCursorState;
  currentRef: IntelligenceReference | undefined;
  observedAt: string;
  expiresAt: string;
  audience: IntelligenceAudience;
}): IntelligenceSuppression {
  const targetRef = profileRef(args.previous.profileName, args.previous.revision);
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    id: 'po-profile:supersession:' + args.previous.revision + '->' + (args.currentRef?.revision ?? 'none'),
    revision: args.currentRef?.revision ?? 'cleared',
    observedAt: args.observedAt,
    expiresAt: args.expiresAt,
    audience: args.audience,
    kind: 'suppression',
    targetRefs: [targetRef],
    reason: 'not-actionable',
    until: args.expiresAt,
    references: args.currentRef ? [targetRef, args.currentRef] : [targetRef],
    ...(args.currentRef ? { invalidatedBy: [args.currentRef] } : {}),
  };
}

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

function itemRenderedChars(item: IntelligenceContribution): number {
  switch (item.kind) {
    case 'direction':
      return item.desiredOutcome.length;
    case 'signal':
      return item.summary.length;
    case 'guidance':
      return item.text.length;
    case 'opportunity':
      return item.summary.length + item.expectedBenefit.length;
    case 'suppression':
      return item.reason.length;
    case 'inspection':
      return item.namespace.length + item.operation.length;
  }
}

function truncateText(value: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (value.length <= maxChars) return value;
  if (maxChars === 1) return '…';
  return value.slice(0, maxChars - 1).trimEnd() + '…';
}

function fitItemToRenderedBudget(
  item: IntelligenceContribution,
  remainingChars: number,
): IntelligenceContribution | undefined {
  const cost = itemRenderedChars(item);
  if (cost <= remainingChars) return item;
  if (remainingChars < 32) return undefined;
  if (item.kind === 'direction') {
    const desiredOutcome = truncateText(item.desiredOutcome, remainingChars);
    return desiredOutcome.length > 0 ? { ...item, desiredOutcome } : undefined;
  }
  if (item.kind === 'guidance') {
    const text = truncateText(item.text, remainingChars);
    return text.length > 0 ? { ...item, text } : undefined;
  }
  return undefined;
}

function failClosedBatch(previous: ProfileCursorState | undefined): IntelligenceDeltaBatch {
  return {
    items: [],
    removedIds: previous ? [...previous.itemIds] : [],
    isDelta: true,
  };
}

/**
 * Builds the production session tenancy verifier backed by PROFILE_TENANCY_CONTRACT
 * (pinOrg / readMember) when hosted, or proven local-owner identity when running locally.
 * Never infers org-seat authority from a profile name prefix.
 */
export function createProfileSessionTenancyVerifier(
  options: ProfileSessionTenancyVerifierOptions,
): ProfileTenancyVerifier {
  return async (snapshot, context) => {
    if (options.signal.aborted || snapshot.signal.aborted || context.signal.aborted) {
      return undefined;
    }

    const profileName = safeNonEmpty(snapshot.profileName);
    if (!profileName) return undefined;

    const hasOrgPrefix = profileName.startsWith(ORG_PROFILE_PREFIX);
    const tenancy = options.readTenancy();
    const { authority } = context;

    if (tenancy) {
      const starter = options.readStarter();
      const issuer = safeNonEmpty(starter?.issuer);
      const subject = safeNonEmpty(starter?.subject);
      if (!starter || !issuer || !subject) return undefined;
      if (issuer !== authority.principalIssuer || subject !== authority.principalSubject) return undefined;

      const requiresOrgVerification =
        hasOrgPrefix || authority.lane === 'organizational' || authority.constituency === 'org-seat';

      if (requiresOrgVerification) {
        const org = safeNonEmpty(starter.org);
        const workspaceId = safeNonEmpty(options.readWorkspaceId());
        const sessionId = safeNonEmpty(options.readSessionId());
        const orgProfileId = safeNonEmpty(hasOrgPrefix ? profileName.slice(ORG_PROFILE_PREFIX.length) : profileName);
        if (!org || !workspaceId || !sessionId || !orgProfileId) return undefined;
        if (authority.workspaceId !== undefined && authority.workspaceId !== workspaceId) return undefined;
        if (authority.sessionId !== sessionId) return undefined;

        const pin = await tenancy.pinOrg(starter, workspaceId, sessionId, orgProfileId, 'read');
        if (pin.ref.scope !== 'org' || pin.ref.id !== orgProfileId) return undefined;

        return {
          scope: 'org-seat',
          profileName,
          orgProfileId: pin.ref.id,
          org,
          version: pin.version,
          workspaceId,
          sessionId,
          ...(authority.seatId ? { seatId: authority.seatId } : {}),
          ...(pin.routines ? { routines: pin.routines } : {}),
          ...(pin.objectives ? { objectives: pin.objectives } : {}),
        };
      }

      if (authority.lane !== 'private') return undefined;
      const member = await tenancy.readMember(starter, profileName);
      if (member.ref.scope !== 'member' || member.ref.id !== profileName) return undefined;

      return {
        scope: 'personal',
        profileName,
        principalIssuer: issuer,
        principalSubject: subject,
      };
    }

    // No tenancy contract bound (local computer host): never grant org-seat or accept org: prefix.
    if (hasOrgPrefix || authority.lane === 'organizational' || authority.constituency === 'org-seat') {
      return undefined;
    }
    if (authority.identityKind !== 'local-owner') return undefined;

    const appliedOwner = options.readAppliedOwner();
    if (!appliedOwner || appliedOwner.origin !== 'personal' || appliedOwner.name !== profileName) {
      return undefined;
    }

    return {
      scope: 'personal',
      profileName,
      principalIssuer: authority.principalIssuer,
      principalSubject: authority.principalSubject,
    };
  };
}

/**
 * Creates the read-only po-profile intelligence contributor.
 * Projects only detached, structured applied settings (routines, reporting objectives,
 * steering preferences) after verifying applied profile tenancy. Never infers org-seat
 * authority from profile names and never reads raw persona prose, memory, env, or secrets.
 */
export function createProfileIntelligenceContributor(
  options: ProfileIntelligenceContributorOptions,
): ProfileIntelligenceContributor {
  const ttlMs =
    typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? options.ttlMs
      : DEFAULT_PROFILE_INTELLIGENCE_TTL_MS;

  return defineIntelligenceContributor({
    id: PROFILE_INTELLIGENCE_CONTRIBUTOR_ID,
    label: 'Po Profile',
    version: '1',
    description:
      'Applied profile direction (routines, reporting objectives, steering preferences), advisory guidance, and supersession on profile revision changes.',
    families: PROFILE_INTELLIGENCE_FAMILIES,
    supportsDelta: true,
    maxSignalCount: MAX_PROFILE_INTELLIGENCE_SIGNALS,
    async collect(context: IntelligenceCollectContext): Promise<IntelligenceDeltaBatch> {
      if (context.signal.aborted) {
        throw createAbortError(context.signal);
      }

      const previous = parseMatchingCursor(context.cursor, context.authority);
      const snapshot = options.readApplied();
      const observedAt = context.now;
      const expiresAt = computeExpiresAt(observedAt, ttlMs);

      const profileName = snapshot && !snapshot.signal.aborted ? safeNonEmpty(snapshot.profileName) : undefined;
      if (!snapshot || !profileName) {
        if (previous) {
          const withdrawalAudience = buildAudience(previous.directionScope, context.authority);
          const items: IntelligenceContribution[] = withdrawalAudience
            ? [
                createSupersessionItem({
                  previous,
                  currentRef: undefined,
                  observedAt,
                  expiresAt,
                  audience: withdrawalAudience,
                }),
              ]
            : [];
          const withdrawalBatch: IntelligenceDeltaBatch = {
            items,
            removedIds: [...previous.itemIds],
            isDelta: true,
          };
          if (
            items.length > 0 &&
            (itemRenderedChars(items[0]) > MAX_PROFILE_INTELLIGENCE_RENDERED_CHARS ||
              utf8ByteLength(JSON.stringify(withdrawalBatch)) > MAX_PROFILE_INTELLIGENCE_PAYLOAD_BYTES)
          ) {
            return {
              items: [],
              removedIds: [...previous.itemIds],
              isDelta: true,
            };
          }
          return withdrawalBatch;
        }
        return { items: [], removedIds: [], isDelta: true };
      }

      // Fail closed when no tenancy verifier is wired.
      if (!options.verifyTenancy) {
        return failClosedBatch(previous);
      }

      let rawVerified: VerifiedProfileTenancy | undefined;
      try {
        rawVerified = await options.verifyTenancy(snapshot, context);
      } catch {
        if (context.signal.aborted) {
          throw createAbortError(context.signal);
        }
        return failClosedBatch(previous);
      }

      if (context.signal.aborted) {
        throw createAbortError(context.signal);
      }

      // Re-verify the applied snapshot did not change or abort during async tenancy verification.
      const currentSnapshot = options.readApplied();
      if (
        snapshot.signal.aborted ||
        !currentSnapshot ||
        currentSnapshot.signal.aborted ||
        currentSnapshot.generation !== snapshot.generation ||
        safeNonEmpty(currentSnapshot.profileName) !== profileName
      ) {
        return failClosedBatch(previous);
      }

      const verified = validateVerifiedTenancy(rawVerified, profileName, context.authority);
      if (!verified) {
        return failClosedBatch(previous);
      }

      const directionScope: ProfileDirectionScope = verified.scope;
      const audience = buildAudience(directionScope, context.authority);
      if (!audience) {
        return failClosedBatch(previous);
      }

      const revision = computeRevision(snapshot, verified);
      if (previous && previous.revision === revision && previous.directionScope === directionScope) {
        return {
          items: [],
          removedIds: [],
          nextCursor: context.cursor,
          isDelta: true,
        };
      }

      const currentRef = profileRef(profileName, revision);
      const correlationKeys = baseCorrelationKeys(directionScope, snapshot.generation, profileName);
      const items: IntelligenceContribution[] = [];
      const emittedIds: string[] = [];
      let usedRenderedChars = 0;
      let usedSignals = 0;

      const buildBatch = (batchItems: IntelligenceContribution[], batchIds: string[]): IntelligenceDeltaBatch => {
        const idSet = new Set(batchIds);
        const removedIds = previous ? previous.itemIds.filter((id) => !idSet.has(id)) : [];
        const nextCursor = encodeCursor({
          v: 1,
          partitionKey: context.authority.partitionKey,
          lane: context.authority.lane,
          ...(context.authority.seatId !== undefined ? { seatId: context.authority.seatId } : {}),
          revision,
          profileName,
          generation: snapshot.generation,
          directionScope,
          itemIds: batchIds,
        });
        return {
          items: batchItems,
          removedIds,
          nextCursor,
          isDelta: Boolean(previous),
        };
      };

      const pushItem = (rawItem: IntelligenceContribution) => {
        if (items.length >= MAX_PROFILE_INTELLIGENCE_ITEMS) return;
        const nextSignals = usedSignals + (rawItem.kind === 'signal' ? 1 : 0);
        if (nextSignals > MAX_PROFILE_INTELLIGENCE_SIGNALS) return;
        const remainingChars = MAX_PROFILE_INTELLIGENCE_RENDERED_CHARS - usedRenderedChars;
        const item = fitItemToRenderedBudget(rawItem, remainingChars);
        if (!item) return;
        const nextItems = [...items, item];
        const nextIds = [...emittedIds, item.id];
        const candidateBatch = buildBatch(nextItems, nextIds);
        if (utf8ByteLength(JSON.stringify(candidateBatch)) > MAX_PROFILE_INTELLIGENCE_PAYLOAD_BYTES) return;
        items.push(item);
        emittedIds.push(item.id);
        usedRenderedChars += itemRenderedChars(item);
        usedSignals = nextSignals;
      };

      // Supersede prior profile revision when generation, pin version, or direction scope changed within the same authority.
      if (previous && (previous.revision !== revision || previous.directionScope !== directionScope)) {
        pushItem(
          createSupersessionItem({
            previous,
            currentRef,
            observedAt,
            expiresAt,
            audience,
          }),
        );
      }

      // Org-seat directions come strictly from verified profileTenancy pinOrg/projectPersona outputs,
      // never from mutable snapshot.settings that could carry unverified private data.
      const routines = verified.scope === 'org-seat' ? (verified.routines ?? []) : (snapshot.settings?.routines ?? []);
      const objectives =
        verified.scope === 'org-seat' ? (verified.objectives ?? []) : (snapshot.settings?.objectives ?? []);

      // 1. Routine directions (distinct resourceType: profile-routine, never merged with po-goal or ProfileObjective).
      for (const routine of routines) {
        const routineId = safeNonEmpty(routine.id);
        const objective = safeNonEmpty(routine.objective);
        if (!routineId || !objective) continue;
        const routineRef: IntelligenceReference = {
          namespace: PROFILE_INTELLIGENCE_NAMESPACE,
          resourceType: 'profile-routine',
          resourceId: routineId,
          revision,
        };
        const direction: IntelligenceDirection = {
          version: PO_INTELLIGENCE_SCHEMA_VERSION,
          id: 'po-profile:direction:routine:' + directionScope + ':' + profileName + ':' + routineId,
          revision,
          observedAt,
          expiresAt,
          audience,
          kind: 'direction',
          constituency: context.authority.constituency,
          objectiveRef: routineRef,
          desiredOutcome: objective,
          priority: 'normal' satisfies IntelligencePriority,
          references: [currentRef, routineRef],
          correlationKeys: [
            ...correlationKeys,
            { namespace: PROFILE_INTELLIGENCE_NAMESPACE, kind: 'routine-id', value: routineId },
          ],
        };
        pushItem(direction);
      }

      // 2. Reporting objective directions (distinct resourceType: profile-objective).
      for (const obj of objectives) {
        const objectiveId = safeNonEmpty(obj.id);
        const doneCondition = safeNonEmpty(obj.doneCondition);
        if (!objectiveId || !doneCondition) continue;
        const objectiveRef: IntelligenceReference = {
          namespace: PROFILE_INTELLIGENCE_NAMESPACE,
          resourceType: 'profile-objective',
          resourceId: objectiveId,
          revision,
        };
        const window = formatObjectiveWindow(obj.window, obj.deadline, observedAt);
        const direction: IntelligenceDirection = {
          version: PO_INTELLIGENCE_SCHEMA_VERSION,
          id: 'po-profile:direction:objective:' + directionScope + ':' + profileName + ':' + objectiveId,
          revision,
          observedAt,
          expiresAt,
          audience,
          kind: 'direction',
          constituency: context.authority.constituency,
          objectiveRef,
          desiredOutcome: obj.measure + ': target ' + String(obj.target) + ' ' + obj.unit + ' (' + doneCondition + ')',
          priority: 'high' satisfies IntelligencePriority,
          ...(window ? { window } : {}),
          references: [currentRef, objectiveRef],
          correlationKeys: [
            ...correlationKeys,
            { namespace: PROFILE_INTELLIGENCE_NAMESPACE, kind: 'objective-id', value: objectiveId },
          ],
        };
        pushItem(direction);
      }

      // 3. Steering preferences guidance (personal private lane only; never leak unverified settings into org-seat).
      if (verified.scope === 'personal') {
        const settings = snapshot.settings;
        const wakePrompt = safeNonEmpty(settings?.wake?.prompt);
        const steeringParts: string[] = [];
        if (settings?.preset) steeringParts.push('preset=' + settings.preset);
        if (settings?.domains && settings.domains.length > 0) {
          steeringParts.push('domains=' + settings.domains.join(','));
        }
        if (settings?.wake?.periodMs) {
          steeringParts.push('wakePeriodMs=' + String(settings.wake.periodMs));
        }
        if (steeringParts.length > 0 || wakePrompt) {
          const steeringRef: IntelligenceReference = {
            namespace: PROFILE_INTELLIGENCE_NAMESPACE,
            resourceType: 'profile-steering',
            resourceId: profileName,
            revision,
          };
          const prefix = '[' + directionScope + '] ';
          const guidanceText = wakePrompt
            ? prefix + (steeringParts.length > 0 ? steeringParts.join('; ') + ': ' : '') + wakePrompt
            : prefix + 'Steering preferences: ' + steeringParts.join('; ');
          const guidance: IntelligenceGuidance = {
            version: PO_INTELLIGENCE_SCHEMA_VERSION,
            id: 'po-profile:guidance:steering:' + directionScope + ':' + profileName,
            revision,
            observedAt,
            expiresAt,
            audience,
            kind: 'guidance',
            appliesTo: [currentRef, steeringRef],
            guidanceType: 'profile-steering-preferences',
            text: guidanceText,
            references: [currentRef, steeringRef],
            correlationKeys,
          };
          pushItem(guidance);
        }
      }

      return buildBatch(items, emittedIds);
    },
  });
}
