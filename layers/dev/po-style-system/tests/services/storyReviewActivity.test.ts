import path from 'node:path';

import {
  REVIEW_RUNAWAY_CAP,
  type PoReviewActivityService,
  type ReviewerRegistration,
  type ReviewRoundTicket,
} from '@agimon-ai/po-core/review';
import { describe, expect, it, vi } from 'vitest';

import { createStoryReview } from '../../src/services/storyReview';
import {
  buildStoryReviewerSnapshot,
  createStoryReviewerRegistration,
  mapStoryReviewFinding,
  STORY_REVIEWER_ID,
  STORY_REVIEWER_LABEL,
  storyFindingFingerprint,
} from '../../src/services/storyReview/activity';
import type { StoryPolicy, StoryReview } from '../../src/services/storyReview/type';
import type { StoryReviewContext } from '../../src/services/storyReviewContext/type';
import { createStoryReviewLimiter } from '../../src/services/storyReviewLimiter';
import { createStoryReviewRubric } from '../../src/services/storyReviewRubric';
import { createStoryReviewState } from '../../src/services/storyReviewState';
import { fixture } from './storyReviewFixture';

function makeRow(base: Awaited<ReturnType<typeof fixture>>, overrides: Partial<StoryReview> = {}): StoryReview {
  return {
    reviewId: 'review-1',
    artifactId: 'artifact-1',
    revision: 1,
    capturedAt: 1000,
    provenance: base.review.provenance,
    models: ['vision/one'],
    status: 'completed',
    attempts: [],
    findings: [
      {
        findingId: 'f-1',
        ruleId: 'story.layout-overlap-clipping',
        frameId: 'rest',
        message: 'Button label clips on narrow viewport',
        severity: 'warn',
        phase: 'after',
      },
    ],
    evaluations: [],
    humanApproval: 'not-granted',
    dispositions: [],
    ...overrides,
  };
}

/** Minimal contract-compliant activity harness to verify escalateAfter 'never' and runaway cap semantics. */
function createActivityHarness(cap = REVIEW_RUNAWAY_CAP) {
  const registrations = new Map<string, ReviewerRegistration>();
  const unsubscribes = new Map<string, () => void>();
  const accepted = new Set<string>();
  const pending = new Map<string, { reviewerId: string; fingerprints: readonly string[] }>();
  const roundsByFinding = new Map<string, number>();
  let automatic = 0;
  let notifications = 0;
  let seq = 0;

  const service: PoReviewActivityService = {
    register(registration) {
      registrations.set(registration.id, registration);
      unsubscribes.set(
        registration.id,
        registration.subscribe(() => {
          notifications++;
        }),
      );
      return {
        dispose() {
          unsubscribes.get(registration.id)?.();
          unsubscribes.delete(registration.id);
          if (registrations.get(registration.id) === registration) registrations.delete(registration.id);
        },
      };
    },
    async beginRound(reviewerId, fingerprints): Promise<ReviewRoundTicket> {
      const registration = registrations.get(reviewerId);
      const limit = registration?.escalateAfter ?? 'never';
      const candidates = [...new Set(fingerprints)].filter((fp) => !accepted.has(fp));
      const escalate =
        typeof limit === 'number' ? candidates.filter((fp) => (roundsByFinding.get(fp) ?? 0) >= limit) : [];
      const deliver = candidates.filter((fp) => !escalate.includes(fp));
      if (deliver.length === 0) return { deliver: [], escalate, capped: false };
      if (automatic + pending.size >= cap) return { deliver: [], escalate, capped: true };
      const roundId = `${reviewerId}/${++seq}`;
      pending.set(roundId, { reviewerId, fingerprints: deliver });
      return { roundId, deliver, escalate, capped: false };
    },
    async delivered(roundId) {
      const round = pending.get(roundId);
      if (!round) return;
      pending.delete(roundId);
      automatic++;
      for (const fp of round.fingerprints) {
        roundsByFinding.set(fp, (roundsByFinding.get(fp) ?? 0) + 1);
      }
    },
    async released(roundId) {
      pending.delete(roundId);
    },
    async openEscalation() {
      return 'esc';
    },
    async resolve() {},
    async view() {
      const reviewers = [];
      for (const registration of registrations.values()) {
        const snapshot = await registration.snapshot();
        reviewers.push({
          ...snapshot,
          label: registration.label,
          escalateAfter: registration.escalateAfter,
        });
      }
      return {
        sessionId: 'session',
        reviewers,
        escalations: [],
        accepted: [],
        totals: { handled: 0, suggestions: 0, needsYou: 0 },
        updatedAt: Date.now(),
      };
    },
  };

  return {
    service,
    accepted,
    get automatic() {
      return automatic;
    },
    get notifications() {
      return notifications;
    },
  };
}

describe('story reviewer activity adapter', () => {
  it('maps findings with advisory severity, sent-once delivery, capture evidence and stable fingerprint', async () => {
    const base = await fixture();
    const row = makeRow(base);
    const mapped = mapStoryReviewFinding(row, row.findings[0]!);

    expect(mapped).toEqual({
      fingerprint: storyFindingFingerprint(
        row.provenance.storyPath,
        row.provenance.storyExport,
        'Button label clips on narrow viewport',
      ),
      severity: 'advisory',
      delivery: 'sent-once',
      title: 'Button label clips on narrow viewport',
      ruleRef: { id: 'story.layout-overlap-clipping' },
      evidence: {
        kind: 'capture',
        reviewId: 'review-1',
        frame: 'rest',
      },
    });

    const framelessRow = makeRow(base, {
      findings: [
        {
          findingId: 'f-2',
          ruleId: 'story.brand-token-consistency',
          message: 'Uses raw hex color',
          severity: 'warn',
          phase: 'after',
        },
      ],
    });
    expect(mapStoryReviewFinding(framelessRow, framelessRow.findings[0]!).evidence).toEqual({
      kind: 'capture',
      reviewId: 'review-1',
    });
  });

  it('reports off when disabled, checking while running, and clean with latest findings per story', async () => {
    const base = await fixture();
    const older = makeRow(base, {
      reviewId: 'rev-old',
      capturedAt: 1000,
      revision: 1,
    });
    const newer = makeRow(base, {
      reviewId: 'rev-new',
      capturedAt: 2000,
      revision: 2,
      findings: [],
    });
    const otherExport = makeRow(base, {
      reviewId: 'rev-other',
      capturedAt: 1500,
      provenance: { ...base.review.provenance, storyExport: 'Secondary' },
    });
    const foreignCheckout = makeRow(base, {
      reviewId: 'rev-foreign',
      capturedAt: 3000,
      provenance: { ...base.review.provenance, checkoutRoot: '/other-checkout' },
    });

    const off = buildStoryReviewerSnapshot({
      root: base.root,
      rows: [older, otherExport],
      enabled: false,
      checking: true,
      now: 5000,
    });
    expect(off.state).toBe('off');
    expect(off.findings).toEqual([]);

    const checking = buildStoryReviewerSnapshot({
      root: base.root,
      rows: [older, newer, otherExport, foreignCheckout],
      enabled: true,
      checking: true,
      now: 5000,
    });
    expect(checking.state).toBe('checking');
    expect(checking.updatedAt).toBe(2000);

    const queuedRow = makeRow(base, { reviewId: 'rev-queued', status: 'queued', capturedAt: 2500 });
    const checkingFromRow = buildStoryReviewerSnapshot({
      root: base.root,
      rows: [queuedRow],
      enabled: true,
      checking: false,
      now: 5000,
    });
    expect(checkingFromRow.state).toBe('checking');

    const clean = buildStoryReviewerSnapshot({
      root: base.root,
      rows: [older, newer, otherExport, foreignCheckout],
      enabled: true,
      checking: false,
      now: 5000,
    });
    expect(clean.reviewerId).toBe(STORY_REVIEWER_ID);
    expect(clean.state).toBe('clean');
    // Newer clean review for Main replaces older finding; Secondary finding remains; foreign checkout ignored.
    expect(clean.findings).toHaveLength(1);
    expect(clean.findings[0]?.evidence).toEqual({ kind: 'capture', reviewId: 'rev-other', frame: 'rest' });
  });

  it('registers with escalateAfter never, notifies subscribers, never repeat-escalates, and stops at runaway cap', async () => {
    const base = await fixture();
    const row = makeRow(base);
    const listeners = new Set<() => void>();
    const rows: StoryReview[] = [row];

    const harness = createActivityHarness(REVIEW_RUNAWAY_CAP);
    const registration = createStoryReviewerRegistration({
      root: base.root,
      list: async () => rows,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      isEnabled: () => true,
      isChecking: () => false,
    });
    expect(registration.id).toBe(STORY_REVIEWER_ID);
    expect(registration.label).toBe(STORY_REVIEWER_LABEL);
    expect(registration.escalateAfter).toBe('never');

    const handle = harness.service.register(registration);
    try {
      const fp = storyFindingFingerprint(
        row.provenance.storyPath,
        row.provenance.storyExport,
        row.findings[0]!.message,
      );

      // Repeat the exact same finding up to the runaway cap: never repeat-escalates.
      for (let i = 0; i < REVIEW_RUNAWAY_CAP; i++) {
        const ticket = await harness.service.beginRound(STORY_REVIEWER_ID, [fp]);
        expect(ticket.escalate).toEqual([]);
        expect(ticket.capped).toBe(false);
        expect(ticket.deliver).toEqual([fp]);
        expect(ticket.roundId).toBeDefined();
        await harness.service.delivered(ticket.roundId!);
      }

      // Next round hits the shared runaway cap (not a repeat escalation).
      const cappedTicket = await harness.service.beginRound(STORY_REVIEWER_ID, [fp]);
      expect(cappedTicket.capped).toBe(true);
      expect(cappedTicket.escalate).toEqual([]);
      expect(cappedTicket.deliver).toEqual([]);

      // Live updates notify po-review subscribers.
      for (const listener of listeners) listener();
      expect(harness.notifications).toBe(1);
    } finally {
      handle.dispose();
    }
  });

  it('settled() sends each finding once, skips accepted findings, and stops when capped', async () => {
    const base = await fixture();
    const state = createStoryReviewState<StoryReview>({
      fs: base.files,
      path,
      sessionId: 'session',
      piAgentDirectory: base.root,
    });
    const harness = createActivityHarness(1);
    const admit = vi.fn(async (_text: string, _requestId: string) => {});
    const policy: StoryPolicy = { status: 'ready', automatic: true, models: ['vision/one'] };
    const context = {
      rubric: [],
      rubricMode: 'extend',
      storyPath: base.review.provenance.storyPath,
      storyExport: base.review.provenance.storyExport,
      renderHostPath: base.review.provenance.renderHostPath,
      checkoutRoot: base.root,
      mockup: false,
      themeVerification: 'verified',
      guidelines: [],
      fileDigests: base.review.provenance.fileDigests,
    } as unknown as StoryReviewContext;

    const engine = createStoryReview({
      root: base.root,
      state,
      signal: new AbortController().signal,
      sessionId: 'session',
      limiter: () => createStoryReviewLimiter(),
      reviewer: () => undefined,
      activity: () => harness.service,
      policy: async () => policy,
      readFrame: async () => base.png,
      context: async () => context,
      rubric: createStoryReviewRubric(),
      changed: vi.fn(),
      admit,
    });

    const acceptedRow = makeRow(base, {
      reviewId: 'rev-accepted',
      artifactId: 'art-accepted',
      digest: 'd-accepted',
      automatic: true,
      delivered: false,
      findings: [
        {
          findingId: 'fa',
          ruleId: 'story.layout-overlap-clipping',
          frameId: 'rest',
          message: 'Already accepted',
          severity: 'warn',
          phase: 'after',
        },
      ],
    });
    const firstRow = makeRow(base, {
      reviewId: 'rev-1',
      artifactId: 'art-1',
      digest: 'd-1',
      automatic: true,
      delivered: false,
    });
    const secondRow = makeRow(base, {
      reviewId: 'rev-2',
      artifactId: 'art-2',
      digest: 'd-2',
      automatic: true,
      delivered: false,
      findings: [
        {
          findingId: 'f2',
          ruleId: 'story.brand-token-consistency',
          frameId: 'rest',
          message: 'Second finding',
          severity: 'warn',
          phase: 'after',
        },
      ],
    });

    harness.accepted.add(
      storyFindingFingerprint(acceptedRow.provenance.storyPath, acceptedRow.provenance.storyExport, 'Already accepted'),
    );

    await state.put(acceptedRow);
    await state.put(firstRow);
    await state.put(secondRow);

    await engine.settled();

    // Accepted row skipped, first row delivered, second row stopped by cap of 1.
    expect(admit).toHaveBeenCalledTimes(1);
    expect(admit.mock.calls[0]?.[0]).toContain('rev-1');
    expect(harness.automatic).toBe(1);

    const stored = await state.list();
    expect(stored.find((r) => r.reviewId === 'rev-accepted')?.delivered).toBe(false);
    expect(stored.find((r) => r.reviewId === 'rev-1')?.delivered).toBe(true);
    expect(stored.find((r) => r.reviewId === 'rev-2')?.delivered).toBe(false);
  });
});
