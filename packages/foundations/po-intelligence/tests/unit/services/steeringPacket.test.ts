import {
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceAuthorityContext,
  type IntelligenceDirection,
  type IntelligenceGuidance,
  type IntelligenceInspectionHandle,
  type IntelligenceOpportunity,
  type IntelligenceSignal,
  type IntelligenceSuppression,
  type ProvenancedIntelligenceItem,
} from '@agimon-ai/po-core/intelligence';
import { describe, expect, it } from 'vitest';

import { canonicalReferenceKey } from '../../../src/services/correlation';
import { rankOpportunities } from '../../../src/services/ranking';
import {
  assembleSteeringPacket,
  createSteeringPacketAssembler,
  DEFAULT_STEERING_PACKET_BUDGET,
  estimateSteeringPacketTokens,
  measureSteeringPacket,
} from '../../../src/services/steeringPacket';
import { canonicalSuppressionRefKey } from '../../../src/services/suppression';

const NOW = '2026-12-21T01:00:00.000Z';
const OBSERVED = '2026-12-21T00:30:00.000Z';
const EXPIRES = '2026-12-21T03:00:00.000Z';

function makeAuthority(overrides: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext {
  return {
    principalIssuer: 'local',
    principalSubject: 'owner',
    identityKind: 'local-owner',
    constituency: 'personal',
    lane: 'private',
    partitionKey: 'part-1',
    sessionId: 'sess-1',
    sessionGeneration: 'sess-gen-1',
    trustedAssistant: false,
    grants: ['intelligence:read'],
    permittedDestinations: ['private:part-1'],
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
    sessionGeneration: 'sess-gen-1',
    authorityFingerprint: 'fp-1',
    partitionKey: 'part-1',
    permittedDestinations: ['private:part-1'],
    collectedAt: NOW,
    validUntil: EXPIRES,
    ...overrides,
  };
}

function makeDirection(
  id: string,
  contributorId: string,
  overrides: Partial<IntelligenceDirection> & { provenance?: Partial<ProvenancedIntelligenceItem['provenance']> } = {},
): ProvenancedIntelligenceItem<IntelligenceDirection> {
  const { provenance, ...rest } = overrides;
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'direction',
    id,
    revision: rest.revision ?? 'r1',
    observedAt: rest.observedAt ?? OBSERVED,
    expiresAt: rest.expiresAt ?? EXPIRES,
    audience: rest.audience ?? { scope: 'personal', partitionKey: 'part-1' },
    references: rest.references ?? [
      { namespace: contributorId, resourceType: 'objective', resourceId: id, revision: rest.revision ?? 'r1' },
    ],
    constituency: rest.constituency ?? 'personal',
    objectiveRef: rest.objectiveRef ?? {
      namespace: contributorId,
      resourceType: 'objective',
      resourceId: id,
      revision: rest.revision ?? 'r1',
    },
    desiredOutcome: rest.desiredOutcome ?? `outcome-${id}`,
    priority: rest.priority ?? 'normal',
    provenance: makeProvenance(contributorId, provenance),
  };
}

function makeSignal(
  id: string,
  contributorId: string,
  overrides: Partial<IntelligenceSignal> & { provenance?: Partial<ProvenancedIntelligenceItem['provenance']> } = {},
): ProvenancedIntelligenceItem<IntelligenceSignal> {
  const { provenance, ...rest } = overrides;
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'signal',
    id,
    revision: rest.revision ?? 'r1',
    observedAt: rest.observedAt ?? OBSERVED,
    expiresAt: rest.expiresAt ?? EXPIRES,
    audience: rest.audience ?? { scope: 'personal', partitionKey: 'part-1' },
    references: rest.references ?? [
      { namespace: contributorId, resourceType: 'signal', resourceId: id, revision: rest.revision ?? 'r1' },
    ],
    signalType: rest.signalType ?? 'status',
    state: rest.state ?? 'active',
    summary: rest.summary ?? `signal-${id}`,
    provenance: makeProvenance(contributorId, provenance),
  };
}

function makeGuidance(
  id: string,
  contributorId: string,
  overrides: Partial<IntelligenceGuidance> & { provenance?: Partial<ProvenancedIntelligenceItem['provenance']> } = {},
): ProvenancedIntelligenceItem<IntelligenceGuidance> {
  const { provenance, ...rest } = overrides;
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'guidance',
    id,
    revision: rest.revision ?? 'r1',
    observedAt: rest.observedAt ?? OBSERVED,
    expiresAt: rest.expiresAt ?? EXPIRES,
    audience: rest.audience ?? { scope: 'personal', partitionKey: 'part-1' },
    references: rest.references ?? [
      { namespace: contributorId, resourceType: 'guide', resourceId: id, revision: rest.revision ?? 'r1' },
    ],
    appliesTo: rest.appliesTo ?? [],
    guidanceType: rest.guidanceType ?? 'hint',
    text: rest.text ?? `guidance-${id}`,
    provenance: makeProvenance(contributorId, provenance),
  };
}

function makeOpportunity(
  id: string,
  contributorId: string,
  overrides: Partial<IntelligenceOpportunity> & {
    provenance?: Partial<ProvenancedIntelligenceItem['provenance']>;
  } = {},
): ProvenancedIntelligenceItem<IntelligenceOpportunity> {
  const { provenance, ...rest } = overrides;
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'opportunity',
    id,
    revision: rest.revision ?? 'r1',
    observedAt: rest.observedAt ?? OBSERVED,
    expiresAt: rest.expiresAt ?? EXPIRES,
    audience: rest.audience ?? { scope: 'personal', partitionKey: 'part-1' },
    references: rest.references ?? [
      { namespace: contributorId, resourceType: 'task', resourceId: id, revision: rest.revision ?? 'r1' },
    ],
    intent: rest.intent ?? 'act',
    summary: rest.summary ?? `opp-${id}`,
    evidenceRefs: rest.evidenceRefs ?? [],
    expectedBenefit: rest.expectedBenefit ?? 'reduce risk',
    ...(rest.deadline !== undefined ? { deadline: rest.deadline } : {}),
    ...(rest.costHint !== undefined ? { costHint: rest.costHint } : {}),
    provenance: makeProvenance(contributorId, provenance),
  };
}

function makeSuppression(
  id: string,
  contributorId: string,
  targetRefs: IntelligenceSuppression['targetRefs'],
  overrides: Partial<IntelligenceSuppression> & {
    provenance?: Partial<ProvenancedIntelligenceItem['provenance']>;
  } = {},
): ProvenancedIntelligenceItem<IntelligenceSuppression> {
  const { provenance, ...rest } = overrides;
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    kind: 'suppression',
    id,
    revision: rest.revision ?? 'r1',
    observedAt: rest.observedAt ?? OBSERVED,
    expiresAt: rest.expiresAt ?? EXPIRES,
    audience: rest.audience ?? { scope: 'personal', partitionKey: 'part-1' },
    references: rest.references ?? targetRefs,
    targetRefs,
    reason: rest.reason ?? 'dismissed',
    until: rest.until ?? EXPIRES,
    provenance: makeProvenance(contributorId, provenance),
  };
}

function makeInspection(
  handleId: string,
  contributorId: string,
  overrides: Partial<IntelligenceInspectionHandle> = {},
): IntelligenceInspectionHandle {
  return {
    handleId,
    contributorId,
    namespace: contributorId,
    operation: 'readDetail',
    authorityFingerprint: 'fp-1',
    partitionKey: 'part-1',
    expiresAt: EXPIRES,
    limits: { maxCalls: 1, maxBytes: 4096, timeoutMs: 200 },
    ...overrides,
  };
}

function collectRetainedRefKeys(packet: ReturnType<typeof assembleSteeringPacket>['packet']): Set<string> {
  const keys = new Set<string>();
  const add = (item: ProvenancedIntelligenceItem): void => {
    keys.add(item.id);
    keys.add(`${item.provenance.contributorId}:${item.id}`);
    for (const ref of item.references) {
      keys.add(canonicalReferenceKey(ref));
      keys.add(canonicalSuppressionRefKey(ref));
    }
  };
  for (const d of packet.directions) add(d);
  for (const s of packet.signals) add(s);
  for (const g of packet.guidance) add(g);
  for (const sup of packet.suppressions) add(sup);
  return keys;
}

describe('steeringPacket assembler (pure)', () => {
  it('uses the Phase 1C default budget', () => {
    expect(DEFAULT_STEERING_PACKET_BUDGET).toEqual({
      maxChars: 10_000,
      maxEstimatedTokens: 2_500,
      maxSignals: 24,
      maxOpportunities: 5,
    });
  });

  it('produces healthy-silence when complete with nothing relevant (including standing directions only)', () => {
    const direction = makeDirection('dir-1', 'po-network', { priority: 'high' });
    const result = assembleSteeringPacket({
      packetId: 'pkt-silent',
      authority: makeAuthority(),
      now: NOW,
      directions: [direction],
    });

    expect(result.packet.state).toBe('healthy-silence');
    expect(result.packet.directions).toHaveLength(1);
    expect(result.packet.opportunities).toHaveLength(0);
    expect(result.packet.signals).toHaveLength(0);
    expect(result.packet.suppressions).toHaveLength(0);
    expect(result.packet.degradedContributors).toHaveLength(0);
  });

  it('produces intentional-silence when authoritative suppression removes the only opportunity', () => {
    const sig = makeSignal('sig-1', 'po-task');
    const opp = makeOpportunity('opp-1', 'po-task', { evidenceRefs: ['sig-1'] });
    const sup = makeSuppression('sup-1', 'po-task', opp.references);

    const result = assembleSteeringPacket({
      packetId: 'pkt-suppressed',
      authority: makeAuthority(),
      now: NOW,
      signals: [sig],
      opportunities: [opp],
      suppressions: [sup],
    });

    expect(result.packet.state).toBe('intentional-silence');
    expect(result.packet.opportunities).toHaveLength(0);
    expect(result.packet.suppressions).toHaveLength(1);
    expect(result.meta.suppressedOpportunityCount).toBe(1);
    expect(result.meta.droppedByReason.suppressed).toBe(1);
  });

  it('produces deferred-required-degraded and defers dependent opportunities when a required contributor degrades', () => {
    const calSig = makeSignal('sig-cal', 'po-calendar');
    const dependentOpp = makeOpportunity('opp-cal', 'po-calendar', { evidenceRefs: ['sig-cal'] });

    const result = assembleSteeringPacket({
      packetId: 'pkt-degraded',
      authority: makeAuthority(),
      now: NOW,
      signals: [calSig],
      opportunities: [dependentOpp],
      degradedContributors: [{ source: 'po-calendar', reason: 'timeout', requiredFor: ['opp-cal'] }],
    });

    expect(result.packet.state).toBe('deferred-required-degraded');
    expect(result.packet.opportunities).toHaveLength(0);
    expect(result.meta.deferredOpportunityIds).toEqual(['opp-cal']);
    expect(result.meta.droppedByReason['required-degraded']).toBe(1);
    expect(result.packet.degradedContributors).toEqual([
      { source: 'po-calendar', reason: 'timeout', requiredFor: ['opp-cal'] },
    ]);
  });

  it('allows independent supported opportunities when an optional contributor or unrelated required contributor degrades', () => {
    const taskSig = makeSignal('sig-task', 'po-task');
    const taskOpp = makeOpportunity('opp-task', 'po-task', { evidenceRefs: ['sig-task'] });
    const calOpp = makeOpportunity('opp-cal', 'po-calendar', { evidenceRefs: ['sig-cal'] });
    const calSig = makeSignal('sig-cal', 'po-calendar');

    const result = assembleSteeringPacket({
      packetId: 'pkt-independent',
      authority: makeAuthority(),
      now: NOW,
      signals: [taskSig, calSig],
      opportunities: [taskOpp, calOpp],
      degradedContributors: [
        { source: 'po-calendar', reason: 'unavailable', requiredFor: ['opp-cal'] },
        { source: 'po-optional', reason: 'stale' },
      ],
    });

    expect(result.packet.state).toBe('actionable');
    expect(result.packet.opportunities.map((o) => o.id)).toEqual(['opp-task']);
    expect(result.packet.signals.some((s) => s.id === 'sig-task')).toBe(true);
    expect(result.meta.deferredOpportunityIds).toEqual(['opp-cal']);
    expect(result.packet.degradedContributors).toHaveLength(2);
  });

  it('rejects cross-authority items, personal-in-org leaks, expired items, and invalid inspection handles', () => {
    const orgAuthority = makeAuthority({
      lane: 'organizational',
      constituency: 'org-seat',
      partitionKey: 'org-part-1',
      permittedDestinations: ['org:space-1'],
      authorityFingerprint: 'org-fp-1',
      sessionGeneration: 'org-gen-1',
    });

    const validSig = makeSignal('sig-ok', 'po-task', {
      audience: { scope: 'org-seat', partitionKey: 'org-part-1' },
      provenance: {
        partitionKey: 'org-part-1',
        permittedDestinations: ['org:space-1'],
        authorityFingerprint: 'org-fp-1',
        sessionGeneration: 'org-gen-1',
      },
    });
    const wrongGen = makeSignal('sig-gen', 'po-task', {
      audience: { scope: 'org-seat', partitionKey: 'org-part-1' },
      provenance: {
        partitionKey: 'org-part-1',
        permittedDestinations: ['org:space-1'],
        authorityFingerprint: 'org-fp-1',
        sessionGeneration: 'old-gen',
      },
    });
    const wrongFp = makeSignal('sig-fp', 'po-task', {
      audience: { scope: 'org-seat', partitionKey: 'org-part-1' },
      provenance: {
        partitionKey: 'org-part-1',
        permittedDestinations: ['org:space-1'],
        authorityFingerprint: 'other-fp',
        sessionGeneration: 'org-gen-1',
      },
    });
    const personalLeak = makeSignal('sig-personal', 'po-task', {
      audience: { scope: 'personal', partitionKey: 'org-part-1' },
      provenance: {
        partitionKey: 'org-part-1',
        permittedDestinations: ['org:space-1'],
        authorityFingerprint: 'org-fp-1',
        sessionGeneration: 'org-gen-1',
      },
    });
    const wrongDest = makeSignal('sig-dest', 'po-task', {
      audience: { scope: 'org-seat', partitionKey: 'org-part-1' },
      provenance: {
        partitionKey: 'org-part-1',
        permittedDestinations: ['private:part-1'],
        authorityFingerprint: 'org-fp-1',
        sessionGeneration: 'org-gen-1',
      },
    });
    const expiredSig = makeSignal('sig-expired', 'po-task', {
      expiresAt: '2026-12-21T00:59:59.000Z',
      audience: { scope: 'org-seat', partitionKey: 'org-part-1' },
      provenance: {
        partitionKey: 'org-part-1',
        permittedDestinations: ['org:space-1'],
        authorityFingerprint: 'org-fp-1',
        sessionGeneration: 'org-gen-1',
      },
    });
    const crossPartitionSup = makeSuppression('sup-foreign', 'po-task', validSig.references, {
      audience: { scope: 'personal', partitionKey: 'other-part' },
      provenance: {
        partitionKey: 'other-part',
        permittedDestinations: ['private:other-part'],
        authorityFingerprint: 'other-fp',
        sessionGeneration: 'org-gen-1',
      },
    });

    const validHandle = makeInspection('h-ok', 'po-task', {
      authorityFingerprint: 'org-fp-1',
      partitionKey: 'org-part-1',
    });
    const foreignHandle = makeInspection('h-bad', 'po-task', {
      authorityFingerprint: 'other-fp',
      partitionKey: 'org-part-1',
    });
    const expiredHandle = makeInspection('h-exp', 'po-task', {
      authorityFingerprint: 'org-fp-1',
      partitionKey: 'org-part-1',
      expiresAt: '2026-12-21T00:00:00.000Z',
    });

    const result = assembleSteeringPacket({
      packetId: 'pkt-org',
      authority: orgAuthority,
      now: NOW,
      signals: [validSig, wrongGen, wrongFp, personalLeak, wrongDest, expiredSig],
      suppressions: [crossPartitionSup],
      inspections: [validHandle, foreignHandle, expiredHandle],
    });

    expect(result.packet.signals.map((s) => s.id)).toEqual(['sig-ok']);
    expect(result.packet.suppressions).toHaveLength(0);
    expect(result.packet.inspections.map((h) => h.handleId)).toEqual(['h-ok']);
    expect(result.meta.droppedByReason['cross-authority']).toBe(6);
    expect(result.meta.droppedByReason.expired).toBe(2);
  });

  it('retains evidence atomically and drops opportunities with orphan evidenceRefs', () => {
    const oldEvidence = makeSignal('sig-ev', 'po-task', { observedAt: '2026-12-20T00:00:00.000Z' });
    const newerNoise = makeSignal('sig-noise', 'po-notes', { observedAt: '2026-12-21T00:55:00.000Z' });
    const validOpp = makeOpportunity('opp-valid', 'po-task', { evidenceRefs: ['sig-ev'] });
    const orphanOpp = makeOpportunity('opp-orphan', 'po-task', { evidenceRefs: ['sig-missing'] });
    const suppressedSig = makeSignal('sig-sup', 'po-task');
    const sup = makeSuppression('sup-sig', 'po-task', suppressedSig.references);
    const orphanViaSup = makeOpportunity('opp-sup-ev', 'po-task', { evidenceRefs: ['sig-sup'] });

    const result = assembleSteeringPacket({
      packetId: 'pkt-evidence',
      authority: makeAuthority(),
      now: NOW,
      signals: [oldEvidence, newerNoise, suppressedSig],
      opportunities: [validOpp, orphanOpp, orphanViaSup],
      suppressions: [sup],
      budget: { maxSignals: 1 },
    });

    expect(result.packet.opportunities.map((o) => o.id)).toEqual(['opp-valid']);
    expect(result.packet.signals.map((s) => s.id)).toEqual(['sig-ev']);
    expect(result.meta.orphanOpportunityIds).toEqual(['opp-orphan', 'opp-sup-ev']);
    expect(result.meta.droppedByReason['orphan-evidence']).toBe(2);
  });

  it('enforces full serialized budget including metadata and returns a deeply frozen packet', () => {
    const dir = makeDirection('dir-1', 'po-network', { priority: 'critical' });
    const sig = makeSignal('sig-1', 'po-task');
    const opp = makeOpportunity('opp-1', 'po-task', { evidenceRefs: ['sig-1'] });
    const guide = makeGuidance('guide-1', 'po-help', { text: 'x'.repeat(2000) });
    const sup = makeSuppression('sup-1', 'po-notes', [
      { namespace: 'po-notes', resourceType: 'note', resourceId: 'n1', revision: 'r1' },
    ]);

    const budget = { maxChars: 3500, maxEstimatedTokens: 875, maxSignals: 5, maxOpportunities: 2 };
    const result = assembleSteeringPacket({
      packetId: 'pkt-budget',
      authority: makeAuthority(),
      now: NOW,
      directions: [dir],
      suppressions: [sup],
      signals: [sig],
      opportunities: [opp],
      guidance: [guide],
      budget,
    });

    const measured = measureSteeringPacket(result.packet);
    expect(measured.chars).toBe(result.meta.chars);
    expect(measured.estimatedTokens).toBe(result.meta.estimatedTokens);
    expect(measured.estimatedTokens).toBe(estimateSteeringPacketTokens(JSON.stringify(result.packet)));
    expect(measured.chars).toBeLessThanOrEqual(budget.maxChars);
    expect(measured.estimatedTokens).toBeLessThanOrEqual(budget.maxEstimatedTokens);
    expect(result.packet.directions).toHaveLength(1);
    expect(result.packet.suppressions).toHaveLength(1);
    expect(result.packet.opportunities).toHaveLength(1);
    expect(result.packet.guidance).toHaveLength(0);

    // Immutability check
    expect(Object.isFrozen(result.packet)).toBe(true);
    expect(Object.isFrozen(result.packet.opportunities)).toBe(true);
    expect(Object.isFrozen(result.packet.opportunities[0])).toBe(true);
    expect(Object.isFrozen(result.meta)).toBe(true);
  });

  it('clamps packet validUntil to earliest item expiry', () => {
    const earliest = '2026-12-21T01:15:00.000Z';
    const sig = makeSignal('sig-short', 'po-task', {
      expiresAt: earliest,
      provenance: { validUntil: EXPIRES },
    });

    const result = assembleSteeringPacket({
      packetId: 'pkt-valid-until',
      authority: makeAuthority(),
      now: NOW,
      validUntil: EXPIRES,
      signals: [sig],
    });

    expect(result.packet.validUntil).toBe(earliest);
  });

  it('handles 128 contributor inputs deterministically within default budget with zero orphan refs', () => {
    const authority = makeAuthority();
    const directions: ProvenancedIntelligenceItem<IntelligenceDirection>[] = [];
    const signals: ProvenancedIntelligenceItem<IntelligenceSignal>[] = [];
    const opportunities: ProvenancedIntelligenceItem<IntelligenceOpportunity>[] = [];
    const suppressions: ProvenancedIntelligenceItem<IntelligenceSuppression>[] = [];
    const guidance: ProvenancedIntelligenceItem<IntelligenceGuidance>[] = [];
    const inspections: IntelligenceInspectionHandle[] = [];

    for (let i = 0; i < 128; i += 1) {
      const contributorId = `plugin-${String(i).padStart(3, '0')}`;
      const sig = makeSignal(`sig-${i}`, contributorId);
      signals.push(sig);
      const opp = makeOpportunity(`opp-${i}`, contributorId, {
        evidenceRefs: [`sig-${i}`],
        summary: `Actionable item ${i} from ${contributorId}`,
      });
      opportunities.push(opp);
      if (i % 64 === 0) {
        directions.push(makeDirection(`dir-${i}`, contributorId, { priority: i === 0 ? 'critical' : 'normal' }));
      }
      if (i % 32 === 1) {
        suppressions.push(makeSuppression(`sup-${i}`, contributorId, opp.references));
      }
      if (i % 8 === 0) {
        guidance.push(makeGuidance(`guide-${i}`, contributorId));
      }
      if (i % 16 === 2) {
        inspections.push(makeInspection(`handle-${i}`, contributorId));
      }
    }

    const ranked = rankOpportunities(opportunities, NOW);
    const assembler = createSteeringPacketAssembler();
    expect(assembler.defaultState).toBe('healthy-silence');

    const first = assembler.assemble({
      packetId: 'pkt-128',
      authority,
      now: NOW,
      directions,
      signals,
      rankedOpportunities: ranked,
      suppressions,
      guidance,
      inspections,
      degradedContributors: [{ source: 'plugin-099', reason: 'timeout' }],
    });

    const second = assembler.assemble({
      packetId: 'pkt-128',
      authority,
      now: NOW,
      directions: [...directions].reverse(),
      signals: [...signals].reverse(),
      rankedOpportunities: ranked,
      suppressions: [...suppressions].reverse(),
      guidance: [...guidance].reverse(),
      inspections: [...inspections].reverse(),
      degradedContributors: [{ source: 'plugin-099', reason: 'timeout' }],
    });

    expect(JSON.stringify(first.packet)).toBe(JSON.stringify(second.packet));
    expect(first.packet.state).toBe('actionable');
    expect(first.meta.chars).toBeLessThanOrEqual(DEFAULT_STEERING_PACKET_BUDGET.maxChars);
    expect(first.meta.estimatedTokens).toBeLessThanOrEqual(DEFAULT_STEERING_PACKET_BUDGET.maxEstimatedTokens);
    expect(first.packet.signals.length).toBeLessThanOrEqual(DEFAULT_STEERING_PACKET_BUDGET.maxSignals);
    expect(first.packet.opportunities.length).toBeLessThanOrEqual(DEFAULT_STEERING_PACKET_BUDGET.maxOpportunities);

    // Every admitted opportunity has all evidenceRefs retained in the packet.
    const retainedKeys = collectRetainedRefKeys(first.packet);
    for (const opp of first.packet.opportunities) {
      for (const ref of opp.evidenceRefs) {
        expect(retainedKeys.has(ref)).toBe(true);
      }
    }

    // Suppressed opportunities never appear.
    const suppressedIds = new Set(['opp-1', 'opp-33', 'opp-65', 'opp-97']);
    for (const opp of first.packet.opportunities) {
      expect(suppressedIds.has(opp.id)).toBe(false);
    }
    expect(first.meta.suppressedOpportunityCount).toBe(4);
  });
});
