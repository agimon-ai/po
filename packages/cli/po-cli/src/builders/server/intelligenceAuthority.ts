import type { WorkspaceRecord } from '@agimon-ai/po-core/history';
import type {
  IntelligenceAuthorityContext,
  IntelligenceConstituency,
  IntelligenceLane,
  PoIntelligenceAuthorityService,
} from '@agimon-ai/po-core/intelligence';
import type { SessionShare } from '@agimon-ai/po-core/packageApi';
import {
  PO_PERSONAL_SPACE,
  type PoSpaceCaller,
  type PoSpacePartitionLocation,
  type PoSpaceService,
} from '@agimon-ai/po-core/platform';
import { Hex } from 'effect/encoding';

import { cliHost } from '../../bin/hostBootstrap';
import { HostIntelligenceAuthorityError } from '../../dataTypes/intelligenceAuthorityErrors';
import { resolveVisibleWorkspaceIds } from './workspaceAdmission';

export type HostIntelligenceIdentityErrorCode =
  | 'missing-hosted-credentials'
  | 'invalid-authority-context'
  | 'invalid-partition'
  | 'lane-audience-mismatch'
  | 'invalid-seat-binding'
  | 'revoked-authority'
  | 'cross-partition-access';

export interface HostIntelligencePrincipal {
  readonly issuer: string;
  readonly subject: string;
  readonly identityKind: 'local-owner' | 'hosted';
  readonly org?: string;
}

export interface HostIntelligenceSeatBinding {
  readonly seatId: string;
  readonly verified: boolean;
  readonly workspaceId?: string;
}

export type HostIntelligencePartitionBinding =
  | { readonly kind: 'personal'; readonly spaceId?: string; readonly localTenancy?: string }
  | {
      readonly kind: 'personal-in-space';
      /** Must come from an already-resolved Space partition; this host helper never enables nested storage. */
      readonly location: Pick<PoSpacePartitionLocation, 'parentSpaceId' | 'parentIncarnation' | 'providerIdentity'>;
      readonly localTenancy?: string;
    }
  | { readonly kind: 'workspace'; readonly workspaceId: string; readonly spaceId?: string }
  | { readonly kind: 'org-seat'; readonly workspaceId?: string; readonly spaceId?: string };

export interface ComposeHostIntelligenceAuthorityInput {
  readonly environmentKind: 'local' | 'hosted';
  readonly principal?: HostIntelligencePrincipal;
  readonly records: readonly WorkspaceRecord[];
  readonly workspaceId?: string;
  /** Optional caller/relay workspace admission filter matching `GET /api/workspace-coordination`. */
  readonly allowsWorkspace?: (workspaceId: string) => boolean;
  readonly partition: HostIntelligencePartitionBinding;
  readonly constituency: IntelligenceConstituency;
  readonly lane?: IntelligenceLane;
  readonly sessionId: string;
  readonly sessionGeneration: string;
  readonly trustedAssistant: boolean;
  readonly seatBinding?: HostIntelligenceSeatBinding;
  readonly share?: SessionShare;
  readonly sessionAudience?: 'private' | 'shared';
  readonly grants: readonly string[];
  readonly permittedDestinations: readonly string[];
  readonly derivePermittedDestinations?: (target: HostPermittedDestinationsTarget) => readonly string[];
}

export interface HostPermittedDestinationsTarget {
  readonly sessionId: string;
  readonly lane: IntelligenceLane;
  readonly constituency: IntelligenceConstituency;
  readonly partitionKey: string;
  readonly trustedAssistant: boolean;
  readonly sessionAudience: 'private' | 'shared';
  readonly seatBinding?: HostIntelligenceSeatBinding;
}

export interface DeriveHostSelfOnlyDestinationsInput extends HostPermittedDestinationsTarget {
  readonly selfWakeAuthorized: boolean;
}

/**
 * Derives the narrowest same-session/self-only wake destination for a verified authority context.
 *
 * Security invariants:
 * - Never opens external targets (`org:*`, `workspace:*`, cross-session or cross-partition IDs).
 * - Never grants permissions or applies implicit defaults.
 * - For the private lane, emits `private:${partitionKey}` only when the caller is a verified
 *   trusted assistant in a private session with actual current self-wake authority.
 * - For the organizational lane (verified eligible seat), emits `seat:${seatId}` only when the
 *   seat binding is verified and self-wake authority is currently authorized.
 * - Fails closed (`[]`) in every other case.
 */
export function deriveHostSelfOnlyDestinations(input: DeriveHostSelfOnlyDestinationsInput): readonly string[] {
  if (!input.selfWakeAuthorized || !isNonEmpty(input.sessionId) || !isNonEmpty(input.partitionKey)) {
    return Object.freeze([]);
  }
  if (input.lane === 'private') {
    if (!input.trustedAssistant || input.sessionAudience !== 'private') {
      return Object.freeze([]);
    }
    return Object.freeze([`private:${input.partitionKey}`]);
  }
  if (
    input.lane === 'organizational' &&
    input.constituency === 'org-seat' &&
    input.seatBinding?.verified === true &&
    isNonEmpty(input.seatBinding.seatId)
  ) {
    return Object.freeze([`seat:${input.seatBinding.seatId}`]);
  }
  return Object.freeze([]);
}

/**
 * Returns true when a session share widens audience beyond the session starter,
 * or when share metadata is malformed and cannot be proven private.
 */
export function isSharedSessionShare(share: SessionShare | undefined): boolean {
  if (share === undefined) return false;
  if (share.visibility !== 'private') return true;
  if (share.view !== undefined && (!Array.isArray(share.view) || share.view.length > 0)) return true;
  if (!Array.isArray(share.interact) || share.interact.length > 0) return true;
  return false;
}

/**
 * Walks session ancestry to determine whether the session or any ancestor has a
 * shared audience. Fails closed (returns true) on missing ancestors, cycles, or
 * chains exceeding `maxDepth`.
 */
export function hasSharedSessionAudience(
  sessionId: string,
  lookup: (id: string) => { readonly parentSessionId?: string; readonly share?: SessionShare } | undefined,
  maxDepth = 8,
): boolean {
  let id: string | undefined = sessionId;
  const seen = new Set<string>();
  for (let depth = 0; depth <= maxDepth && id !== undefined; depth += 1) {
    if (seen.has(id)) return true;
    seen.add(id);
    const record = lookup(id);
    if (record === undefined) return depth > 0;
    if (isSharedSessionShare(record.share)) return true;
    id = record.parentSessionId;
  }
  return id !== undefined;
}

function isNonEmpty(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeSortedUnique(values: readonly string[]): readonly string[] {
  const unique = new Set<string>();
  for (const value of values) {
    if (isNonEmpty(value)) unique.add(value);
  }
  return Object.freeze([...unique].sort((a, b) => a.localeCompare(b)));
}

/**
 * Computes the canonical SHA-256 authority fingerprint using the exact v1 payload
 * format defined by `@agimon-ai/po-intelligence`.
 */
export function computeHostAuthorityFingerprint(
  context: Omit<IntelligenceAuthorityContext, 'authorityFingerprint'>,
): string {
  const payload = JSON.stringify([
    'po-intelligence-authority-v1',
    context.principalIssuer,
    context.principalSubject,
    context.identityKind,
    context.constituency,
    context.lane,
    context.partitionKey,
    context.spaceId ?? '',
    context.parentSpaceId ?? '',
    context.workspaceId ?? '',
    context.sessionId,
    context.sessionGeneration,
    context.trustedAssistant,
    context.seatId ?? '',
    normalizeSortedUnique(context.grants),
    normalizeSortedUnique(context.permittedDestinations),
  ]);
  const digest = cliHost.hostCrypto.sha256Sync?.(new TextEncoder().encode(payload));
  if (!digest) throw new Error('SHA-256 is unavailable.');
  return Hex.encode(digest);
}

/**
 * Host composition helper constructing an immutable `IntelligenceAuthorityContext` from
 * verified principal, workspace admission (`resolveVisibleWorkspaceIds`), optional resolved
 * Space/nested-Personal-Space partition, constituency, and verified seat binding.
 *
 * Security invariants:
 * - Missing hosted credentials fail closed (never infer local host-owner identity).
 * - Does not enable nested Personal Space storage; `personal-in-space` requires a pre-resolved
 *   partition carrying `parentSpaceId`, `parentIncarnation`, and `providerIdentity`.
 * - Workspace partitions and workspace-bound seats fail closed when the workspace is unadmitted,
 *   sandboxed, or hidden by `allowsWorkspace`.
 */
export function composeHostIntelligenceAuthority(
  input: ComposeHostIntelligenceAuthorityInput,
): IntelligenceAuthorityContext {
  const principal = input.principal;
  if (input.environmentKind === 'hosted') {
    if (
      principal === undefined ||
      principal.identityKind !== 'hosted' ||
      !isNonEmpty(principal.issuer) ||
      !isNonEmpty(principal.subject)
    ) {
      throw new HostIntelligenceAuthorityError({
        code: 'missing-hosted-credentials',
        message:
          'Hosted intelligence authority requires verified hosted principal credentials; local-owner fallback is forbidden.',
      });
    }
  } else if (principal === undefined || !isNonEmpty(principal.issuer) || !isNonEmpty(principal.subject)) {
    throw new HostIntelligenceAuthorityError({
      code: 'invalid-authority-context',
      message: 'Intelligence authority requires a verified principal with non-empty issuer and subject.',
    });
  }

  if (!isNonEmpty(input.sessionId) || !isNonEmpty(input.sessionGeneration)) {
    throw new HostIntelligenceAuthorityError({
      code: 'invalid-authority-context',
      message: 'Intelligence authority requires non-empty sessionId and sessionGeneration.',
    });
  }

  const targetWorkspaceId =
    input.partition.kind === 'workspace'
      ? input.partition.workspaceId
      : input.partition.kind === 'org-seat'
        ? (input.partition.workspaceId ?? input.workspaceId)
        : input.workspaceId;

  if (targetWorkspaceId !== undefined) {
    const served = input.records.filter((record) => record.sandbox === undefined);
    const visibleWorkspaceIds = resolveVisibleWorkspaceIds(served, input.allowsWorkspace);
    if (!visibleWorkspaceIds.has(targetWorkspaceId)) {
      throw new HostIntelligenceAuthorityError({
        code: 'revoked-authority',
        message: `Workspace '${targetWorkspaceId}' is not admitted or visible under current host policy.`,
      });
    }
    if (input.workspaceId !== undefined && input.workspaceId !== targetWorkspaceId) {
      throw new HostIntelligenceAuthorityError({
        code: 'cross-partition-access',
        message: 'Partition workspaceId does not match session workspaceId.',
      });
    }
  } else if (input.partition.kind === 'workspace') {
    throw new HostIntelligenceAuthorityError({
      code: 'revoked-authority',
      message: 'workspace partition requires an admitted workspaceId.',
    });
  }

  const seatVerified = input.seatBinding?.verified === true && isNonEmpty(input.seatBinding.seatId);
  if (input.seatBinding !== undefined && !seatVerified) {
    throw new HostIntelligenceAuthorityError({
      code: 'invalid-seat-binding',
      message: 'Supplied seat binding is not verified or missing seatId.',
    });
  }
  const seatId = seatVerified ? input.seatBinding?.seatId : undefined;
  if (
    seatVerified &&
    input.seatBinding?.workspaceId !== undefined &&
    targetWorkspaceId !== undefined &&
    input.seatBinding.workspaceId !== targetWorkspaceId
  ) {
    throw new HostIntelligenceAuthorityError({
      code: 'invalid-seat-binding',
      message: 'Verified seat binding workspaceId does not match admitted workspaceId.',
    });
  }

  let lane: IntelligenceLane;
  if (input.partition.kind === 'personal-in-space' || input.constituency === 'personal') {
    if (input.lane === 'organizational') {
      throw new HostIntelligenceAuthorityError({
        code: 'lane-audience-mismatch',
        message: 'Personal and personal-in-space scopes cannot be placed in the organizational lane.',
      });
    }
    if (input.partition.kind === 'personal-in-space' && input.constituency === 'org-seat') {
      throw new HostIntelligenceAuthorityError({
        code: 'lane-audience-mismatch',
        message: 'personal-in-space partition cannot be combined with the org-seat constituency.',
      });
    }
    lane = 'private';
  } else if (input.constituency === 'org-seat' || input.partition.kind === 'org-seat') {
    if (!seatVerified) {
      throw new HostIntelligenceAuthorityError({
        code: 'invalid-seat-binding',
        message: 'org-seat constituency and partition require a verified seat binding.',
      });
    }
    if (input.lane === 'private') {
      throw new HostIntelligenceAuthorityError({
        code: 'lane-audience-mismatch',
        message: 'org-seat constituency cannot be downgraded to the private lane.',
      });
    }
    lane = 'organizational';
  } else if (input.lane === 'organizational') {
    if (!seatVerified) {
      throw new HostIntelligenceAuthorityError({
        code: 'invalid-seat-binding',
        message: 'hybrid-personal-supporting-org in the organizational lane requires a verified seat binding.',
      });
    }
    lane = 'organizational';
  } else {
    lane = 'private';
  }

  if (lane === 'private' && (input.sessionAudience === 'shared' || isSharedSessionShare(input.share))) {
    throw new HostIntelligenceAuthorityError({
      code: 'lane-audience-mismatch',
      message: 'Private intelligence lane cannot operate on a shared or unverifiable session audience.',
    });
  }

  const enc = (value: string): string => encodeURIComponent(value);
  let partitionKey: string;
  let spaceId: string | undefined;
  let parentSpaceId: string | undefined;

  switch (input.partition.kind) {
    case 'personal':
      partitionKey = `personal:${enc(principal.issuer)}:${enc(principal.subject)}:${enc(input.partition.localTenancy ?? '')}`;
      spaceId = input.partition.spaceId;
      break;
    case 'personal-in-space': {
      const { providerIdentity, parentSpaceId: parentId, parentIncarnation } = input.partition.location;
      if (
        !isNonEmpty(providerIdentity) ||
        !isNonEmpty(parentId) ||
        !isNonEmpty(parentIncarnation) ||
        parentId.trim() !== parentId ||
        parentId === PO_PERSONAL_SPACE ||
        parentId.startsWith('@space:')
      ) {
        throw new HostIntelligenceAuthorityError({
          code: 'invalid-partition',
          message:
            'personal-in-space partition requires non-empty providerIdentity, parentIncarnation, and a non-root parentSpaceId.',
        });
      }
      parentSpaceId = parentId;
      partitionKey = `personal-in-space:${enc(providerIdentity)}:${enc(parentId)}:${enc(parentIncarnation)}:${enc(principal.issuer)}:${enc(principal.subject)}:${enc(principal.org ?? '')}:${enc(input.partition.localTenancy ?? '')}`;
      break;
    }
    case 'workspace':
      partitionKey = `workspace:${enc(input.partition.workspaceId)}:${enc(principal.issuer)}:${enc(principal.subject)}`;
      spaceId = input.partition.spaceId;
      break;
    case 'org-seat':
      if (!isNonEmpty(seatId)) {
        throw new HostIntelligenceAuthorityError({
          code: 'invalid-seat-binding',
          message: 'org-seat partition requires a verified seatId.',
        });
      }
      partitionKey = `org-seat:${enc(seatId)}:${enc(input.partition.workspaceId ?? '')}:${enc(principal.issuer)}:${enc(principal.subject)}`;
      spaceId = input.partition.spaceId;
      break;
  }

  const base: {
    principalIssuer: string;
    principalSubject: string;
    identityKind: IntelligenceAuthorityContext['identityKind'];
    constituency: IntelligenceConstituency;
    lane: IntelligenceLane;
    partitionKey: string;
    spaceId?: string;
    parentSpaceId?: string;
    workspaceId?: string;
    sessionId: string;
    sessionGeneration: string;
    trustedAssistant: boolean;
    seatId?: string;
    grants: string[];
    permittedDestinations: string[];
  } = {
    principalIssuer: principal.issuer,
    principalSubject: principal.subject,
    identityKind: principal.identityKind,
    constituency: input.constituency,
    lane,
    partitionKey,
    sessionId: input.sessionId,
    sessionGeneration: input.sessionGeneration,
    trustedAssistant: input.trustedAssistant,
    grants: Object.freeze([...normalizeSortedUnique(input.grants)]) as string[],
    permittedDestinations: Object.freeze([
      ...normalizeSortedUnique(
        input.derivePermittedDestinations
          ? input.derivePermittedDestinations({
              sessionId: input.sessionId,
              lane,
              constituency: input.constituency,
              partitionKey,
              trustedAssistant: input.trustedAssistant,
              sessionAudience:
                input.sessionAudience === 'shared' || isSharedSessionShare(input.share) ? 'shared' : 'private',
              seatBinding: seatVerified ? input.seatBinding : undefined,
            })
          : input.permittedDestinations,
      ),
    ]) as string[],
  };
  if (isNonEmpty(spaceId)) base.spaceId = spaceId;
  if (isNonEmpty(parentSpaceId)) base.parentSpaceId = parentSpaceId;
  if (isNonEmpty(targetWorkspaceId)) base.workspaceId = targetWorkspaceId;
  if (isNonEmpty(seatId)) base.seatId = seatId;

  const authorityFingerprint = computeHostAuthorityFingerprint(base);
  return Object.freeze({ ...base, authorityFingerprint }) as IntelligenceAuthorityContext;
}

export interface HostSessionRecordSnapshot {
  readonly sessionId: string;
  readonly workspaceId?: string;
  readonly parentSpaceId?: string;
  readonly parentSessionId?: string;
  readonly sessionProvenance?: string;
  readonly startedBy?: {
    readonly issuer: string;
    readonly subject: string;
    readonly org?: string;
  };
  readonly share?: SessionShare;
  readonly trustedAssistant?: boolean;
}

export interface HostCoordinatorSeatCandidate {
  readonly id: string;
  readonly workspaceId?: string;
  readonly parentSessionId?: string;
  readonly sessionProvenance?: string;
}

export interface HostCoordinatorWorkspaceCandidate {
  readonly id: string;
  readonly available?: boolean;
  readonly sandbox?: string;
  readonly kind?: string;
}

export interface ResolveHostCoordinatorSeatBindingInput {
  readonly session: HostSessionRecordSnapshot;
  readonly liveSession: HostCoordinatorSeatCandidate | undefined;
  readonly liveSessions: readonly HostCoordinatorSeatCandidate[];
  readonly hubWorkspaces: readonly HostCoordinatorWorkspaceCandidate[];
  readonly records: readonly WorkspaceRecord[];
  readonly coordinatorProvenance: string;
}

/**
 * Verifies whether a session is the unique live coordinator incumbent for an admitted,
 * available, non-sandboxed workspace. Returns `undefined` for non-coordinator or forked
 * sessions, and `{ verified: false }` when coordinator provenance is claimed but cannot
 * be uniquely verified against live host state so authority composition fails closed.
 */
export function resolveHostCoordinatorSeatBinding(
  input: ResolveHostCoordinatorSeatBindingInput,
): HostIntelligenceSeatBinding | undefined {
  const { session, liveSession, liveSessions, hubWorkspaces, records, coordinatorProvenance } = input;
  const isRecordCoordinator =
    session.sessionProvenance === coordinatorProvenance && session.parentSessionId === undefined;
  const isLiveCoordinator =
    liveSession?.sessionProvenance === coordinatorProvenance && liveSession.parentSessionId === undefined;
  if (!isRecordCoordinator && !isLiveCoordinator) return undefined;

  const workspaceId = session.workspaceId;
  if (!isNonEmpty(workspaceId)) {
    return { seatId: '', verified: false };
  }
  const seatId = `workspace-coordinator:${workspaceId}`;
  if (
    liveSession === undefined ||
    liveSession.id !== session.sessionId ||
    liveSession.workspaceId !== workspaceId ||
    liveSession.parentSessionId !== undefined ||
    session.parentSessionId !== undefined ||
    liveSession.sessionProvenance !== coordinatorProvenance ||
    session.sessionProvenance !== coordinatorProvenance
  ) {
    return { seatId, verified: false, workspaceId };
  }

  const record = records.find((entry) => entry.id === workspaceId);
  const liveWorkspace = hubWorkspaces.find((entry) => entry.id === workspaceId);
  if (
    record === undefined ||
    record.kind === 'session' ||
    record.sandbox !== undefined ||
    liveWorkspace === undefined ||
    liveWorkspace.available === false ||
    liveWorkspace.sandbox !== undefined ||
    liveWorkspace.kind === 'session'
  ) {
    return { seatId, verified: false, workspaceId };
  }

  const liveIncumbents = liveSessions.filter(
    (candidate) =>
      candidate.workspaceId === workspaceId &&
      candidate.sessionProvenance === coordinatorProvenance &&
      candidate.parentSessionId === undefined,
  );
  if (liveIncumbents.length !== 1 || liveIncumbents[0]?.id !== session.sessionId) {
    return { seatId, verified: false, workspaceId };
  }

  return { seatId, verified: true, workspaceId };
}

export interface CreateHostIntelligenceAuthorityServiceOptions {
  readonly sessionId: string;
  readonly sessionGeneration: string;
  readonly isCurrent: () => boolean;
  readonly environmentKind: () => 'local' | 'hosted';
  readonly localOwner?: () => HostIntelligencePrincipal | undefined;
  readonly sessionRecord: () => HostSessionRecordSnapshot | undefined;
  readonly records: () => readonly WorkspaceRecord[];
  readonly allowsWorkspace?: (workspaceId: string) => boolean;
  readonly sessionAudience?: (session: HostSessionRecordSnapshot) => 'private' | 'shared';
  readonly seatBinding?: (session: HostSessionRecordSnapshot) => HostIntelligenceSeatBinding | undefined;
  readonly personalPartition?: (
    session: HostSessionRecordSnapshot,
    principal: HostIntelligencePrincipal,
  ) => Extract<HostIntelligencePartitionBinding, { kind: 'personal-in-space' }> | undefined;
  readonly grants?: (session: HostSessionRecordSnapshot) => readonly string[];
  readonly permittedDestinations?: (
    session: HostSessionRecordSnapshot,
    target: HostPermittedDestinationsTarget,
  ) => readonly string[];
}

export type HostPersonalPartitionBinding = Extract<HostIntelligencePartitionBinding, { kind: 'personal-in-space' }>;

export interface ResolveHostVerifiedPersonalPartitionInput {
  readonly sessionId: string;
  readonly sessionGeneration: string;
  readonly parentSpaceId: string;
  readonly principal: HostIntelligencePrincipal;
  readonly localTenancy?: string;
  readonly signal: AbortSignal;
}

export interface HostPersonalPartitionResolver {
  setSpaceService(service: Pick<PoSpaceService, 'resolvePartition'> | undefined): () => void;
  resolveVerifiedPartition(
    input: ResolveHostVerifiedPersonalPartitionInput,
  ): Promise<HostPersonalPartitionBinding | undefined>;
  getVerifiedPartition(
    session: HostSessionRecordSnapshot,
    principal: HostIntelligencePrincipal,
    sessionGeneration?: string,
  ): HostPersonalPartitionBinding | undefined;
  clearSession(sessionId: string): void;
  clearAll(): void;
}

function isValidParentSpaceId(parentSpaceId: string | undefined): parentSpaceId is string {
  return (
    isNonEmpty(parentSpaceId) &&
    parentSpaceId.trim() === parentSpaceId &&
    parentSpaceId !== PO_PERSONAL_SPACE &&
    !parentSpaceId.startsWith('@space:')
  );
}

/**
 * Bridges async `PoSpaceService.resolvePartition` to sync host authority resolution.
 * Never activates nested storage policy, fails closed when disabled or revoked,
 * and invalidates cached entries immediately on Space service reload/disposal.
 */
export function createHostPersonalPartitionResolver(): HostPersonalPartitionResolver {
  let currentService: Pick<PoSpaceService, 'resolvePartition'> | undefined;
  interface CachedEntry {
    readonly service: Pick<PoSpaceService, 'resolvePartition'>;
    readonly sessionGeneration: string;
    readonly parentSpaceId: string;
    readonly issuer: string;
    readonly subject: string;
    readonly org: string;
    readonly binding: HostPersonalPartitionBinding;
  }
  const cache = new Map<string, CachedEntry>();
  // Unique tokens fence late responses even if a cleared session ID is immediately reused.
  const pending = new Map<string, symbol>();

  const clearSession = (sessionId: string): void => {
    pending.delete(sessionId);
    cache.delete(sessionId);
  };

  const clearAll = (): void => {
    pending.clear();
    cache.clear();
  };

  return {
    setSpaceService(service) {
      if (currentService !== service) {
        clearAll();
        currentService = service;
      }
      return () => {
        if (currentService === service) {
          currentService = undefined;
          clearAll();
        }
      };
    },
    async resolveVerifiedPartition(input) {
      const hasSessionId = isNonEmpty(input.sessionId);
      const service = currentService;
      const resolvePartition = service?.resolvePartition;
      if (
        service === undefined ||
        resolvePartition === undefined ||
        !hasSessionId ||
        !isNonEmpty(input.sessionGeneration) ||
        !isValidParentSpaceId(input.parentSpaceId) ||
        !isNonEmpty(input.principal.issuer) ||
        !isNonEmpty(input.principal.subject)
      ) {
        if (hasSessionId) clearSession(input.sessionId);
        return undefined;
      }
      const caller: PoSpaceCaller = {
        principal: {
          issuer: input.principal.issuer,
          subject: input.principal.subject,
        },
        ...(isNonEmpty(input.principal.org) ? { org: input.principal.org } : {}),
      };
      const token = Symbol();
      pending.set(input.sessionId, token);
      let location: Awaited<ReturnType<NonNullable<PoSpaceService['resolvePartition']>>>;
      try {
        location = await resolvePartition.call(
          service,
          caller,
          { kind: 'personal-in-space', parentSpaceId: input.parentSpaceId },
          input.signal,
        );
      } catch (error) {
        if (pending.get(input.sessionId) === token) clearSession(input.sessionId);
        throw error;
      }
      if (pending.get(input.sessionId) !== token) return undefined;
      pending.delete(input.sessionId);
      if (currentService !== service || input.signal.aborted) {
        cache.delete(input.sessionId);
        return undefined;
      }
      if (
        location === undefined ||
        location.parentSpaceId !== input.parentSpaceId ||
        !isValidParentSpaceId(location.parentSpaceId) ||
        !isNonEmpty(location.parentIncarnation) ||
        !isNonEmpty(location.providerIdentity)
      ) {
        cache.delete(input.sessionId);
        return undefined;
      }
      const binding: HostPersonalPartitionBinding = Object.freeze({
        kind: 'personal-in-space',
        location: Object.freeze({
          parentSpaceId: location.parentSpaceId,
          parentIncarnation: location.parentIncarnation,
          providerIdentity: location.providerIdentity,
        }),
        ...(isNonEmpty(input.localTenancy) ? { localTenancy: input.localTenancy } : {}),
      });
      cache.set(input.sessionId, {
        service,
        sessionGeneration: input.sessionGeneration,
        parentSpaceId: input.parentSpaceId,
        issuer: input.principal.issuer,
        subject: input.principal.subject,
        org: input.principal.org ?? '',
        binding,
      });
      return binding;
    },
    getVerifiedPartition(session, principal, sessionGeneration) {
      if (currentService === undefined || currentService.resolvePartition === undefined) {
        return undefined;
      }
      const entry = cache.get(session.sessionId);
      if (entry === undefined || entry.service !== currentService) {
        return undefined;
      }
      if (sessionGeneration !== undefined && entry.sessionGeneration !== sessionGeneration) {
        return undefined;
      }
      if (session.parentSpaceId !== undefined && entry.parentSpaceId !== session.parentSpaceId) {
        return undefined;
      }
      if (
        entry.issuer !== principal.issuer ||
        entry.subject !== principal.subject ||
        entry.org !== (principal.org ?? '')
      ) {
        return undefined;
      }
      return entry.binding;
    },
    clearSession,
    clearAll,
  };
}

/**
 * Builds the session-bound host implementation of `PoIntelligenceAuthorityService`.
 * Callers cannot pass credentials or session overrides; every call re-derives authority
 * from live host state and fails closed when unavailable, revoked, or missing hosted credentials.
 */
export function createHostIntelligenceAuthorityService(
  options: CreateHostIntelligenceAuthorityServiceOptions,
): PoIntelligenceAuthorityService {
  return {
    resolve(): IntelligenceAuthorityContext {
      if (!options.isCurrent()) {
        throw new HostIntelligenceAuthorityError({
          code: 'revoked-authority',
          message: `Session '${options.sessionId}' intelligence authority is no longer current.`,
        });
      }
      const session = options.sessionRecord();
      if (session === undefined || session.sessionId !== options.sessionId) {
        throw new HostIntelligenceAuthorityError({
          code: 'revoked-authority',
          message: `Session '${options.sessionId}' record is unavailable under current host state.`,
        });
      }

      const environmentKind = options.environmentKind();
      let principal: HostIntelligencePrincipal | undefined;
      if (environmentKind === 'hosted') {
        if (
          session.startedBy !== undefined &&
          isNonEmpty(session.startedBy.issuer) &&
          isNonEmpty(session.startedBy.subject)
        ) {
          principal = {
            issuer: session.startedBy.issuer,
            subject: session.startedBy.subject,
            identityKind: 'hosted',
            ...(session.startedBy.org === undefined ? {} : { org: session.startedBy.org }),
          };
        }
      } else if (
        session.startedBy !== undefined &&
        isNonEmpty(session.startedBy.issuer) &&
        isNonEmpty(session.startedBy.subject)
      ) {
        principal = {
          issuer: session.startedBy.issuer,
          subject: session.startedBy.subject,
          identityKind: 'hosted',
          ...(session.startedBy.org === undefined ? {} : { org: session.startedBy.org }),
        };
      } else {
        principal = options.localOwner?.();
      }

      const seatBinding = options.seatBinding?.(session);
      const hasVerifiedSeat = seatBinding?.verified === true && isNonEmpty(seatBinding.seatId);
      let partition: HostIntelligencePartitionBinding;
      let constituency: IntelligenceConstituency;
      let lane: IntelligenceLane;
      const requestedParentSpaceId = session.parentSpaceId;
      if (requestedParentSpaceId !== undefined) {
        if (
          environmentKind === 'hosted' &&
          (principal === undefined ||
            principal.identityKind !== 'hosted' ||
            !isNonEmpty(principal.issuer) ||
            !isNonEmpty(principal.subject))
        ) {
          throw new HostIntelligenceAuthorityError({
            code: 'missing-hosted-credentials',
            message:
              'Hosted intelligence authority requires verified hosted principal credentials; local-owner fallback is forbidden.',
          });
        }
        if (principal === undefined || !isNonEmpty(principal.issuer) || !isNonEmpty(principal.subject)) {
          throw new HostIntelligenceAuthorityError({
            code: 'invalid-authority-context',
            message: 'Intelligence authority requires a verified principal with non-empty issuer and subject.',
          });
        }
        if (!isValidParentSpaceId(requestedParentSpaceId)) {
          throw new HostIntelligenceAuthorityError({
            code: 'invalid-partition',
            message: 'Requested personal-in-space parentSpaceId is invalid or targets root Personal Space.',
          });
        }
        let resolved: HostPersonalPartitionBinding | undefined;
        try {
          resolved = options.personalPartition?.(session, principal);
        } catch (error) {
          if (error instanceof HostIntelligenceAuthorityError) throw error;
          throw new HostIntelligenceAuthorityError({
            code: 'revoked-authority',
            message: 'Failed to verify requested personal-in-space partition against live host state.',
          });
        }
        if (resolved === undefined) {
          throw new HostIntelligenceAuthorityError({
            code: 'invalid-partition',
            message: `Personal-in-space partition for parent Space '${requestedParentSpaceId}' is unavailable, disabled, or unverified.`,
          });
        }
        if (resolved.location.parentSpaceId !== requestedParentSpaceId) {
          throw new HostIntelligenceAuthorityError({
            code: 'cross-partition-access',
            message: 'Resolved personal-in-space partition parentSpaceId does not match requested parentSpaceId.',
          });
        }
        if (hasVerifiedSeat) {
          throw new HostIntelligenceAuthorityError({
            code: 'lane-audience-mismatch',
            message: 'Nested personal-in-space session cannot be elevated to an org-seat partition.',
          });
        }
        partition = resolved;
        constituency = 'personal';
        lane = 'private';
      } else {
        const resolved =
          principal !== undefined && isNonEmpty(principal.issuer) && isNonEmpty(principal.subject)
            ? (() => {
                try {
                  return options.personalPartition?.(session, principal);
                } catch (error) {
                  if (error instanceof HostIntelligenceAuthorityError) throw error;
                  throw new HostIntelligenceAuthorityError({
                    code: 'revoked-authority',
                    message: 'Failed to verify personal-in-space partition against live host state.',
                  });
                }
              })()
            : undefined;
        if (resolved !== undefined) {
          if (hasVerifiedSeat) {
            throw new HostIntelligenceAuthorityError({
              code: 'lane-audience-mismatch',
              message: 'Nested personal-in-space session cannot be elevated to an org-seat partition.',
            });
          }
          partition = resolved;
          constituency = 'personal';
          lane = 'private';
        } else if (hasVerifiedSeat && session.workspaceId !== undefined) {
          partition = { kind: 'org-seat', workspaceId: session.workspaceId };
          constituency = 'org-seat';
          lane = 'organizational';
        } else if (session.workspaceId !== undefined) {
          partition = { kind: 'workspace', workspaceId: session.workspaceId };
          constituency = 'personal';
          lane = 'private';
        } else {
          partition = { kind: 'personal' };
          constituency = 'personal';
          lane = 'private';
        }
      }

      return composeHostIntelligenceAuthority({
        environmentKind,
        principal,
        records: options.records(),
        workspaceId: session.workspaceId,
        allowsWorkspace: options.allowsWorkspace,
        partition,
        constituency,
        lane,
        sessionId: options.sessionId,
        sessionGeneration: options.sessionGeneration,
        trustedAssistant: session.trustedAssistant === true,
        seatBinding,
        share: session.share,
        sessionAudience:
          options.sessionAudience?.(session) === 'shared' || isSharedSessionShare(session.share) ? 'shared' : 'private',
        grants: options.grants?.(session) ?? [],
        permittedDestinations: [],
        derivePermittedDestinations: options.permittedDestinations
          ? (target) => options.permittedDestinations!(session, target)
          : undefined,
      });
    },
  };
}
