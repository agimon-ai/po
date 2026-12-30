import { describe, expect, it } from 'vitest';

import {
  WAKE_INITIATIVE_OPPORTUNITY_REF_VERSION,
  buildWakeInitiativeDetailsWithOpportunity,
  validateWakeInitiativeDetails,
  validateWakeInitiativeDetailsWithOpportunity,
} from '../../../src/schemas/wakeDecision';
import {
  OPPORTUNITY_CARD_CATEGORY,
  OPPORTUNITY_EVIDENCE_PREVIEW_MAX_BYTES,
  OPPORTUNITY_FEEDBACK_STATES,
  OPPORTUNITY_MAX_EVIDENCE_LINKS,
  OPPORTUNITY_MAX_SOURCE_BADGES,
  buildWakeOpportunityCard,
  canTransitionFeedbackState,
  decodeOpportunityEvidencePreview,
  deriveOpportunityItemRevision,
  isOpportunityFeedbackState,
  isTerminalFeedbackState,
  validateFeedbackSubmission,
  validateWakeOpportunityCard,
} from '../../../src/schemas/wakeOpportunity';

describe('wakeOpportunity schema', () => {
  it('builds a concise proactive card with attention=false and deduplicated badges', () => {
    const built = buildWakeOpportunityCard({
      itemId: 'opp-1',
      itemRevision: 'rev:e1:eligible:100:none',
      evidenceRevision: 'e1',
      recommendation: 'Prepare the quarterly review summary.',
      timingRationale: 'Meeting starts in 45 minutes.',
      sourceBadges: ['calendar', 'tasks', 'calendar'],
      evidenceLinks: [
        {
          evidenceId: 'ev-1',
          label: 'Agenda snapshot',
          evidenceRevision: 'e1',
          availability: 'available',
          sha256: 'abc123',
          sizeBytes: 128,
        },
      ],
      disposition: { state: 'active' },
      expiresAt: 200,
      openFeedbackCount: 1,
    });

    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.value.category).toBe(OPPORTUNITY_CARD_CATEGORY);
    expect(built.value.attention).toBe(false);
    expect(built.value.sourceBadges).toEqual(['calendar', 'tasks']);
    expect(built.value.openFeedbackCount).toBe(1);
  });

  it('rejects forged attention=true, extra keys, and exceeded badge/link bounds', () => {
    const forged = validateWakeOpportunityCard({
      version: 1,
      category: 'proactive_opportunity',
      attention: true,
      itemId: 'opp-1',
      itemRevision: 'rev:1',
      evidenceRevision: 'e1',
      recommendation: 'Do something',
      timingRationale: 'Now',
      sourceBadges: [],
      evidenceLinks: [],
      disposition: { state: 'active' },
      expiresAt: null,
    });
    expect(forged.ok).toBe(false);

    const extra = validateWakeOpportunityCard({
      version: 1,
      category: 'proactive_opportunity',
      attention: false,
      itemId: 'opp-1',
      itemRevision: 'rev:1',
      evidenceRevision: 'e1',
      recommendation: 'Do something',
      timingRationale: 'Now',
      sourceBadges: [],
      evidenceLinks: [],
      disposition: { state: 'active' },
      expiresAt: null,
      rawPrompt: 'secret',
    });
    expect(extra.ok).toBe(false);

    const tooManyBadges = buildWakeOpportunityCard({
      itemId: 'opp-1',
      itemRevision: 'rev:1',
      evidenceRevision: 'e1',
      recommendation: 'Do something',
      timingRationale: 'Now',
      sourceBadges: Array.from({ length: OPPORTUNITY_MAX_SOURCE_BADGES + 1 }, (_, i) => `src-${i}`),
      disposition: { state: 'active' },
      expiresAt: null,
    });
    expect(tooManyBadges.ok).toBe(false);

    const tooManyLinks = buildWakeOpportunityCard({
      itemId: 'opp-1',
      itemRevision: 'rev:1',
      evidenceRevision: 'e1',
      recommendation: 'Do something',
      timingRationale: 'Now',
      evidenceLinks: Array.from({ length: OPPORTUNITY_MAX_EVIDENCE_LINKS + 1 }, (_, i) => ({
        evidenceId: `ev-${i}`,
        label: `Evidence ${i}`,
        evidenceRevision: 'e1',
        availability: 'available' as const,
      })),
      disposition: { state: 'active' },
      expiresAt: null,
    });
    expect(tooManyLinks.ok).toBe(false);
  });

  it('caps decoded evidence previews strictly at 64 KiB and handles binary/utf8', () => {
    const oversized = new Uint8Array(OPPORTUNITY_EVIDENCE_PREVIEW_MAX_BYTES + 100);
    oversized.fill(0x41); // 'A'

    const preview = decodeOpportunityEvidencePreview(oversized, {
      mimeType: 'text/plain',
      maxBytes: OPPORTUNITY_EVIDENCE_PREVIEW_MAX_BYTES * 2,
    });
    expect(preview.encoding).toBe('utf8');
    expect(preview.truncated).toBe(true);
    expect(preview.sizeBytes).toBe(oversized.byteLength);
    expect(preview.content.length).toBe(OPPORTUNITY_EVIDENCE_PREVIEW_MAX_BYTES);

    const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0xfd]);
    const binPreview = decodeOpportunityEvidencePreview(invalidUtf8, { mimeType: 'text/plain' });
    expect(binPreview.encoding).toBe('base64');
    expect(binPreview.truncated).toBe(false);
    expect(binPreview.content.length).toBeGreaterThan(0);
  });

  it('derives deterministic item revisions that change with status, evidence, expiry, or updatedAt', () => {
    const base = deriveOpportunityItemRevision({
      itemId: 'opp-1',
      evidenceRevision: 'ev-1',
      status: 'eligible',
      updatedAt: 100,
      expiresAt: 200,
    });
    const same = deriveOpportunityItemRevision({
      itemId: 'opp-1',
      evidenceRevision: 'ev-1',
      status: 'eligible',
      updatedAt: 100,
      expiresAt: 200,
    });
    const changed = deriveOpportunityItemRevision({
      itemId: 'opp-1',
      evidenceRevision: 'ev-2',
      status: 'eligible',
      updatedAt: 100,
      expiresAt: 200,
    });
    expect(base).toBe(same);
    expect(base).not.toBe(changed);
  });

  it('enforces the exact-item feedback state machine', () => {
    for (const state of OPPORTUNITY_FEEDBACK_STATES) {
      expect(isOpportunityFeedbackState(state)).toBe(true);
    }
    expect(isOpportunityFeedbackState('unknown')).toBe(false);

    expect(canTransitionFeedbackState('submitted', 'acknowledged')).toBe(true);
    expect(canTransitionFeedbackState('submitted', 'verified')).toBe(false);
    expect(canTransitionFeedbackState('acknowledged', 'addressed')).toBe(true);
    expect(canTransitionFeedbackState('addressed', 'verified')).toBe(true);
    expect(canTransitionFeedbackState('submitted', 'clarification-needed')).toBe(true);
    expect(canTransitionFeedbackState('clarification-needed', 'addressed')).toBe(true);
    expect(canTransitionFeedbackState('acknowledged', 'unable-to-address')).toBe(true);

    expect(isTerminalFeedbackState('verified')).toBe(true);
    expect(isTerminalFeedbackState('unable-to-address')).toBe(true);
    expect(canTransitionFeedbackState('verified', 'submitted')).toBe(false);
    expect(canTransitionFeedbackState('unable-to-address', 'acknowledged')).toBe(false);
  });

  it('validates feedback submissions strictly without echoing untrusted values', () => {
    const ok = validateFeedbackSubmission({
      requestId: 'req-1',
      itemId: 'opp-1',
      itemRevision: 'rev:1',
      evidenceRevision: 'ev-1',
      verifiedOwner: 'user:alice',
      assistant: 'assistant:main',
      note: '  Please focus on section 2.  ',
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.value.note).toBe('Please focus on section 2.');

    const bad = validateFeedbackSubmission({
      requestId: '   ',
      itemId: 'opp-1',
      itemRevision: 'rev:1',
      evidenceRevision: 'ev-1',
      verifiedOwner: 'user:alice',
      assistant: 'assistant:main',
      note: 'note',
    });
    expect(bad.ok).toBe(false);
  });

  it('preserves v1 wakeDecision initiative compatibility while supporting additive v2 opportunity refs', () => {
    const v1 = { kind: 'wake' as const, slot: 'self' as const, origin: 'model' as const, thought: 'Checking in.' };
    expect(validateWakeInitiativeDetails(v1).ok).toBe(true);
    expect(validateWakeInitiativeDetailsWithOpportunity(v1).ok).toBe(true);

    const v2 = buildWakeInitiativeDetailsWithOpportunity(
      'self',
      { shouldAct: true, action: 'Review agenda', thought: 'Checking in.' },
      'model',
      {
        version: WAKE_INITIATIVE_OPPORTUNITY_REF_VERSION,
        itemId: 'opp-1',
        itemRevision: 'rev:1',
        evidenceRevision: 'ev-1',
      },
    );
    expect(validateWakeInitiativeDetailsWithOpportunity(v2)).toEqual({ ok: true, value: v2 });

    // v1 strict validator rejects additive opportunity field as expected for older readers
    expect(validateWakeInitiativeDetails(v2).ok).toBe(false);

    // v2 rejects bad version or extra keys
    expect(
      validateWakeInitiativeDetailsWithOpportunity({
        ...v2,
        opportunity: { ...v2.opportunity, version: 2 },
      }).ok,
    ).toBe(false);
    expect(
      validateWakeInitiativeDetailsWithOpportunity({
        ...v2,
        opportunity: { ...v2.opportunity, extra: true },
      }).ok,
    ).toBe(false);
  });
});
