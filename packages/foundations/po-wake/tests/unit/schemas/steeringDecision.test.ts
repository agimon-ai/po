import { describe, expect, it } from 'vitest';

import {
  STEERING_DECISION_MAX_EVIDENCE_REFS,
  WAKE_DECISION_MAX_ACTION_CHARS,
  WAKE_DECISION_MAX_THOUGHT_CHARS,
  WakeDecisionSchema,
  WakeInitiativeDetailsSchema,
  decodeSteeringDecision,
  parseSteeringDecision,
  validateWakeDecision,
  validateSteeringDecision,
  validateSteeringDecisionAgainstContext,
  type SteeringDecisionEvidenceEntry,
  type SteeringDecisionValidationContext,
} from '../../../src/schemas/wakeDecision';

const NOW = Date.parse('2026-12-21T00:00:00.000Z');
const FUTURE = '2026-12-21T02:00:00.000Z';
const PAST = '2026-12-20T23:59:59.000Z';

const makeEntry = (overrides: Partial<SteeringDecisionEvidenceEntry> = {}): SteeringDecisionEvidenceEntry => ({
  id: 'opp:1',
  lane: 'private',
  audience: { scope: 'personal', partitionKey: 'part:personal:1' },
  partitionKey: 'part:personal:1',
  authorityFingerprint: 'auth:fp:1',
  expiresAt: FUTURE,
  validUntil: FUTURE,
  permittedDestinations: ['session:main'],
  kind: 'opportunity',
  ...overrides,
});

const makeContext = (
  overrides: Partial<SteeringDecisionValidationContext> = {},
): SteeringDecisionValidationContext => ({
  now: NOW,
  lane: 'private',
  partitionKey: 'part:personal:1',
  authorityFingerprint: 'auth:fp:1',
  sessionGeneration: 'gen:1',
  packetSessionGeneration: 'gen:1',
  packetAuthorityFingerprint: 'auth:fp:1',
  packetPartitionKey: 'part:personal:1',
  packetLane: 'private',
  permittedDestinations: ['session:main', 'panel:steering'],
  evidence: [makeEntry()],
  ...overrides,
});

describe('public and legacy schema preservation', () => {
  it('keeps WakeInitiativeDetailsSchema strictly limited to kind, slot, origin, thought', () => {
    expect(Object.keys(WakeInitiativeDetailsSchema.properties).sort()).toEqual(['kind', 'origin', 'slot', 'thought']);
  });

  it('keeps legacy WakeDecisionSchema without intent or evidenceRefs', () => {
    const [noAct, act] = WakeDecisionSchema.anyOf;
    expect(Object.keys(noAct.properties).sort()).toEqual(['action', 'checkpoint', 'nextWakeMs', 'shouldAct']);
    expect(Object.keys(act.properties).sort()).toEqual(['action', 'checkpoint', 'nextWakeMs', 'shouldAct', 'thought']);
  });
});

describe('parseSteeringDecision / validateSteeringDecision', () => {
  it('accepts valid no-op decision', () => {
    const result = parseSteeringDecision('{"shouldAct":false,"action":null}');
    expect(result).toEqual({ ok: true, value: { shouldAct: false, action: null } });
  });

  it('accepts valid act, prepare, and coordinate decisions with optional thought', () => {
    for (const intent of ['act', 'prepare', 'coordinate'] as const) {
      const raw = JSON.stringify({
        shouldAct: true,
        intent,
        action: '  Draft follow-up note  ',
        evidenceRefs: ['opp:1', 'sig:2'],
        thought: '  Preparing next step  ',
      });
      const result = parseSteeringDecision(raw);
      expect(result).toEqual({
        ok: true,
        value: {
          shouldAct: true,
          intent,
          action: 'Draft follow-up note',
          evidenceRefs: ['opp:1', 'sig:2'],
          thought: 'Preparing next step',
        },
      });
    }
  });

  it('rejects markdown fences, surrounding prose, empty strings, arrays, and primitives', () => {
    const badInputs = [
      '',
      '   ',
      '```json\n{"shouldAct":false,"action":null}\n```',
      'Result: {"shouldAct":false,"action":null}',
      '[]',
      '"hello"',
      'null',
      '42',
    ];
    for (const input of badInputs) {
      const result = parseSteeringDecision(input);
      expect(result.ok).toBe(false);
    }
  });

  it('rejects forbidden fields on shouldAct=false', () => {
    expect(validateSteeringDecision({ shouldAct: false, action: null, intent: 'prepare' }).ok).toBe(false);
    expect(validateSteeringDecision({ shouldAct: false, action: null, evidenceRefs: ['opp:1'] }).ok).toBe(false);
    expect(validateSteeringDecision({ shouldAct: false, action: null, thought: 'Quiet' }).ok).toBe(false);
    expect(validateSteeringDecision({ shouldAct: false, action: 'do something' }).ok).toBe(false);
  });

  it('rejects invalid intent, extra keys, oversized action/thought, and explicit undefined thought', () => {
    expect(
      validateSteeringDecision({ shouldAct: true, intent: 'delegate', action: 'ok', evidenceRefs: ['opp:1'] }).ok,
    ).toBe(false);
    expect(
      validateSteeringDecision({
        shouldAct: true,
        intent: 'act',
        action: 'ok',
        evidenceRefs: ['opp:1'],
        extra: true,
      }).ok,
    ).toBe(false);
    expect(
      validateSteeringDecision({
        shouldAct: true,
        intent: 'act',
        action: 'a'.repeat(WAKE_DECISION_MAX_ACTION_CHARS + 1),
        evidenceRefs: ['opp:1'],
      }).ok,
    ).toBe(false);
    expect(
      validateSteeringDecision({
        shouldAct: true,
        intent: 'act',
        action: 'ok',
        evidenceRefs: ['opp:1'],
        thought: 't'.repeat(WAKE_DECISION_MAX_THOUGHT_CHARS + 1),
      }).ok,
    ).toBe(false);
    expect(
      validateSteeringDecision({
        shouldAct: true,
        intent: 'act',
        action: 'ok',
        evidenceRefs: ['opp:1'],
        thought: undefined,
      }).ok,
    ).toBe(false);
  });

  it('rejects missing, empty, oversized, duplicate, whitespace, or control-char evidenceRefs without echoing values', () => {
    const secret = 'SECRET_TOKEN_SHOULD_NOT_ECHO';
    const cases: unknown[] = [
      undefined,
      'opp:1',
      [],
      Array.from({ length: STEERING_DECISION_MAX_EVIDENCE_REFS + 1 }, (_, i) => `id:${i}`),
      ['opp:1', 'opp:1'],
      [''],
      [`${secret} with space`],
      [`${secret}\nline2`],
      ['x'.repeat(257)],
    ];
    for (const refs of cases) {
      const result = validateSteeringDecision({
        shouldAct: true,
        intent: 'prepare',
        action: 'Prepare summary',
        evidenceRefs: refs,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).not.toContain(secret);
      }
    }
  });
});

describe('validateSteeringDecisionAgainstContext / decodeSteeringDecision', () => {
  it('allows no-op even when evidence is expired or authority has shifted', () => {
    const result = decodeSteeringDecision(
      '{"shouldAct":false,"action":null}',
      makeContext({
        packetSessionGeneration: 'gen:stale',
        evidence: [makeEntry({ expiresAt: PAST })],
      }),
    );
    expect(result).toEqual({ ok: true, value: { shouldAct: false, action: null } });
  });

  it('rejects unknown evidenceRefs', () => {
    const result = decodeSteeringDecision(
      JSON.stringify({
        shouldAct: true,
        intent: 'prepare',
        action: 'Review brief',
        evidenceRefs: ['opp:unknown'],
      }),
      makeContext(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('Unknown evidence reference');
      expect(result.error).not.toContain('opp:unknown');
    }
  });

  it('rejects packet and entry authority mismatches', () => {
    const validPositive = JSON.stringify({
      shouldAct: true,
      intent: 'act',
      action: 'Prepare draft',
      evidenceRefs: ['opp:1'],
    });

    expect(decodeSteeringDecision(validPositive, makeContext({ packetSessionGeneration: 'gen:old' })).ok).toBe(false);
    expect(decodeSteeringDecision(validPositive, makeContext({ packetAuthorityFingerprint: 'auth:fp:old' })).ok).toBe(
      false,
    );
    expect(decodeSteeringDecision(validPositive, makeContext({ packetPartitionKey: 'part:other' })).ok).toBe(false);
    expect(decodeSteeringDecision(validPositive, makeContext({ packetLane: 'organizational' })).ok).toBe(false);
    expect(
      decodeSteeringDecision(
        validPositive,
        makeContext({ evidence: [makeEntry({ authorityFingerprint: 'auth:fp:stale' })] }),
      ).ok,
    ).toBe(false);
    expect(
      decodeSteeringDecision(validPositive, makeContext({ evidence: [makeEntry({ partitionKey: 'part:other' })] })).ok,
    ).toBe(false);
    expect(
      decodeSteeringDecision(validPositive, makeContext({ evidence: [makeEntry({ lane: 'organizational' })] })).ok,
    ).toBe(false);
  });

  it('rejects private audience in organizational lane and mixed audiences across cited refs', () => {
    const orgPrivateLeak = decodeSteeringDecision(
      JSON.stringify({
        shouldAct: true,
        intent: 'prepare',
        action: 'Summarize note',
        evidenceRefs: ['opp:1'],
      }),
      makeContext({
        lane: 'organizational',
        packetLane: 'organizational',
        partitionKey: 'part:org:1',
        packetPartitionKey: 'part:org:1',
        evidence: [
          makeEntry({
            lane: 'organizational',
            partitionKey: 'part:org:1',
            audience: { scope: 'personal-in-space', partitionKey: 'part:org:1' },
          }),
        ],
      }),
    );
    expect(orgPrivateLeak.ok).toBe(false);

    const mixedAudience = decodeSteeringDecision(
      JSON.stringify({
        shouldAct: true,
        intent: 'prepare',
        action: 'Correlate notes',
        evidenceRefs: ['opp:1', 'sig:2'],
      }),
      makeContext({
        evidence: [
          makeEntry({ id: 'opp:1', audience: { scope: 'personal', partitionKey: 'part:personal:1' } }),
          makeEntry({
            id: 'sig:2',
            kind: 'signal',
            audience: { scope: 'workspace', partitionKey: 'part:personal:1', workspaceId: 'ws:1' },
          }),
        ],
      }),
    );
    expect(mixedAudience.ok).toBe(false);
    if (!mixedAudience.ok) {
      expect(mixedAudience.error).toContain('mix incompatible audiences');
    }
  });

  it('rejects expired evidence and expired provenance validity', () => {
    const raw = JSON.stringify({
      shouldAct: true,
      intent: 'act',
      action: 'Act now',
      evidenceRefs: ['opp:1'],
    });
    expect(decodeSteeringDecision(raw, makeContext({ evidence: [makeEntry({ expiresAt: PAST })] })).ok).toBe(false);
    expect(decodeSteeringDecision(raw, makeContext({ evidence: [makeEntry({ validUntil: PAST })] })).ok).toBe(false);
    expect(decodeSteeringDecision(raw, makeContext({ evidence: [makeEntry({ expiresAt: 'not-a-date' })] })).ok).toBe(
      false,
    );
  });

  it('rejects empty destination intersection', () => {
    const result = decodeSteeringDecision(
      JSON.stringify({
        shouldAct: true,
        intent: 'prepare',
        action: 'Prepare update',
        evidenceRefs: ['opp:1'],
      }),
      makeContext({
        permittedDestinations: ['session:main'],
        evidence: [makeEntry({ permittedDestinations: ['panel:other'] })],
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('destination intersection');
    }
  });

  it('rejects unsupported coordination and accepts explicitly supported coordination', () => {
    const decision = {
      shouldAct: true as const,
      intent: 'coordinate' as const,
      action: 'Request status update',
      evidenceRefs: ['opp:1'],
    };

    // Omitted targets & flag -> fail closed
    expect(validateSteeringDecisionAgainstContext(decision, makeContext()).ok).toBe(false);
    // Explicitly disabled
    expect(validateSteeringDecisionAgainstContext(decision, makeContext({ supportsCoordination: false })).ok).toBe(
      false,
    );
    // Empty target list
    expect(validateSteeringDecisionAgainstContext(decision, makeContext({ coordinationTargets: [] })).ok).toBe(false);
    // Cited evidence forbids coordination
    expect(
      validateSteeringDecisionAgainstContext(
        decision,
        makeContext({
          supportsCoordination: true,
          coordinationTargets: ['seat:ops'],
          evidence: [makeEntry({ supportsCoordination: false })],
        }),
      ).ok,
    ).toBe(false);
    // Explicitly enabled with supported target
    expect(
      validateSteeringDecisionAgainstContext(
        decision,
        makeContext({
          coordinationTargets: ['seat:ops'],
          evidence: [makeEntry({ supportsCoordination: true })],
        }),
      ),
    ).toEqual({ ok: true, value: decision });
  });
});

it('strictly bounds checkpoint notes in both decision formats without echoing unsafe input', () => {
  for (const validate of [validateWakeDecision, validateSteeringDecision]) {
    for (const checkpoint of [
      null,
      {},
      { cursor: 12 },
      { findings: ['text'] },
      { rationale: ' ' },
      { investigated: 'x'.repeat(201) },
      { findings: 'Bearer privateValue' },
      { nextChecks: 'user: privateValue' },
      { unresolved: 'sk-privateValue' },
      { rationale: 'line\nprivateValue' },
    ]) {
      const result = validate({ shouldAct: false, action: null, checkpoint });
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain('privateValue');
    }
  }
});
