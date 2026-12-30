import {
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceAuthorityContext,
  type IntelligenceInspectionHandle,
  type IntelligenceOpportunity,
  type IntelligenceSignal,
  type ProvenancedIntelligenceItem,
  type SteeringPacket,
} from '@agimon-ai/po-core/intelligence';
import { describe, expect, it, vi } from 'vitest';

import {
  createIntelligenceRevalidator,
  type EvidenceLiveRevisionCheckInput,
  type EvidenceLiveRevisionCheckResult,
} from '../../../src/services/revalidation';

const NOW = '2026-12-21T00:01:00.000Z';
const COLLECTED = '2026-12-21T00:00:00.000Z';
const VALID_UNTIL = '2026-12-21T00:05:00.000Z';

function makeAuthority(overrides: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext {
  return {
    principalIssuer: 'issuer',
    principalSubject: 'user-1',
    identityKind: 'local-owner',
    constituency: 'personal',
    lane: 'private',
    partitionKey: 'p-1',
    sessionId: 's-1',
    sessionGeneration: 'gen-1',
    trustedAssistant: true,
    grants: ['read:tasks'],
    permittedDestinations: ['personal:session'],
    authorityFingerprint: 'fp-1',
    ...overrides,
  };
}

function makeProvenance(
  contributorId: string,
  overrides: Partial<ProvenancedIntelligenceItem['provenance']> = {},
): ProvenancedIntelligenceItem['provenance'] {
  return {
    contributorId,
    registrationGeneration: 'reg-1',
    sessionGeneration: 'gen-1',
    authorityFingerprint: 'fp-1',
    partitionKey: 'p-1',
    permittedDestinations: ['personal:session'],
    collectedAt: COLLECTED,
    validUntil: VALID_UNTIL,
    ...overrides,
  };
}

function makeSignal(
  id: string,
  contributorId = 'tasks',
  overrides: Partial<ProvenancedIntelligenceItem<IntelligenceSignal>> = {},
): ProvenancedIntelligenceItem<IntelligenceSignal> {
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'signal',
    id,
    revision: 'rev-1',
    observedAt: COLLECTED,
    expiresAt: VALID_UNTIL,
    audience: { scope: 'personal' },
    references: [
      {
        namespace: 'tasks',
        resourceType: 'task',
        resourceId: `task-${id}`,
        revision: 'doc-1',
      },
    ],
    signalType: 'state',
    state: 'open',
    summary: `Signal ${id}`,
    provenance: makeProvenance(contributorId),
    ...overrides,
  };
}

function makeOpportunity(
  id: string,
  contributorId = 'tasks',
  overrides: Partial<ProvenancedIntelligenceItem<IntelligenceOpportunity>> = {},
): ProvenancedIntelligenceItem<IntelligenceOpportunity> {
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'opportunity',
    id,
    revision: 'opp-rev-1',
    observedAt: COLLECTED,
    expiresAt: VALID_UNTIL,
    audience: { scope: 'personal' },
    references: [],
    intent: 'prepare',
    summary: `Prepare ${id}`,
    evidenceRefs: [],
    expectedBenefit: 'Saves time',
    provenance: makeProvenance(contributorId),
    ...overrides,
  };
}

function makeInspection(
  handleId: string,
  contributorId = 'tasks',
  overrides: Partial<IntelligenceInspectionHandle> = {},
): IntelligenceInspectionHandle {
  return {
    handleId,
    contributorId,
    namespace: 'tasks',
    operation: 'read',
    authorityFingerprint: 'fp-1',
    partitionKey: 'p-1',
    expiresAt: VALID_UNTIL,
    limits: {
      maxCalls: 4,
      maxBytes: 4096,
      timeoutMs: 200,
    },
    ...overrides,
  };
}

function makePacket(overrides: Partial<SteeringPacket> = {}): SteeringPacket {
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    packetId: 'pkt-1',
    sessionGeneration: 'gen-1',
    authorityFingerprint: 'fp-1',
    partitionKey: 'p-1',
    lane: 'private',
    state: 'actionable',
    collectedAt: COLLECTED,
    validUntil: VALID_UNTIL,
    directions: [],
    signals: [makeSignal('sig-1')],
    guidance: [],
    opportunities: [makeOpportunity('opp-1')],
    suppressions: [],
    inspections: [makeInspection('insp-1')],
    degradedContributors: [],
    ...overrides,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createIntelligenceRevalidator', () => {
  it('validates bound item refs, reference revision vectors, and inspection handles', async () => {
    const authority = makeAuthority();
    const packet = makePacket();
    const checkLiveRevision = vi.fn(
      async ({ entry }: EvidenceLiveRevisionCheckInput): Promise<EvidenceLiveRevisionCheckResult> => {
        if (entry.entryKind === 'item') {
          return {
            status: 'current',
            revision: entry.revision,
            referenceRevisions: entry.references.map((ref) => ({
              namespace: ref.namespace,
              resourceType: ref.resourceType,
              resourceId: ref.resourceId,
              revision: ref.revision,
              ...(ref.windowId !== undefined ? { windowId: ref.windowId } : {}),
            })),
          };
        }
        return { status: 'current' };
      },
    );

    const revalidator = createIntelligenceRevalidator({
      packet,
      authority,
      checkLiveRevision,
      now: () => NOW,
    });

    const result = await revalidator.revalidate(['sig-1', 'opp-1', 'insp-1', 'sig-1'], authority);

    expect(result).toEqual({
      valid: true,
      validRefs: ['sig-1', 'opp-1', 'insp-1'],
      invalidRefs: [],
      checkedAt: NOW,
    });
    expect(checkLiveRevision).toHaveBeenCalledTimes(3);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.validRefs)).toBe(true);
    expect(Object.isFrozen(result.invalidRefs)).toBe(true);
  });

  it('snapshots packet and authority immutably against external mutation', async () => {
    const authority = makeAuthority();
    const signal = makeSignal('sig-1');
    const packet = makePacket({ signals: [signal] });
    const revalidator = createIntelligenceRevalidator({
      packet,
      authority,
      checkLiveRevision: async ({ entry }) =>
        entry.entryKind === 'item' ? { status: 'current', revision: entry.revision } : { status: 'current' },
      now: () => NOW,
    });

    // Mutate caller-owned objects after binding.
    (packet as { validUntil: string }).validUntil = '2020-01-01T00:00:00.000Z';
    (packet as { sessionGeneration: string }).sessionGeneration = 'gen-tampered';
    (signal as { revision: string }).revision = 'rev-tampered';
    (signal.references[0] as { revision: string }).revision = 'doc-tampered';
    (authority as { authorityFingerprint: string }).authorityFingerprint = 'fp-tampered';

    const result = await revalidator.revalidate(['sig-1'], makeAuthority());
    expect(result.valid).toBe(true);
    expect(result.validRefs).toEqual(['sig-1']);
  });

  it('rejects unknown, empty, and ambiguous references', async () => {
    const authority = makeAuthority();
    const packet = makePacket({
      signals: [makeSignal('dup-sig'), makeSignal('dup-sig', 'other'), makeSignal('cross-id')],
      opportunities: [makeOpportunity('cross-id')],
      inspections: [makeInspection('dup-insp'), makeInspection('dup-insp'), makeInspection('sig-1')],
    });
    // Also add sig-1 to signals to verify item vs inspection collision.
    (packet.signals as ProvenancedIntelligenceItem<IntelligenceSignal>[]).push(makeSignal('sig-1'));

    const checkLiveRevision = vi.fn(async () => ({ status: 'current' as const }));
    const revalidator = createIntelligenceRevalidator({
      packet,
      authority,
      checkLiveRevision,
      now: () => NOW,
    });

    const result = await revalidator.revalidate(
      ['unknown', '   ', 'dup-sig', 'cross-id', 'dup-insp', 'sig-1'],
      authority,
    );

    expect(result.valid).toBe(false);
    expect(result.validRefs).toEqual([]);
    expect(result.invalidRefs).toEqual([
      { ref: 'unknown', reason: 'missing', detail: 'missing' },
      { ref: '   ', reason: 'missing', detail: 'missing' },
      { ref: 'dup-sig', reason: 'missing', detail: 'ambiguous' },
      { ref: 'cross-id', reason: 'missing', detail: 'ambiguous' },
      { ref: 'dup-insp', reason: 'missing', detail: 'ambiguous' },
      { ref: 'sig-1', reason: 'missing', detail: 'ambiguous' },
    ]);
    expect(checkLiveRevision).not.toHaveBeenCalled();
  });

  it('rejects stale item revision, missing revision, and mismatched reference vector', async () => {
    const authority = makeAuthority();
    const packet = makePacket({
      signals: [
        makeSignal('s-stale'),
        makeSignal('s-missing-rev'),
        makeSignal('s-ref-stale'),
        makeSignal('s-ref-miss'),
      ],
    });

    const revalidator = createIntelligenceRevalidator({
      packet,
      authority,
      checkLiveRevision: async ({ ref, entry }) => {
        if (ref === 's-stale') return { status: 'current', revision: 'rev-2' };
        if (ref === 's-missing-rev') return { status: 'current' };
        if (ref === 's-ref-stale' && entry.entryKind === 'item') {
          return {
            status: 'current',
            revision: entry.revision,
            referenceRevisions: entry.references.map((r) => ({ ...r, revision: 'doc-2' })),
          };
        }
        return {
          status: 'current',
          revision: entry.entryKind === 'item' ? entry.revision : undefined,
          referenceRevisions: [],
        };
      },
      now: () => NOW,
    });

    const result = await revalidator.revalidate(['s-stale', 's-missing-rev', 's-ref-stale', 's-ref-miss'], authority);
    expect(result.valid).toBe(false);
    expect(result.invalidRefs).toEqual([
      { ref: 's-stale', reason: 'stale', detail: 'stale' },
      { ref: 's-missing-rev', reason: 'stale', detail: 'stale' },
      { ref: 's-ref-stale', reason: 'stale', detail: 'stale' },
      { ref: 's-ref-miss', reason: 'missing', detail: 'missing' },
    ]);
  });

  it('fails closed when live revision check throws, returns malformed data, or reports failure status', async () => {
    const authority = makeAuthority();
    const packet = makePacket({
      signals: [makeSignal('s-throw'), makeSignal('s-malformed'), makeSignal('s-revoked'), makeSignal('s-ambig')],
    });

    const revalidator = createIntelligenceRevalidator({
      packet,
      authority,
      checkLiveRevision: async ({ ref }) => {
        if (ref === 's-throw') throw new Error('boom');
        if (ref === 's-malformed') return undefined as unknown as EvidenceLiveRevisionCheckResult;
        if (ref === 's-revoked') return { status: 'revoked' };
        return { status: 'ambiguous' };
      },
      now: () => NOW,
    });

    const result = await revalidator.revalidate(['s-throw', 's-malformed', 's-revoked', 's-ambig'], authority);
    expect(result.valid).toBe(false);
    expect(result.invalidRefs).toEqual([
      { ref: 's-throw', reason: 'revoked', detail: 'check-error' },
      { ref: 's-malformed', reason: 'revoked', detail: 'check-error' },
      { ref: 's-revoked', reason: 'revoked', detail: 'revoked' },
      { ref: 's-ambig', reason: 'missing', detail: 'ambiguous' },
    ]);
  });

  it('rejects authority mismatch, replaced generation, disposal, and revocation before await', async () => {
    const authority = makeAuthority();
    const packet = makePacket();
    const checkLiveRevision = vi.fn(async () => ({ status: 'current' as const, revision: 'rev-1' }));

    const revalidator = createIntelligenceRevalidator({
      packet,
      authority,
      checkLiveRevision,
      now: () => NOW,
    });

    const wrongFp = await revalidator.revalidate(['sig-1'], makeAuthority({ authorityFingerprint: 'fp-2' }));
    expect(wrongFp.invalidRefs).toEqual([{ ref: 'sig-1', reason: 'authority-changed', detail: 'authority-changed' }]);

    const wrongGen = await revalidator.revalidate(['sig-1'], makeAuthority({ sessionGeneration: 'gen-2' }));
    expect(wrongGen.invalidRefs).toEqual([{ ref: 'sig-1', reason: 'stale', detail: 'generation-replaced' }]);

    revalidator.dispose();
    expect(revalidator.disposed).toBe(true);
    const disposed = await revalidator.revalidate(['sig-1'], authority);
    expect(disposed.invalidRefs).toEqual([{ ref: 'sig-1', reason: 'revoked', detail: 'disposed' }]);
    expect(checkLiveRevision).not.toHaveBeenCalled();

    const emptyDisposed = await revalidator.revalidate([], authority);
    expect(emptyDisposed.valid).toBe(false);
  });

  it('rejects packet header authority/generation mismatch and expired timestamps', async () => {
    const authority = makeAuthority();
    const mismatchedPacket = makePacket({ authorityFingerprint: 'fp-other' });
    const revalMismatch = createIntelligenceRevalidator({
      packet: mismatchedPacket,
      authority,
      checkLiveRevision: async () => ({ status: 'current', revision: 'rev-1' }),
      now: () => NOW,
    });
    expect((await revalMismatch.revalidate(['sig-1'], authority)).invalidRefs).toEqual([
      { ref: 'sig-1', reason: 'authority-changed', detail: 'authority-changed' },
    ]);

    const expiredPacket = makePacket({ validUntil: '2026-12-21T00:00:30.000Z' });
    const revalExpired = createIntelligenceRevalidator({
      packet: expiredPacket,
      authority,
      checkLiveRevision: async () => ({ status: 'current', revision: 'rev-1' }),
      now: () => NOW,
    });
    expect((await revalExpired.revalidate(['sig-1'], authority)).invalidRefs).toEqual([
      { ref: 'sig-1', reason: 'expired', detail: 'expired' },
    ]);

    const badTsPacket = makePacket({ validUntil: 'not-a-timestamp' });
    const revalBadTs = createIntelligenceRevalidator({
      packet: badTsPacket,
      authority,
      checkLiveRevision: async () => ({ status: 'current', revision: 'rev-1' }),
      now: () => NOW,
    });
    expect((await revalBadTs.revalidate(['sig-1'], authority)).invalidRefs).toEqual([
      { ref: 'sig-1', reason: 'expired', detail: 'expired' },
    ]);
  });

  it('rejects revocation, disposal, generation replacement, inactive contributor, and expiry across await', async () => {
    const authority = makeAuthority();
    const packet = makePacket();

    // 1. Revoked authority across await
    {
      const deferred = createDeferred<EvidenceLiveRevisionCheckResult>();
      let liveAuth: IntelligenceAuthorityContext | undefined = authority;
      const revalidator = createIntelligenceRevalidator({
        packet,
        authority,
        checkLiveRevision: () => deferred.promise,
        getCurrentAuthority: () => liveAuth,
        now: () => NOW,
      });

      const pending = revalidator.revalidate(['sig-1'], authority);
      liveAuth = undefined;
      deferred.resolve({ status: 'current', revision: 'rev-1' });
      const result = await pending;
      expect(result.valid).toBe(false);
      expect(result.invalidRefs).toEqual([{ ref: 'sig-1', reason: 'revoked', detail: 'revoked' }]);
    }

    // 2. Replaced session generation across await
    {
      const deferred = createDeferred<EvidenceLiveRevisionCheckResult>();
      let liveGen = 'gen-1';
      const revalidator = createIntelligenceRevalidator({
        packet,
        authority,
        checkLiveRevision: () => deferred.promise,
        getCurrentSessionGeneration: () => liveGen,
        now: () => NOW,
      });

      const pending = revalidator.revalidate(['sig-1'], authority);
      liveGen = 'gen-2';
      deferred.resolve({ status: 'current', revision: 'rev-1' });
      const result = await pending;
      expect(result.valid).toBe(false);
      expect(result.invalidRefs).toEqual([{ ref: 'sig-1', reason: 'stale', detail: 'generation-replaced' }]);
    }

    // 3. Disposes across await
    {
      const deferred = createDeferred<EvidenceLiveRevisionCheckResult>();
      const revalidator = createIntelligenceRevalidator({
        packet,
        authority,
        checkLiveRevision: () => deferred.promise,
        now: () => NOW,
      });

      const pending = revalidator.revalidate(['sig-1'], authority);
      revalidator.dispose();
      deferred.resolve({ status: 'current', revision: 'rev-1' });
      const result = await pending;
      expect(result.valid).toBe(false);
      expect(result.invalidRefs).toEqual([{ ref: 'sig-1', reason: 'revoked', detail: 'disposed' }]);
    }

    // 4. Contributor registration disposed/replaced across await
    {
      const deferred = createDeferred<EvidenceLiveRevisionCheckResult>();
      let active = true;
      const revalidator = createIntelligenceRevalidator({
        packet,
        authority,
        checkLiveRevision: () => deferred.promise,
        isContributorActive: (id, regGen) => active && id === 'tasks' && regGen === 'reg-1',
        now: () => NOW,
      });

      const pending = revalidator.revalidate(['sig-1'], authority);
      active = false;
      deferred.resolve({ status: 'current', revision: 'rev-1' });
      const result = await pending;
      expect(result.valid).toBe(false);
      expect(result.invalidRefs).toEqual([{ ref: 'sig-1', reason: 'revoked', detail: 'contributor-inactive' }]);
    }

    // 5. Expires across await
    {
      const deferred = createDeferred<EvidenceLiveRevisionCheckResult>();
      let currentMs = Date.parse(NOW);
      const revalidator = createIntelligenceRevalidator({
        packet,
        authority,
        checkLiveRevision: () => deferred.promise,
        now: () => currentMs,
      });

      const pending = revalidator.revalidate(['sig-1'], authority);
      currentMs = Date.parse(VALID_UNTIL);
      deferred.resolve({ status: 'current', revision: 'rev-1' });
      const result = await pending;
      expect(result.valid).toBe(false);
      expect(result.invalidRefs).toEqual([{ ref: 'sig-1', reason: 'expired', detail: 'expired' }]);
    }
  });

  it('rejects when AbortSignal aborts before or during await', async () => {
    const authority = makeAuthority();
    const packet = makePacket();
    const preAborted = new AbortController();
    preAborted.abort();

    const revalidator = createIntelligenceRevalidator({
      packet,
      authority,
      checkLiveRevision: () => new Promise<EvidenceLiveRevisionCheckResult>(() => {}),
      now: () => NOW,
    });

    const preResult = await revalidator.revalidate(['sig-1'], authority, preAborted.signal);
    expect(preResult.valid).toBe(false);
    expect(preResult.invalidRefs).toEqual([{ ref: 'sig-1', reason: 'revoked', detail: 'aborted' }]);

    const controller = new AbortController();
    const pending = revalidator.revalidate(['sig-1'], authority, controller.signal);
    controller.abort();
    const midResult = await pending;
    expect(midResult.valid).toBe(false);
    expect(midResult.invalidRefs).toEqual([{ ref: 'sig-1', reason: 'revoked', detail: 'aborted' }]);
  });

  it('returns valid: true for empty refs when host state is healthy', async () => {
    const authority = makeAuthority();
    const packet = makePacket();
    const revalidator = createIntelligenceRevalidator({
      packet,
      authority,
      checkLiveRevision: async () => ({ status: 'current', revision: 'rev-1' }),
      now: () => NOW,
    });

    const result = await revalidator.revalidate([], authority);
    expect(result).toEqual({
      valid: true,
      validRefs: [],
      invalidRefs: [],
      checkedAt: NOW,
    });
  });
});
