import { Check } from 'typebox/value';
import { describe, expect, it } from 'vitest';

import {
  defineIntelligenceContributor,
  INTELLIGENCE_CONTRIBUTION_KINDS,
  IntelligenceAuthorityContextSchema,
  IntelligenceDeltaBatchSchema,
  IntelligenceInspectionHandleSchema,
  IntelligenceTimeWindowSchema,
  PO_INTELLIGENCE_AUTHORITY_CONTRACT,
  PO_INTELLIGENCE_AUTHORITY_SERVICE,
  PO_INTELLIGENCE_CONTRACT,
  PO_INTELLIGENCE_ENGINE_CONTRACT,
  PO_INTELLIGENCE_ENGINE_SERVICE,
  PO_INTELLIGENCE_SCHEMA_VERSION,
  PO_INTELLIGENCE_SERVICE,
  PublicContributorDescriptorSchema,
  validateIntelligenceContribution,
  validateIntelligenceDeltaBatch,
  VerifiedIntelligenceProvenanceSchema,
  type IntelligenceContribution,
} from '../../../src/exports/intelligence';

const baseEnvelope = {
  version: PO_INTELLIGENCE_SCHEMA_VERSION,
  id: 'item-1',
  revision: 'rev-1',
  observedAt: '2026-12-21T00:00:00.000Z',
  expiresAt: '2026-12-21T01:00:00.000Z',
  audience: {
    scope: 'personal' as const,
    partitionKey: 'pk-personal-1',
  },
  references: [
    {
      namespace: 'po-task',
      resourceType: 'task',
      resourceId: 'task-42',
      revision: 'r3',
    },
  ],
  correlationKeys: [
    {
      namespace: 'po-network',
      kind: 'objective',
      value: 'obj-daily-kpi',
    },
  ],
};

describe('po-core intelligence contracts', () => {
  it('defines distinct session-scoped contracts for registration and host-bound engine', () => {
    expect(PO_INTELLIGENCE_SERVICE).toBe('po/intelligence');
    expect(PO_INTELLIGENCE_ENGINE_SERVICE).toBe('po/intelligence-engine');
    expect(PO_INTELLIGENCE_CONTRACT.key).toBe('po/intelligence');
    expect(PO_INTELLIGENCE_ENGINE_CONTRACT.key).toBe('po/intelligence-engine');
    expect(PO_INTELLIGENCE_CONTRACT.scope).toBe('session');
    expect(PO_INTELLIGENCE_ENGINE_CONTRACT.scope).toBe('session');
    expect(PO_INTELLIGENCE_AUTHORITY_SERVICE).toBe('po/intelligence-authority');
    expect(PO_INTELLIGENCE_AUTHORITY_CONTRACT.key).toBe('po/intelligence-authority');
    expect(PO_INTELLIGENCE_AUTHORITY_CONTRACT.scope).toBe('session');
    expect(PO_INTELLIGENCE_CONTRACT.key).not.toBe(PO_INTELLIGENCE_ENGINE_CONTRACT.key);
    expect(PO_INTELLIGENCE_AUTHORITY_CONTRACT.key).not.toBe(PO_INTELLIGENCE_CONTRACT.key);
    expect(PO_INTELLIGENCE_AUTHORITY_CONTRACT.key).not.toBe(PO_INTELLIGENCE_ENGINE_CONTRACT.key);
    expect(INTELLIGENCE_CONTRIBUTION_KINDS).toEqual([
      'direction',
      'signal',
      'guidance',
      'opportunity',
      'suppression',
      'inspection',
    ]);
  });

  it('validates all 5+1 versioned contribution families', () => {
    const items: IntelligenceContribution[] = [
      {
        ...baseEnvelope,
        kind: 'direction',
        constituency: 'hybrid-personal-supporting-org',
        objectiveRef: baseEnvelope.references[0],
        desiredOutcome: 'Complete daily KPI verification before review.',
        priority: 'high',
        window: {
          startAt: '2026-12-21T00:00:00.000Z',
          endAt: '2026-12-21T08:00:00.000Z',
          label: 'Daily review window',
        },
      },
      {
        ...baseEnvelope,
        id: 'sig-1',
        kind: 'signal',
        signalType: 'routine-progress',
        state: 'pending-final-outcome',
        summary: '3 of 4 required daily outcomes have verified evidence.',
        measurement: {
          value: 3,
          target: 4,
          completed: 3,
          required: 4,
          unit: 'outcomes',
        },
      },
      {
        ...baseEnvelope,
        id: 'guid-1',
        kind: 'guidance',
        appliesTo: baseEnvelope.references,
        guidanceType: 'preference',
        text: 'Owner prefers quiet preparation over unsolicited messaging.',
      },
      {
        ...baseEnvelope,
        id: 'opp-1',
        kind: 'opportunity',
        intent: 'prepare',
        summary: 'Prepare the verification summary before the next open window.',
        evidenceRefs: ['sig-1', 'dir-1'],
        expectedBenefit: 'Saves 15 minutes before the daily review.',
        deadline: '2026-12-21T02:00:00.000Z',
        costHint: 'low',
      },
      {
        ...baseEnvelope,
        id: 'sup-1',
        kind: 'suppression',
        targetRefs: baseEnvelope.references,
        reason: 'waiting-on-dependency',
        until: '2026-12-21T03:00:00.000Z',
        invalidatedBy: baseEnvelope.references,
      },
      {
        ...baseEnvelope,
        id: 'insp-1',
        kind: 'inspection',
        namespace: 'po-task',
        operation: 'getTaskSummary',
        argumentSchema: { type: 'object', properties: { taskId: { type: 'string' } } },
        resultSchema: { type: 'object', properties: { status: { type: 'string' } } },
        limits: { maxCalls: 2, maxBytes: 4096, timeoutMs: 200 },
        appliesTo: baseEnvelope.references,
      },
    ];

    for (const item of items) {
      const result = validateIntelligenceContribution(item);
      expect(result.ok, JSON.stringify(result)).toBe(true);
    }
  });

  it('rejects malformed or widened contribution payloads', () => {
    expect(
      validateIntelligenceContribution({
        ...baseEnvelope,
        version: 2,
        kind: 'signal',
        signalType: 'x',
        state: 'y',
        summary: 'z',
      }).ok,
    ).toBe(false);

    expect(
      validateIntelligenceContribution({
        ...baseEnvelope,
        kind: 'signal',
        signalType: 'x',
        state: 'y',
        summary: 'z',
        provenance: { contributorId: 'spoofed' },
      }).ok,
    ).toBe(false);

    expect(
      validateIntelligenceContribution({
        ...baseEnvelope,
        kind: 'suppression',
        targetRefs: [],
        reason: 'already-completed',
        until: '2026-12-21T03:00:00.000Z',
      }).ok,
    ).toBe(false);

    expect(
      validateIntelligenceContribution({
        ...baseEnvelope,
        kind: 'suppression',
        targetRefs: baseEnvelope.references,
        reason: 'silence-everything',
        until: '2026-12-21T03:00:00.000Z',
      }).ok,
    ).toBe(false);
  });

  it('validates authority context, broker-attached provenance, descriptor, and delta batch schemas', () => {
    expect(
      Check(IntelligenceAuthorityContextSchema, {
        principalIssuer: 'https://auth.example.com',
        principalSubject: 'user-1',
        identityKind: 'hosted',
        constituency: 'org-seat',
        lane: 'organizational',
        partitionKey: 'org:ws-1:seat-9',
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
        sessionGeneration: 'gen-1',
        trustedAssistant: true,
        seatId: 'seat-9',
        grants: ['intelligence:read'],
        permittedDestinations: ['session:sess-1'],
        authorityFingerprint: 'fp-abc123',
      }),
    ).toBe(true);

    expect(
      Check(VerifiedIntelligenceProvenanceSchema, {
        contributorId: 'po-task',
        registrationGeneration: 'reg-1',
        sessionGeneration: 'gen-1',
        authorityFingerprint: 'fp-abc123',
        partitionKey: 'org:ws-1:seat-9',
        permittedDestinations: ['session:sess-1'],
        collectedAt: '2026-12-21T00:00:00.000Z',
        validUntil: '2026-12-21T00:05:00.000Z',
      }),
    ).toBe(true);

    expect(
      Check(PublicContributorDescriptorSchema, {
        id: 'po-task',
        label: 'Tasks',
        version: '1.0.0',
        description: 'Task readiness and blocker signals.',
        families: ['signal', 'suppression'],
        supportsDelta: true,
        maxSignalCount: 8,
        declaredInspections: [{ namespace: 'po-task', operation: 'getTaskSummary' }],
      }),
    ).toBe(true);

    const batch = {
      items: [
        {
          ...baseEnvelope,
          kind: 'signal',
          signalType: 'task-unblocked',
          state: 'ready',
          summary: 'Task 42 became unblocked.',
        },
      ],
      removedIds: ['old-sig-1'],
      nextCursor: 'cursor-2',
      isDelta: true,
    };
    expect(Check(IntelligenceDeltaBatchSchema, batch)).toBe(true);
    expect(validateIntelligenceDeltaBatch(batch).ok).toBe(true);
    expect(validateIntelligenceDeltaBatch({ items: [{ bad: true }] }).ok).toBe(false);
  });

  it('validates contributor definitions eagerly with defineIntelligenceContributor', () => {
    const valid = defineIntelligenceContributor({
      id: 'po-routine',
      label: 'Routine',
      version: '1.0.0',
      description: 'Daily outcome progress signals.',
      families: ['direction', 'signal'] as const,
      supportsDelta: true,
      maxSignalCount: 8,
      requiredFor: ['daily-kpi'],
      inspections: [
        {
          namespace: 'po-routine',
          operation: 'getOutcomeStatus',
          argumentSchema: { type: 'object' },
          resultSchema: { type: 'object' },
          limits: { maxCalls: 2, maxBytes: 4096, timeoutMs: 200 },
          appliesTo: baseEnvelope.references,
        },
      ],
      collect: () => ({ items: [] }),
    });

    expect(valid.id).toBe('po-routine');
    expect(valid.families).toEqual(['direction', 'signal']);

    expect(() =>
      defineIntelligenceContributor({
        id: '',
        label: 'Bad',
        version: '1.0.0',
        description: 'Missing id.',
        families: ['signal'],
        collect: () => ({ items: [] }),
      }),
    ).toThrow(/id/);

    expect(() =>
      defineIntelligenceContributor({
        id: 'dup',
        label: 'Dup',
        version: '1.0.0',
        description: 'Duplicate family.',
        families: ['signal', 'signal'],
        collect: () => ({ items: [] }),
      }),
    ).toThrow(/duplicate/);

    expect(() =>
      defineIntelligenceContributor({
        id: 'bad-insp',
        label: 'Bad inspection',
        version: '1.0.0',
        description: 'Function inside inspection metadata.',
        families: ['inspection'],
        inspections: [
          {
            namespace: 'po-task',
            operation: 'run',
            argumentSchema: { coerce: () => null },
            resultSchema: { type: 'object' },
            limits: { maxCalls: 1 },
            appliesTo: baseEnvelope.references,
          },
        ],
        collect: () => ({ items: [] }),
      }),
    ).toThrow(/cannot contain functions/);

    expect(() =>
      defineIntelligenceContributor({
        id: 'bad-collect',
        label: 'Bad collect',
        version: '1.0.0',
        description: 'Missing collect callback.',
        families: ['signal'],
        collect: 'not-a-function' as unknown as () => { items: [] },
      }),
    ).toThrow(/collect/);
  });

  it('rejects nested functions, unexpected fields, and nondeclarative metadata in contributor definitions', () => {
    const baseDef = {
      id: 'po-strict',
      label: 'Strict',
      version: '1.0.0',
      description: 'Validates strict descriptor checks.',
      families: ['inspection'] as const,
      collect: () => ({ items: [] }),
    };
    const baseInspection = {
      namespace: 'po-strict',
      operation: 'readSummary',
      argumentSchema: { type: 'object' },
      resultSchema: { type: 'object' },
      limits: { maxCalls: 1 },
      appliesTo: baseEnvelope.references,
    };

    // Nested function inside array/object in argumentSchema and resultSchema
    expect(() =>
      defineIntelligenceContributor({
        ...baseDef,
        inspections: [
          {
            ...baseInspection,
            argumentSchema: { properties: { items: [{ transform: () => 'x' }] } },
          },
        ],
      }),
    ).toThrow(/cannot contain functions/);

    expect(() =>
      defineIntelligenceContributor({
        ...baseDef,
        inspections: [
          {
            ...baseInspection,
            resultSchema: { nested: { deep: { fn: () => 42 } } },
          },
        ],
      }),
    ).toThrow(/cannot contain functions/);

    // Unexpected fields on definition and inspection declarations
    expect(() =>
      defineIntelligenceContributor({
        ...baseDef,
        provenance: { contributorId: 'forged' },
      } as unknown as typeof baseDef),
    ).toThrow(/unexpected field "provenance"/);

    expect(() =>
      defineIntelligenceContributor({
        ...baseDef,
        authorityFingerprint: 'fp-forged',
      } as unknown as typeof baseDef),
    ).toThrow(/unexpected field "authorityFingerprint"/);

    expect(() =>
      defineIntelligenceContributor({
        ...baseDef,
        inspections: [
          {
            ...baseInspection,
            execute: 'eval("1")',
          } as unknown as typeof baseInspection,
        ],
      }),
    ).toThrow(/unexpected field "execute"/);

    // Accessor property (getter trap) must be rejected without invoking the getter
    let getterInvoked = false;
    const trappingSchema: Record<string, unknown> = {};
    Object.defineProperty(trappingSchema, 'trap', {
      enumerable: true,
      get() {
        getterInvoked = true;
        throw new Error('getter should never be invoked');
      },
    });
    expect(() =>
      defineIntelligenceContributor({
        ...baseDef,
        inspections: [{ ...baseInspection, argumentSchema: trappingSchema }],
      }),
    ).toThrow(/accessor properties/);
    expect(getterInvoked).toBe(false);

    // Non-enumerable and symbol properties
    const nonEnumerableDef = { ...baseDef };
    Object.defineProperty(nonEnumerableDef, 'hidden', { value: 'secret', enumerable: false });
    expect(() => defineIntelligenceContributor(nonEnumerableDef)).toThrow(/non-enumerable/);

    const symbolSchema: Record<string | symbol, unknown> = { type: 'object' };
    symbolSchema[Symbol('fn')] = () => null;
    expect(() =>
      defineIntelligenceContributor({
        ...baseDef,
        inspections: [{ ...baseInspection, argumentSchema: symbolSchema }],
      }),
    ).toThrow(/symbol keys/);

    // __proto__ own property
    const protoSchema: Record<string, unknown> = {};
    Object.defineProperty(protoSchema, '__proto__', { value: { polluted: true }, enumerable: true });
    expect(() =>
      defineIntelligenceContributor({
        ...baseDef,
        inspections: [{ ...baseInspection, argumentSchema: protoSchema }],
      }),
    ).toThrow(/__proto__/);

    // Non-plain objects and non-JSON primitives
    for (const badSchema of [
      new Date(),
      /abc/,
      new Map(),
      new Set(),
      { bad: Symbol('x') },
      { bad: BigInt(1) },
      { bad: Number.NaN },
      { bad: Number.POSITIVE_INFINITY },
      { bad: undefined },
    ]) {
      expect(() =>
        defineIntelligenceContributor({
          ...baseDef,
          inspections: [
            {
              ...baseInspection,
              argumentSchema: badSchema as Record<string, unknown>,
            },
          ],
        }),
      ).toThrow();
    }

    // Sparse / oversized array rejected quickly
    const hugeSparse: unknown[] = [];
    hugeSparse.length = 10_000_000;
    expect(() =>
      defineIntelligenceContributor({
        ...baseDef,
        inspections: [{ ...baseInspection, argumentSchema: { list: hugeSparse } }],
      }),
    ).toThrow(/node limit/);

    // Shared non-cyclic DAG sub-schema is allowed
    const sharedLeaf = { type: 'string' };
    expect(
      defineIntelligenceContributor({
        ...baseDef,
        inspections: [
          {
            ...baseInspection,
            argumentSchema: { properties: { a: sharedLeaf, b: sharedLeaf } },
          },
        ],
      }).id,
    ).toBe('po-strict');
  });

  it('bounds depth, node count, and circular references without recursion', () => {
    const validInspection = {
      ...baseEnvelope,
      kind: 'inspection' as const,
      namespace: 'po-task',
      operation: 'getTaskSummary',
      argumentSchema: { type: 'object' } as Record<string, unknown>,
      resultSchema: { type: 'object' } as Record<string, unknown>,
      limits: { maxCalls: 1 },
      appliesTo: baseEnvelope.references,
    };

    // Deeply nested object (depth 5,000) would overflow naive recursion
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 5_000; i++) {
      deep = { child: deep };
    }
    const deepResult = validateIntelligenceContribution({ ...validInspection, argumentSchema: deep });
    expect(deepResult.ok).toBe(false);
    if (!deepResult.ok) {
      expect(deepResult.errors[0]).toMatch(/nesting depth/);
    }

    // Wide object exceeding node budget
    const wide: Record<string, unknown> = {};
    for (let i = 0; i < 1_200; i++) {
      wide[`k${i}`] = i;
    }
    const wideResult = validateIntelligenceContribution({ ...validInspection, resultSchema: wide });
    expect(wideResult.ok).toBe(false);
    if (!wideResult.ok) {
      expect(wideResult.errors[0]).toMatch(/node limit/);
    }

    // Circular reference
    const circular: Record<string, unknown> = { type: 'object' };
    circular.self = circular;
    const circularResult = validateIntelligenceContribution({ ...validInspection, argumentSchema: circular });
    expect(circularResult.ok).toBe(false);
    if (!circularResult.ok) {
      expect(circularResult.errors[0]).toMatch(/circular references/);
    }

    // Executable function inside validated contribution and delta batch
    const fnInspection = {
      ...validInspection,
      argumentSchema: { nested: { coerce: () => null } },
    };
    expect(validateIntelligenceContribution(fnInspection).ok).toBe(false);
    expect(validateIntelligenceDeltaBatch({ items: [fnInspection] }).ok).toBe(false);
  });

  it('rejects identity/provenance forgery and whitespace-only strings', () => {
    const validSignal = {
      ...baseEnvelope,
      kind: 'signal' as const,
      signalType: 'task-ready',
      state: 'open',
      summary: 'Task is ready.',
    };

    // Forged authority / provenance fields on contribution items
    for (const forgedField of [
      { provenance: { contributorId: 'spoofed' } },
      { authority: { trustedAssistant: true } },
      { authorityFingerprint: 'fp-forged' },
      { partitionKey: 'pk-other' },
      { permittedDestinations: ['*'] },
      { sessionGeneration: 'gen-forged' },
      { registrationGeneration: 'reg-forged' },
      { contributorId: 'other-plugin' },
    ]) {
      expect(validateIntelligenceContribution({ ...validSignal, ...forgedField }).ok).toBe(false);
    }

    // Non-enumerable forged provenance on contribution item
    const hiddenProvenance = { ...validSignal };
    Object.defineProperty(hiddenProvenance, 'provenance', {
      value: { contributorId: 'spoofed' },
      enumerable: false,
    });
    expect(validateIntelligenceContribution(hiddenProvenance).ok).toBe(false);

    // Forged extra field on delta batch
    expect(
      validateIntelligenceDeltaBatch({
        items: [validSignal],
        provenance: { contributorId: 'spoofed' },
      }).ok,
    ).toBe(false);

    // Whitespace-only strings rejected in schemas
    expect(validateIntelligenceContribution({ ...validSignal, id: '   ' }).ok).toBe(false);
    expect(
      validateIntelligenceContribution({
        ...validSignal,
        audience: { scope: 'personal', partitionKey: '   ' },
      }).ok,
    ).toBe(false);

    expect(
      Check(VerifiedIntelligenceProvenanceSchema, {
        contributorId: '   ',
        registrationGeneration: 'reg-1',
        sessionGeneration: 'gen-1',
        authorityFingerprint: 'fp-1',
        partitionKey: 'pk-1',
        permittedDestinations: ['session:s1'],
        collectedAt: '2026-12-21T00:00:00.000Z',
        validUntil: '2026-12-21T00:05:00.000Z',
      }),
    ).toBe(false);

    expect(
      Check(VerifiedIntelligenceProvenanceSchema, {
        contributorId: 'po-task',
        registrationGeneration: 'reg-1',
        sessionGeneration: 'gen-1',
        authorityFingerprint: 'fp-1',
        partitionKey: 'pk-1',
        permittedDestinations: ['session:s1'],
        collectedAt: '2026-12-21T00:00:00.000Z',
        validUntil: '2026-12-21T00:05:00.000Z',
        forged: true,
      }),
    ).toBe(false);

    expect(
      Check(IntelligenceInspectionHandleSchema, {
        handleId: 'h-1',
        contributorId: 'po-task',
        namespace: 'po-task',
        operation: 'getTaskSummary',
        authorityFingerprint: '   ',
        partitionKey: 'pk-1',
        expiresAt: '2026-12-21T00:05:00.000Z',
        limits: { maxCalls: 1 },
      }),
    ).toBe(false);

    expect(
      Check(PublicContributorDescriptorSchema, {
        id: 'po-task',
        label: 'Tasks',
        version: '1.0.0',
        description: 'Task signals.',
        families: ['signal'],
        authorityFingerprint: 'fp-forged',
      }),
    ).toBe(false);
  });

  it('enforces strict ISO-8601 timestamp format across all timestamp fields', () => {
    const validTimestamps = [
      '2026-12-21T00:00:00.000Z',
      '2026-12-21T00:00:00Z',
      '2026-12-21T00:00:00.123456Z',
      '2026-12-21T11:00:00+11:00',
      '2026-12-20T19:00:00-05:00',
      '2024-02-29T12:00:00Z',
    ];
    for (const ts of validTimestamps) {
      expect(
        validateIntelligenceContribution({
          ...baseEnvelope,
          kind: 'signal',
          signalType: 'status',
          state: 'ok',
          summary: 'ok',
          observedAt: ts,
          expiresAt: '2026-12-22T00:00:00Z',
        }).ok,
        ts,
      ).toBe(true);
    }

    const invalidTimestamps = [
      '',
      '   ',
      'not-a-timestamp',
      '2026-12-21',
      '2026-12-21T00:00:00',
      '2026-12-21 00:00:00Z',
      '2026-12-21t00:00:00z',
      '2026-13-01T00:00:00Z',
      '2026-02-30T00:00:00Z',
      '2026-02-29T00:00:00Z',
      '2026-12-21T24:00:00Z',
      '2026-12-21T23:59:60Z',
      '2026-12-21T00:00:00+24:00',
      ' 2026-12-21T00:00:00Z',
      '2026-12-21T00:00:00Z ',
    ];

    for (const bad of invalidTimestamps) {
      expect(
        validateIntelligenceContribution({
          ...baseEnvelope,
          kind: 'signal',
          signalType: 'status',
          state: 'ok',
          summary: 'ok',
          observedAt: bad,
        }).ok,
        `observedAt=${bad}`,
      ).toBe(false);
      expect(
        validateIntelligenceContribution({
          ...baseEnvelope,
          kind: 'signal',
          signalType: 'status',
          state: 'ok',
          summary: 'ok',
          expiresAt: bad,
        }).ok,
        `expiresAt=${bad}`,
      ).toBe(false);
      expect(
        validateIntelligenceContribution({
          ...baseEnvelope,
          kind: 'opportunity',
          intent: 'prepare',
          summary: 'prep',
          evidenceRefs: ['sig-1'],
          expectedBenefit: 'faster',
          deadline: bad,
        }).ok,
        `deadline=${bad}`,
      ).toBe(false);
      expect(
        validateIntelligenceContribution({
          ...baseEnvelope,
          kind: 'suppression',
          targetRefs: baseEnvelope.references,
          reason: 'snoozed',
          until: bad,
        }).ok,
        `until=${bad}`,
      ).toBe(false);
      expect(
        Check(IntelligenceTimeWindowSchema, { startAt: bad, endAt: '2026-12-22T00:00:00Z' }),
        `window.startAt=${bad}`,
      ).toBe(false);
      expect(
        Check(IntelligenceTimeWindowSchema, { startAt: '2026-12-21T00:00:00Z', endAt: bad }),
        `window.endAt=${bad}`,
      ).toBe(false);
      expect(
        Check(VerifiedIntelligenceProvenanceSchema, {
          contributorId: 'po-task',
          registrationGeneration: 'reg-1',
          sessionGeneration: 'gen-1',
          authorityFingerprint: 'fp-1',
          partitionKey: 'pk-1',
          permittedDestinations: ['session:s1'],
          collectedAt: bad,
          validUntil: '2026-12-22T00:00:00Z',
        }),
        `provenance.collectedAt=${bad}`,
      ).toBe(false);
      expect(
        Check(VerifiedIntelligenceProvenanceSchema, {
          contributorId: 'po-task',
          registrationGeneration: 'reg-1',
          sessionGeneration: 'gen-1',
          authorityFingerprint: 'fp-1',
          partitionKey: 'pk-1',
          permittedDestinations: ['session:s1'],
          collectedAt: '2026-12-21T00:00:00Z',
          validUntil: bad,
        }),
        `provenance.validUntil=${bad}`,
      ).toBe(false);
      expect(
        Check(IntelligenceInspectionHandleSchema, {
          handleId: 'h-1',
          contributorId: 'po-task',
          namespace: 'po-task',
          operation: 'getTaskSummary',
          authorityFingerprint: 'fp-1',
          partitionKey: 'pk-1',
          expiresAt: bad,
          limits: { maxCalls: 1 },
        }),
        `handle.expiresAt=${bad}`,
      ).toBe(false);
    }
  });

  it('enforces timestamp ordering across single contributions and delta batches', () => {
    const signal = {
      ...baseEnvelope,
      kind: 'signal' as const,
      signalType: 'status',
      state: 'ok',
      summary: 'ok',
    };

    // expiresAt before observedAt (same timezone and cross-timezone)
    expect(
      validateIntelligenceContribution({
        ...signal,
        observedAt: '2026-12-21T02:00:00.000Z',
        expiresAt: '2026-12-21T01:00:00.000Z',
      }),
    ).toMatchObject({ ok: false });
    expect(
      validateIntelligenceContribution({
        ...signal,
        observedAt: '2026-12-21T01:00:00.000Z',
        expiresAt: '2026-12-21T02:00:00+02:00', // 00:00Z < 01:00Z
      }),
    ).toMatchObject({ ok: false });
    expect(
      validateIntelligenceContribution({
        ...signal,
        observedAt: '2026-12-21T01:00:00.000Z',
        expiresAt: '2026-12-21T01:00:00.000Z',
      }).ok,
    ).toBe(true);

    // window.endAt < window.startAt rejected; equal allowed (point-in-time window)
    expect(
      validateIntelligenceContribution({
        ...signal,
        window: {
          startAt: '2026-12-21T08:00:00.000Z',
          endAt: '2026-12-21T07:00:00.000Z',
        },
      }).ok,
    ).toBe(false);
    expect(
      validateIntelligenceContribution({
        ...signal,
        window: {
          startAt: '2026-12-21T08:00:00.000Z',
          endAt: '2026-12-21T08:00:00.000Z',
        },
      }).ok,
    ).toBe(true);
    expect(
      validateIntelligenceContribution({
        ...baseEnvelope,
        kind: 'direction',
        constituency: 'personal',
        objectiveRef: baseEnvelope.references[0],
        desiredOutcome: 'Ship cleanly',
        priority: 'normal',
        window: {
          startAt: '2026-12-21T08:00:00.000Z',
          endAt: '2026-12-21T09:00:00+02:00', // 07:00Z < 08:00Z
        },
      }).ok,
    ).toBe(false);

    // suppression.until < observedAt rejected; equal allowed
    expect(
      validateIntelligenceContribution({
        ...baseEnvelope,
        kind: 'suppression',
        targetRefs: baseEnvelope.references,
        reason: 'snoozed',
        observedAt: '2026-12-21T02:00:00.000Z',
        expiresAt: '2026-12-21T03:00:00.000Z',
        until: '2026-12-21T01:00:00.000Z',
      }).ok,
    ).toBe(false);
    expect(
      validateIntelligenceContribution({
        ...baseEnvelope,
        kind: 'suppression',
        targetRefs: baseEnvelope.references,
        reason: 'snoozed',
        observedAt: '2026-12-21T02:00:00.000Z',
        expiresAt: '2026-12-21T03:00:00.000Z',
        until: '2026-12-21T02:00:00.000Z',
      }).ok,
    ).toBe(true);

    // opportunity.deadline may precede observedAt (overdue opportunity)
    expect(
      validateIntelligenceContribution({
        ...baseEnvelope,
        kind: 'opportunity',
        intent: 'act',
        summary: 'Follow up on overdue task',
        evidenceRefs: ['sig-1'],
        expectedBenefit: 'Clears blocker',
        observedAt: '2026-12-21T02:00:00.000Z',
        expiresAt: '2026-12-21T03:00:00.000Z',
        deadline: '2026-12-20T23:00:00.000Z',
      }).ok,
    ).toBe(true);

    // delta batch reports indexed path on ordering failure
    const batchResult = validateIntelligenceDeltaBatch({
      items: [
        signal,
        {
          ...signal,
          id: 'sig-bad-order',
          observedAt: '2026-12-21T05:00:00.000Z',
          expiresAt: '2026-12-21T04:00:00.000Z',
        },
      ],
    });
    expect(batchResult.ok).toBe(false);
    if (!batchResult.ok) {
      expect(batchResult.errors[0]).toContain('/items[1].expiresAt');
    }
  });
});
