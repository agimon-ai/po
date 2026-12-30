import type {
  IntelligenceAudience,
  IntelligenceAuthorityContext,
  IntelligenceInspectionHandle,
  IntelligenceLane,
  ProvenancedIntelligenceItem,
} from '@agimon-ai/po-core/intelligence';

import { IntelligenceAuthorityError } from '../../dataTypes/authorityErrors';
import type {
  IntelligenceAuthorityPolicy,
  IntelligenceAuthorityProjectionInput,
  IntelligenceBarrierBlockedItem,
  IntelligenceBarrierResult,
  IntelligenceCorrelationAuthorityResult,
  IntelligenceForkBlockedEntry,
  IntelligenceForkCheckResult,
  IntelligenceForkContextEntry,
  IntelligenceHostCompositionInput,
  IntelligenceHostPartitionInput,
  IntelligenceHostPrincipalInput,
} from './types';

// FIPS 180-4 SHA-256 initial hash values and round constants.
// Implemented in pure TypeScript so authority fingerprinting is synchronous and 100% edge-portable.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/** Pure synchronous SHA-256 hex digest (UTF-8 input) matching FIPS 180-4 and node:crypto. */
export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, '0')).join('');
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

function freezeAudience(audience: IntelligenceAudience): IntelligenceAudience {
  const copy: {
    scope: IntelligenceAudience['scope'];
    partitionKey?: string;
    workspaceId?: string;
    seatId?: string;
  } = { scope: audience.scope };
  if (audience.partitionKey !== undefined) copy.partitionKey = audience.partitionKey;
  if (audience.workspaceId !== undefined) copy.workspaceId = audience.workspaceId;
  if (audience.seatId !== undefined) copy.seatId = audience.seatId;
  return Object.freeze(copy);
}

/**
 * Canonical JSON payload used for computing `authorityFingerprint`.
 * Host composition (e.g. Node server runtime) must serialize using this exact field order.
 */
export function canonicalAuthorityPayload(context: Omit<IntelligenceAuthorityContext, 'authorityFingerprint'>): string {
  return JSON.stringify([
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
}

/** Computes the canonical SHA-256 fingerprint for an intelligence authority context. */
export function computeAuthorityFingerprint(
  context: Omit<IntelligenceAuthorityContext, 'authorityFingerprint'>,
): string {
  return sha256Hex(canonicalAuthorityPayload(context));
}

function buildPartitionKey(
  partition: IntelligenceHostPartitionInput,
  principal: IntelligenceHostPrincipalInput,
  seatId: string | undefined,
): string {
  const enc = (value: string): string => encodeURIComponent(value);
  switch (partition.kind) {
    case 'personal':
      return `personal:${enc(principal.issuer)}:${enc(principal.subject)}:${enc(partition.localTenancy ?? '')}`;
    case 'personal-in-space': {
      if (
        !isNonEmpty(partition.providerIdentity) ||
        !isNonEmpty(partition.parentSpaceId) ||
        !isNonEmpty(partition.parentIncarnation)
      ) {
        throw new IntelligenceAuthorityError({
          code: 'invalid-partition',
          message:
            'personal-in-space partition requires non-empty providerIdentity, parentSpaceId, and parentIncarnation.',
        });
      }
      return `personal-in-space:${enc(partition.providerIdentity)}:${enc(partition.parentSpaceId)}:${enc(partition.parentIncarnation)}:${enc(principal.issuer)}:${enc(principal.subject)}:${enc(principal.org ?? '')}:${enc(partition.localTenancy ?? '')}`;
    }
    case 'workspace': {
      if (!isNonEmpty(partition.workspaceId)) {
        throw new IntelligenceAuthorityError({
          code: 'invalid-partition',
          message: 'workspace partition requires a non-empty workspaceId.',
        });
      }
      return `workspace:${enc(partition.workspaceId)}:${enc(principal.issuer)}:${enc(principal.subject)}`;
    }
    case 'org-seat': {
      if (!isNonEmpty(seatId)) {
        throw new IntelligenceAuthorityError({
          code: 'invalid-seat-binding',
          message: 'org-seat partition requires a verified seatId.',
        });
      }
      return `org-seat:${enc(seatId)}:${enc(partition.workspaceId ?? '')}:${enc(principal.issuer)}:${enc(principal.subject)}`;
    }
  }
}

function resolveLane(input: IntelligenceHostCompositionInput, seatVerified: boolean): IntelligenceLane {
  if (input.partition.kind === 'personal-in-space') {
    if (input.lane === 'organizational') {
      throw new IntelligenceAuthorityError({
        code: 'lane-audience-mismatch',
        message: 'personal-in-space partitions cannot be placed in the organizational lane.',
      });
    }
    return 'private';
  }
  if (input.constituency === 'personal') {
    if (input.lane === 'organizational') {
      throw new IntelligenceAuthorityError({
        code: 'lane-audience-mismatch',
        message: 'personal constituency cannot be placed in the organizational lane.',
      });
    }
    return 'private';
  }
  if (input.constituency === 'org-seat' || input.partition.kind === 'org-seat') {
    if (!seatVerified) {
      throw new IntelligenceAuthorityError({
        code: 'invalid-seat-binding',
        message: 'org-seat constituency and partition require a verified seat binding.',
      });
    }
    if (input.lane === 'private') {
      throw new IntelligenceAuthorityError({
        code: 'lane-audience-mismatch',
        message: 'org-seat constituency cannot be downgraded to the private lane.',
      });
    }
    return 'organizational';
  }
  // hybrid-personal-supporting-org defaults to private unless explicitly organizational with verified seat binding.
  if (input.lane === 'organizational') {
    if (!seatVerified) {
      throw new IntelligenceAuthorityError({
        code: 'invalid-seat-binding',
        message: 'hybrid-personal-supporting-org in the organizational lane requires a verified seat binding.',
      });
    }
    return 'organizational';
  }
  return 'private';
}

function freezeAuthorityContext(context: IntelligenceAuthorityContext): IntelligenceAuthorityContext {
  const base: {
    principalIssuer: string;
    principalSubject: string;
    identityKind: IntelligenceAuthorityContext['identityKind'];
    constituency: IntelligenceAuthorityContext['constituency'];
    lane: IntelligenceAuthorityContext['lane'];
    partitionKey: string;
    spaceId?: string;
    parentSpaceId?: string;
    workspaceId?: string;
    sessionId: string;
    sessionGeneration: string;
    trustedAssistant: boolean;
    seatId?: string;
    grants: readonly string[];
    permittedDestinations: readonly string[];
    authorityFingerprint: string;
  } = {
    principalIssuer: context.principalIssuer,
    principalSubject: context.principalSubject,
    identityKind: context.identityKind,
    constituency: context.constituency,
    lane: context.lane,
    partitionKey: context.partitionKey,
    sessionId: context.sessionId,
    sessionGeneration: context.sessionGeneration,
    trustedAssistant: context.trustedAssistant,
    grants: normalizeSortedUnique(context.grants),
    permittedDestinations: normalizeSortedUnique(context.permittedDestinations),
    authorityFingerprint: context.authorityFingerprint,
  };
  if (context.spaceId !== undefined) base.spaceId = context.spaceId;
  if (context.parentSpaceId !== undefined) base.parentSpaceId = context.parentSpaceId;
  if (context.workspaceId !== undefined) base.workspaceId = context.workspaceId;
  if (context.seatId !== undefined) base.seatId = context.seatId;
  return Object.freeze(base) as IntelligenceAuthorityContext;
}

/**
 * Constructs an immutable `IntelligenceAuthorityContext` from verified host inputs.
 * Fails closed on missing hosted credentials (never infers local host-owner identity),
 * unadmitted workspaces, unverified seat bindings, or incomplete nested partitions.
 */
export function buildIntelligenceAuthorityContext(
  input: IntelligenceHostCompositionInput,
): IntelligenceAuthorityContext {
  const principal = input.principal;
  if (input.environmentKind === 'hosted') {
    if (
      principal === undefined ||
      principal.identityKind !== 'hosted' ||
      !isNonEmpty(principal.issuer) ||
      !isNonEmpty(principal.subject)
    ) {
      throw new IntelligenceAuthorityError({
        code: 'missing-hosted-credentials',
        message:
          'Hosted intelligence authority requires verified hosted principal credentials; local-owner fallback is forbidden.',
      });
    }
  } else if (principal === undefined || !isNonEmpty(principal.issuer) || !isNonEmpty(principal.subject)) {
    throw new IntelligenceAuthorityError({
      code: 'invalid-authority-context',
      message: 'Intelligence authority requires a verified principal with non-empty issuer and subject.',
    });
  }

  if (!isNonEmpty(input.sessionId) || !isNonEmpty(input.sessionGeneration)) {
    throw new IntelligenceAuthorityError({
      code: 'invalid-authority-context',
      message: 'Intelligence authority requires non-empty sessionId and sessionGeneration.',
    });
  }

  if (input.workspaceAdmission !== undefined) {
    if (!input.workspaceAdmission.admitted || !isNonEmpty(input.workspaceAdmission.workspaceId)) {
      throw new IntelligenceAuthorityError({
        code: 'revoked-authority',
        message: 'Workspace is not admitted for intelligence authority.',
      });
    }
    if (
      input.workspaceAdmission.visibleWorkspaceIds !== undefined &&
      !input.workspaceAdmission.visibleWorkspaceIds.includes(input.workspaceAdmission.workspaceId)
    ) {
      throw new IntelligenceAuthorityError({
        code: 'revoked-authority',
        message: `Workspace '${input.workspaceAdmission.workspaceId}' is not visible under current workspace admission.`,
      });
    }
    if (
      input.partition.workspaceId !== undefined &&
      input.partition.workspaceId !== input.workspaceAdmission.workspaceId
    ) {
      throw new IntelligenceAuthorityError({
        code: 'cross-partition-access',
        message: 'Partition workspaceId does not match admitted workspaceId.',
      });
    }
  } else if (input.partition.kind === 'workspace') {
    throw new IntelligenceAuthorityError({
      code: 'revoked-authority',
      message: 'workspace partition requires verified workspaceAdmission.',
    });
  }

  const seatVerified = input.seatBinding?.verified === true && isNonEmpty(input.seatBinding.seatId);
  if (input.seatBinding !== undefined && !seatVerified) {
    throw new IntelligenceAuthorityError({
      code: 'invalid-seat-binding',
      message: 'Supplied seat binding is not verified or missing seatId.',
    });
  }
  const seatId = seatVerified ? input.seatBinding?.seatId : undefined;
  if (
    seatVerified &&
    input.seatBinding?.workspaceId !== undefined &&
    input.workspaceAdmission !== undefined &&
    input.seatBinding.workspaceId !== input.workspaceAdmission.workspaceId
  ) {
    throw new IntelligenceAuthorityError({
      code: 'invalid-seat-binding',
      message: 'Verified seat binding workspaceId does not match admitted workspaceId.',
    });
  }

  const lane = resolveLane(input, seatVerified);
  const partitionKey = buildPartitionKey(input.partition, principal, seatId);
  const grants = normalizeSortedUnique(input.grants);
  const permittedDestinations = normalizeSortedUnique(input.permittedDestinations);
  const workspaceId = input.partition.workspaceId ?? input.workspaceAdmission?.workspaceId;

  const base: {
    principalIssuer: string;
    principalSubject: string;
    identityKind: IntelligenceAuthorityContext['identityKind'];
    constituency: IntelligenceAuthorityContext['constituency'];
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
    grants: [...grants],
    permittedDestinations: [...permittedDestinations],
  };
  if (isNonEmpty(input.partition.spaceId)) base.spaceId = input.partition.spaceId;
  if (isNonEmpty(input.partition.parentSpaceId)) base.parentSpaceId = input.partition.parentSpaceId;
  if (isNonEmpty(workspaceId)) base.workspaceId = workspaceId;
  if (isNonEmpty(seatId)) base.seatId = seatId;

  const authorityFingerprint = computeAuthorityFingerprint(base);
  return freezeAuthorityContext({ ...base, authorityFingerprint });
}

/** Validates an existing `IntelligenceAuthorityContext` and checks fingerprint integrity. */
export function validateAuthorityContext(input: IntelligenceAuthorityProjectionInput): IntelligenceAuthorityContext {
  const { authority, now } = input;
  if (!isNonEmpty(now)) {
    throw new IntelligenceAuthorityError({
      code: 'invalid-authority-context',
      message: 'Validation timestamp must be non-empty.',
    });
  }
  if (
    !isNonEmpty(authority.principalIssuer) ||
    !isNonEmpty(authority.principalSubject) ||
    !isNonEmpty(authority.partitionKey) ||
    !isNonEmpty(authority.sessionId) ||
    !isNonEmpty(authority.sessionGeneration) ||
    !isNonEmpty(authority.authorityFingerprint)
  ) {
    throw new IntelligenceAuthorityError({
      code: 'invalid-authority-context',
      message: 'Authority context is missing required identity or partition fields.',
    });
  }
  if (authority.constituency === 'org-seat' && !isNonEmpty(authority.seatId)) {
    throw new IntelligenceAuthorityError({
      code: 'invalid-seat-binding',
      message: 'org-seat authority context requires a seatId.',
    });
  }
  if (authority.constituency === 'personal' && authority.lane === 'organizational') {
    throw new IntelligenceAuthorityError({
      code: 'lane-audience-mismatch',
      message: 'personal constituency cannot have an organizational lane.',
    });
  }
  const { authorityFingerprint, ...unsigned } = authority;
  const expected = computeAuthorityFingerprint(unsigned);
  if (expected !== authorityFingerprint) {
    throw new IntelligenceAuthorityError({
      code: 'invalid-authority-context',
      message: 'Authority context fingerprint verification failed.',
    });
  }
  return freezeAuthorityContext(authority);
}

/**
 * Pure destination intersection helper.
 * Returns destinations present in every supplied set, preserving deterministic sorted order.
 */
export function intersectPermittedDestinations(destinationSets: readonly (readonly string[])[]): readonly string[] {
  if (destinationSets.length === 0) return Object.freeze([]);
  let shared = new Set(destinationSets[0]);
  for (let i = 1; i < destinationSets.length; i++) {
    const next = new Set(destinationSets[i]);
    shared = new Set([...shared].filter((value) => next.has(value)));
    if (shared.size === 0) return Object.freeze([]);
  }
  return Object.freeze([...shared].sort((a, b) => a.localeCompare(b)));
}

/** Checks whether two authority contexts share the same partition, fingerprint, and session generation. */
export function sameAuthorityPartition(a: IntelligenceAuthorityContext, b: IntelligenceAuthorityContext): boolean {
  return (
    a.partitionKey === b.partitionKey &&
    a.authorityFingerprint === b.authorityFingerprint &&
    a.sessionGeneration === b.sessionGeneration
  );
}

/**
 * Returns true when a destination may expose data beyond a single person's private partition.
 * Unknown destination prefixes fail closed and are treated as organizational.
 */
export function isOrganizationalDestination(destination: string): boolean {
  if (destination.startsWith('private:') || destination.startsWith('personal:')) {
    return false;
  }
  return true;
}

/** Checks whether an item with `audience` is allowed to flow to `destination` under `authority`. */
export function isDestinationAllowedForAudience(
  audience: IntelligenceAudience,
  destination: string,
  authority: IntelligenceAuthorityContext,
): boolean {
  if (!isNonEmpty(destination)) return false;
  if (!authority.permittedDestinations.includes(destination)) return false;

  const targetIsOrg = isOrganizationalDestination(destination);
  if (audience.scope === 'personal' || audience.scope === 'personal-in-space') {
    if (targetIsOrg) return false;
    if (audience.partitionKey !== undefined && audience.partitionKey !== authority.partitionKey) {
      return false;
    }
    if (destination.startsWith('private:')) {
      return destination === `private:${authority.partitionKey}`;
    }
    if (destination.startsWith('personal:')) {
      const targetPartition = audience.partitionKey ?? authority.partitionKey;
      return destination === `personal:${targetPartition}`;
    }
    return false;
  }

  if (audience.scope === 'workspace') {
    if (audience.workspaceId !== undefined && audience.workspaceId !== authority.workspaceId) {
      return false;
    }
    if (destination.startsWith('workspace:')) {
      return audience.workspaceId === undefined || destination === `workspace:${audience.workspaceId}`;
    }
    return true;
  }

  if (audience.scope === 'org-seat') {
    if (audience.seatId !== undefined && audience.seatId !== authority.seatId) {
      return false;
    }
    if (destination.startsWith('seat:')) {
      return audience.seatId === undefined || destination === `seat:${audience.seatId}`;
    }
    return true;
  }

  return false;
}

const AUDIENCE_RANK: Readonly<Record<IntelligenceAudience['scope'], number>> = {
  'org-seat': 0,
  workspace: 1,
  personal: 2,
  'personal-in-space': 3,
};

/**
 * Computes the most restrictive common audience across a set of audiences.
 * Returns `undefined` when scopes belong to incompatible partitions, workspaces, or seats.
 */
export function mostRestrictiveAudience(audiences: readonly IntelligenceAudience[]): IntelligenceAudience | undefined {
  if (audiences.length === 0) return undefined;

  let winningScope: IntelligenceAudience['scope'] = audiences[0].scope;
  let partitionKey: string | undefined;
  let workspaceId: string | undefined;
  let seatId: string | undefined;

  for (const audience of audiences) {
    if (AUDIENCE_RANK[audience.scope] > AUDIENCE_RANK[winningScope]) {
      winningScope = audience.scope;
    }
    if (audience.partitionKey !== undefined) {
      if (partitionKey !== undefined && partitionKey !== audience.partitionKey) return undefined;
      partitionKey = audience.partitionKey;
    }
    if (audience.workspaceId !== undefined) {
      if (workspaceId !== undefined && workspaceId !== audience.workspaceId) return undefined;
      workspaceId = audience.workspaceId;
    }
    if (audience.seatId !== undefined) {
      if (seatId !== undefined && seatId !== audience.seatId) return undefined;
      seatId = audience.seatId;
    }
  }

  if (winningScope === 'personal-in-space' || winningScope === 'personal') {
    return freezeAudience({
      scope: winningScope,
      ...(partitionKey !== undefined ? { partitionKey } : {}),
    });
  }
  if (winningScope === 'workspace') {
    return freezeAudience({
      scope: 'workspace',
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      ...(seatId !== undefined ? { seatId } : {}),
    });
  }
  return freezeAudience({
    scope: 'org-seat',
    ...(seatId !== undefined ? { seatId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
  });
}

/**
 * Enforces that a contributor-requested audience may only narrow, never widen,
 * the active authority context. Returns `undefined` when widening is attempted.
 */
export function restrictAudience(
  authority: IntelligenceAuthorityContext,
  requested: IntelligenceAudience,
): IntelligenceAudience | undefined {
  if (authority.lane === 'private') {
    if (requested.scope === 'workspace' || requested.scope === 'org-seat') return undefined;
    if (requested.partitionKey !== undefined && requested.partitionKey !== authority.partitionKey) return undefined;
    return freezeAudience({
      scope: requested.scope,
      partitionKey: requested.partitionKey ?? authority.partitionKey,
    });
  }
  if (requested.workspaceId !== undefined && requested.workspaceId !== authority.workspaceId) return undefined;
  if (requested.seatId !== undefined && requested.seatId !== authority.seatId) return undefined;
  if (requested.partitionKey !== undefined && requested.partitionKey !== authority.partitionKey) return undefined;
  return freezeAudience(requested);
}

/**
 * Propagates the most restrictive audience and destination intersection across correlated items.
 * Returns `undefined` when audiences are incompatible or the destination intersection is empty
 * so the caller discards the derived opportunity.
 */
export function deriveCorrelatedAuthority(
  items: readonly ProvenancedIntelligenceItem[],
): IntelligenceCorrelationAuthorityResult | undefined {
  if (items.length === 0) return undefined;
  const audience = mostRestrictiveAudience(items.map((entry) => entry.audience));
  if (audience === undefined) return undefined;

  const destinationSets = items.map((entry) => entry.provenance.permittedDestinations);
  const permittedDestinations = intersectPermittedDestinations(destinationSets).filter((destination) => {
    if (audience.scope === 'personal' || audience.scope === 'personal-in-space') {
      return !isOrganizationalDestination(destination);
    }
    return true;
  });
  if (permittedDestinations.length === 0) return undefined;

  return Object.freeze({
    audience,
    permittedDestinations: Object.freeze(permittedDestinations),
  });
}

/**
 * Checks inherited fork context (parent transcript, setups, memory, inspection results)
 * against the destination audience before allowing an organizational coordination recommendation.
 */
export function checkForkContextForDestination(
  entries: readonly IntelligenceForkContextEntry[],
  destination: string,
  authority: IntelligenceAuthorityContext,
): IntelligenceForkCheckResult {
  const targetIsOrg = isOrganizationalDestination(destination) || authority.lane === 'organizational';
  const blocked: IntelligenceForkBlockedEntry[] = [];

  for (const entry of entries) {
    if (targetIsOrg) {
      if (
        entry.lane === 'private' ||
        entry.audience.scope === 'personal' ||
        entry.audience.scope === 'personal-in-space'
      ) {
        blocked.push(Object.freeze({ id: entry.id, source: entry.source, reason: 'fork-context-blocked' }));
        continue;
      }
      if (entry.partitionKey !== undefined && entry.partitionKey !== authority.partitionKey) {
        blocked.push(Object.freeze({ id: entry.id, source: entry.source, reason: 'cross-partition-access' }));
        continue;
      }
      if (entry.permittedDestinations === undefined || !entry.permittedDestinations.includes(destination)) {
        blocked.push(Object.freeze({ id: entry.id, source: entry.source, reason: 'destination-denied' }));
      }
    } else if (entry.partitionKey !== undefined && entry.partitionKey !== authority.partitionKey) {
      blocked.push(Object.freeze({ id: entry.id, source: entry.source, reason: 'cross-partition-access' }));
    }
  }

  return Object.freeze({
    allowed: blocked.length === 0,
    blockedEntries: Object.freeze(blocked),
  });
}

/**
 * Verifies that a lazy inspection handle belongs to the current authority partition,
 * matches its fingerprint, and has not expired.
 */
export function assertInspectionHandleAuthority(
  handle: IntelligenceInspectionHandle,
  authority: IntelligenceAuthorityContext,
  now: string,
): void {
  if (
    handle.partitionKey !== authority.partitionKey ||
    handle.authorityFingerprint !== authority.authorityFingerprint
  ) {
    throw new IntelligenceAuthorityError({
      code: 'cross-partition-access',
      message: `Inspection handle '${handle.handleId}' does not match the active authority partition or fingerprint.`,
    });
  }
  if (handle.expiresAt <= now) {
    throw new IntelligenceAuthorityError({
      code: 'expired-item',
      message: `Inspection handle '${handle.handleId}' has expired.`,
    });
  }
}

/**
 * Pre-inference barrier that strips any item failing provenance, expiry, audience,
 * destination, or partition checks before content can enter evaluator inference.
 */
export function evaluatePreInferenceBarrier(
  items: readonly ProvenancedIntelligenceItem[],
  authority: IntelligenceAuthorityContext,
  destination: string,
  now: string,
  forkContext: readonly IntelligenceForkContextEntry[] = [],
): IntelligenceBarrierResult {
  const allowedItems: ProvenancedIntelligenceItem[] = [];
  const blockedItems: IntelligenceBarrierBlockedItem[] = [];

  for (const entry of items) {
    const { provenance } = entry;
    if (
      provenance.sessionGeneration !== authority.sessionGeneration ||
      provenance.authorityFingerprint !== authority.authorityFingerprint ||
      provenance.partitionKey !== authority.partitionKey
    ) {
      blockedItems.push(
        Object.freeze({ id: entry.id, contributorId: provenance.contributorId, reason: 'cross-partition-access' }),
      );
      continue;
    }
    if (provenance.validUntil <= now || entry.expiresAt <= now) {
      blockedItems.push(
        Object.freeze({ id: entry.id, contributorId: provenance.contributorId, reason: 'expired-item' }),
      );
      continue;
    }
    if (!provenance.permittedDestinations.includes(destination)) {
      blockedItems.push(
        Object.freeze({ id: entry.id, contributorId: provenance.contributorId, reason: 'destination-denied' }),
      );
      continue;
    }
    const narrowed = restrictAudience(authority, entry.audience);
    if (narrowed === undefined || !isDestinationAllowedForAudience(narrowed, destination, authority)) {
      blockedItems.push(
        Object.freeze({ id: entry.id, contributorId: provenance.contributorId, reason: 'lane-audience-mismatch' }),
      );
      continue;
    }
    allowedItems.push(entry);
  }

  const forkCheck = checkForkContextForDestination(forkContext, destination, authority);
  return Object.freeze({
    allowedItems: Object.freeze(allowedItems),
    blockedItems: Object.freeze(blockedItems),
    forkCheck,
  });
}

/** Creates the Phase 1B authority policy implementation. */
export function createAuthorityPolicy(): IntelligenceAuthorityPolicy {
  return Object.freeze({
    validateContext: validateAuthorityContext,
    intersectDestinations: intersectPermittedDestinations,
  });
}
