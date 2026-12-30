import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { describe, expect, it } from 'vitest';

import migrations, { models } from '../../../generated/migrations';
const [migration] = migrations;
import {
  OPPORTUNITY_EVIDENCE_PREVIEW_MAX_BYTES,
  deriveOpportunityItemRevision,
} from '../../../src/schemas/wakeOpportunity';
import {
  createInMemoryWakeOpportunityFeedbackStore,
  createWakeOpportunityFeedbackService,
} from '../../../src/services/wakeOpportunityFeedback';
import { bindWakeOpportunityStore } from '../../../src/services/wakeOpportunityStore';

const OWNER = { workspaceId: 'ws-1', sessionId: 'sess-1' };
const PRINCIPAL = 'user:alice';
const OTHER_PRINCIPAL = 'user:bob';
const ASSISTANT = 'assistant:main';

describe('wakeOpportunityFeedback service', () => {
  it('tracks the full exact-item lifecycle and never expands permissions or org direction', async () => {
    const store = createInMemoryWakeOpportunityFeedbackStore();
    const service = createWakeOpportunityFeedbackService({
      store,
      resolveOpportunity: async (_owner, itemId) =>
        itemId === 'opp-1'
          ? {
              itemId: 'opp-1',
              ownerPrincipal: PRINCIPAL,
              itemRevision: 'rev:1',
              evidenceRevision: 'ev-1',
              status: 'eligible',
              expiresAt: 10_000,
            }
          : undefined,
      generateId: () => 'fb-1',
    });

    const submitted = await service.submit({
      owner: OWNER,
      requestId: 'req-1',
      itemId: 'opp-1',
      itemRevision: 'rev:1',
      evidenceRevision: 'ev-1',
      verifiedOwner: PRINCIPAL,
      assistant: ASSISTANT,
      note: 'Narrow this to the billing section.',
      now: 1_000,
    });
    expect(submitted.status).toBe('submitted');
    if (submitted.status !== 'submitted') return;
    expect(submitted.record.expandsPermissions).toBe(false);
    expect(submitted.record.altersOrgDirection).toBe(false);
    expect(submitted.record.history).toHaveLength(1);

    // Idempotent replay with same requestId and binding
    const replayed = await service.submit({
      owner: OWNER,
      requestId: 'req-1',
      itemId: 'opp-1',
      itemRevision: 'rev:1',
      evidenceRevision: 'ev-1',
      verifiedOwner: PRINCIPAL,
      assistant: ASSISTANT,
      note: 'Narrow this to the billing section.',
      now: 1_001,
    });
    expect(replayed.status).toBe('replayed');

    // Conflicting replay with same requestId and different note
    const conflict = await service.submit({
      owner: OWNER,
      requestId: 'req-1',
      itemId: 'opp-1',
      itemRevision: 'rev:1',
      evidenceRevision: 'ev-1',
      verifiedOwner: PRINCIPAL,
      assistant: ASSISTANT,
      note: 'Different note',
      now: 1_002,
    });
    expect(conflict.status).toBe('idempotency_conflict');

    // Unresolved surfaces submitted item
    expect(await service.listUnresolved(OWNER, PRINCIPAL)).toHaveLength(1);

    const ack = await service.transition({
      owner: OWNER,
      feedbackId: 'fb-1',
      expectedState: 'submitted',
      nextState: 'acknowledged',
      callerPrincipal: PRINCIPAL,
      actor: ASSISTANT,
      now: 1_100,
    });
    expect(ack.status).toBe('transitioned');

    const clar = await service.transition({
      owner: OWNER,
      feedbackId: 'fb-1',
      expectedState: 'acknowledged',
      nextState: 'clarification-needed',
      callerPrincipal: PRINCIPAL,
      actor: ASSISTANT,
      now: 1_200,
      reason: 'Confirm whether Q3 or Q4 billing.',
    });
    expect(clar.status).toBe('transitioned');

    const addressed = await service.transition({
      owner: OWNER,
      feedbackId: 'fb-1',
      expectedState: 'clarification-needed',
      nextState: 'addressed',
      callerPrincipal: PRINCIPAL,
      actor: ASSISTANT,
      now: 1_300,
      reason: 'Updated to Q4 billing only.',
    });
    expect(addressed.status).toBe('transitioned');

    // Still unresolved until verified
    expect(await service.listUnresolved(OWNER, PRINCIPAL)).toHaveLength(1);

    const verified = await service.transition({
      owner: OWNER,
      feedbackId: 'fb-1',
      expectedState: 'addressed',
      nextState: 'verified',
      callerPrincipal: PRINCIPAL,
      actor: PRINCIPAL,
      now: 1_400,
    });
    expect(verified.status).toBe('transitioned');
    if (verified.status === 'transitioned') {
      expect(verified.record.state).toBe('verified');
      expect(verified.record.history).toHaveLength(5);
    }

    // Verified is terminal and no longer unresolved
    expect(await service.listUnresolved(OWNER, PRINCIPAL)).toHaveLength(0);
    const invalid = await service.transition({
      owner: OWNER,
      feedbackId: 'fb-1',
      expectedState: 'verified',
      nextState: 'acknowledged',
      callerPrincipal: PRINCIPAL,
      actor: PRINCIPAL,
      now: 1_500,
    });
    expect(invalid.status).toBe('invalid_transition');

    // Session purge clears feedback records
    await store.purgeSession(OWNER.sessionId);
    expect(await service.get(OWNER, 'fb-1', PRINCIPAL)).toEqual({ status: 'not_found' });
  });

  it('rejects cross-owner callers and stale item/evidence revisions', async () => {
    const service = createWakeOpportunityFeedbackService({
      resolveOpportunity: async () => ({
        itemId: 'opp-1',
        ownerPrincipal: PRINCIPAL,
        itemRevision: 'rev:current',
        evidenceRevision: 'ev-current',
        status: 'eligible',
        expiresAt: 10_000,
      }),
      generateId: () => 'fb-1',
    });

    const wrongOwner = await service.submit({
      owner: OWNER,
      requestId: 'req-owner',
      itemId: 'opp-1',
      itemRevision: 'rev:current',
      evidenceRevision: 'ev-current',
      verifiedOwner: OTHER_PRINCIPAL,
      assistant: ASSISTANT,
      note: 'Unauthorized feedback',
      now: 1_000,
    });
    expect(wrongOwner.status).toBe('forbidden_owner');

    const stale = await service.submit({
      owner: OWNER,
      requestId: 'req-stale',
      itemId: 'opp-1',
      itemRevision: 'rev:old',
      evidenceRevision: 'ev-current',
      verifiedOwner: PRINCIPAL,
      assistant: ASSISTANT,
      note: 'Stale feedback',
      now: 1_000,
    });
    expect(stale.status).toBe('stale_revision');

    const created = await service.submit({
      owner: OWNER,
      requestId: 'req-ok',
      itemId: 'opp-1',
      itemRevision: 'rev:current',
      evidenceRevision: 'ev-current',
      verifiedOwner: PRINCIPAL,
      assistant: ASSISTANT,
      note: 'Valid feedback',
      now: 1_000,
    });
    expect(created.status).toBe('submitted');

    expect(await service.get(OWNER, 'fb-1', OTHER_PRINCIPAL)).toEqual({ status: 'forbidden_owner' });
    expect(await service.listForItem(OWNER, 'opp-1', OTHER_PRINCIPAL)).toEqual({ status: 'forbidden_owner' });
    expect(
      await service.transition({
        owner: OWNER,
        feedbackId: 'fb-1',
        expectedState: 'submitted',
        nextState: 'acknowledged',
        callerPrincipal: OTHER_PRINCIPAL,
        actor: OTHER_PRINCIPAL,
        now: 1_100,
      }),
    ).toEqual({ status: 'forbidden_owner' });
  });
});

describe('wakeOpportunityStore projection and evidence preview', () => {
  it('projects owner-authorized proactive cards and enforces revision-pinned 64 KiB evidence preview', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'po-wake-phase5-'));
    const db = await createTestPoDb(join(dir, 'wake.db'));
    try {
      const namespace = db.namespace(migration.prefix, { ownerPackage: '@agimon-ai/po-wake' });
      await namespace.migrate(migration.migrations, models);
      const store = bindWakeOpportunityStore(scopedNamespace(namespace));

      const registered = await store.register({
        owner: OWNER,
        itemId: 'opp-card-1',
        ownerPrincipal: PRINCIPAL,
        partitionKey: 'personal:alice',
        opportunityKey: 'opp-key-1',
        evidenceRevision: 'ev-1',
        eligibleAt: 1_000,
        expiresAt: 10_000,
      });
      const itemRevision = deriveOpportunityItemRevision(registered.record);

      // Cross-owner denied
      const forbiddenCard = await store.projectCard({
        owner: OWNER,
        itemId: 'opp-card-1',
        callerPrincipal: OTHER_PRINCIPAL,
        recommendation: 'Review release checklist.',
        timingRationale: 'Release window opens soon.',
        now: 2_000,
      });
      expect(forbiddenCard.status).toBe('forbidden_owner');

      // Authorized card returns attention=false and active disposition
      const cardRes = await store.projectCard({
        owner: OWNER,
        itemId: 'opp-card-1',
        callerPrincipal: PRINCIPAL,
        recommendation: 'Review release checklist.',
        timingRationale: 'Release window opens soon.',
        sourceBadges: ['git', 'tasks'],
        now: 2_000,
      });
      expect(cardRes.status).toBe('ok');
      if (cardRes.status === 'ok') {
        expect(cardRes.card.attention).toBe(false);
        expect(cardRes.card.category).toBe('proactive_opportunity');
        expect(cardRes.card.itemRevision).toBe(itemRevision);
        expect(cardRes.card.disposition.state).toBe('active');
      }

      // Evidence preview: cross-owner denied
      expect(
        await store.inspectEvidence({
          owner: OWNER,
          itemId: 'opp-card-1',
          callerPrincipal: OTHER_PRINCIPAL,
          expectedItemRevision: itemRevision,
          expectedEvidenceRevision: 'ev-1',
          now: 2_000,
          readSnapshot: async () => undefined,
        }),
      ).toEqual({ status: 'forbidden_owner' });

      // Evidence preview: stale revision rejected
      expect(
        await store.inspectEvidence({
          owner: OWNER,
          itemId: 'opp-card-1',
          callerPrincipal: PRINCIPAL,
          expectedItemRevision: 'rev:stale',
          expectedEvidenceRevision: 'ev-1',
          now: 2_000,
          readSnapshot: async () => undefined,
        }),
      ).toEqual({ status: 'stale_revision', reason: 'superseded' });

      // Evidence preview: withdrawn snapshot returns explicit unavailable state
      expect(
        await store.inspectEvidence({
          owner: OWNER,
          itemId: 'opp-card-1',
          callerPrincipal: PRINCIPAL,
          expectedItemRevision: itemRevision,
          expectedEvidenceRevision: 'ev-1',
          now: 2_000,
          readSnapshot: async () => ({ bytes: new Uint8Array([1, 2, 3]), withdrawn: true }),
        }),
      ).toEqual({ status: 'unavailable', reason: 'withdrawn' });

      // Evidence preview: integrity mismatch rejected
      expect(
        await store.inspectEvidence({
          owner: OWNER,
          itemId: 'opp-card-1',
          callerPrincipal: PRINCIPAL,
          expectedItemRevision: itemRevision,
          expectedEvidenceRevision: 'ev-1',
          now: 2_000,
          expectedSha256: 'expected-hash',
          readSnapshot: async () => ({ bytes: new Uint8Array([1, 2, 3]), sha256: 'actual-hash' }),
        }),
      ).toEqual({ status: 'unavailable', reason: 'integrity_mismatch' });

      // Evidence preview: valid snapshot truncated strictly at 64 KiB
      const bigBytes = new Uint8Array(OPPORTUNITY_EVIDENCE_PREVIEW_MAX_BYTES + 250);
      bigBytes.fill(0x42);
      const okEvidence = await store.inspectEvidence({
        owner: OWNER,
        itemId: 'opp-card-1',
        callerPrincipal: PRINCIPAL,
        expectedItemRevision: itemRevision,
        expectedEvidenceRevision: 'ev-1',
        now: 2_000,
        expectedSha256: 'sha-ok',
        readSnapshot: async () => ({ bytes: bigBytes, mimeType: 'text/plain', sha256: 'sha-ok' }),
      });
      expect(okEvidence.status).toBe('available');
      if (okEvidence.status === 'available') {
        expect(okEvidence.preview.truncated).toBe(true);
        expect(okEvidence.preview.content.length).toBe(OPPORTUNITY_EVIDENCE_PREVIEW_MAX_BYTES);
        expect(okEvidence.sha256).toBe('sha-ok');
      }

      // Snooze updates card disposition state
      await store.snooze({
        owner: OWNER,
        ownerPrincipal: PRINCIPAL,
        itemId: 'opp-card-1',
        expectedRevision: 'ev-1',
        until: 5_000,
        requestId: 'disp-snooze-1',
        now: 2_500,
      });
      const snoozedCard = await store.projectCard({
        owner: OWNER,
        itemId: 'opp-card-1',
        callerPrincipal: PRINCIPAL,
        recommendation: 'Review release checklist.',
        timingRationale: 'Release window opens soon.',
        now: 3_000,
      });
      expect(snoozedCard.status).toBe('ok');
      if (snoozedCard.status === 'ok') {
        expect(snoozedCard.card.disposition).toEqual({ state: 'snoozed', untilAt: 5_000 });
      }

      // Expiry updates both card and evidence preview
      const expiredCard = await store.projectCard({
        owner: OWNER,
        itemId: 'opp-card-1',
        callerPrincipal: PRINCIPAL,
        recommendation: 'Review release checklist.',
        timingRationale: 'Release window opens soon.',
        now: 10_000,
      });
      expect(expiredCard.status).toBe('ok');
      if (expiredCard.status === 'ok') {
        expect(expiredCard.card.disposition.state).toBe('expired');
      }
      expect(
        await store.inspectEvidence({
          owner: OWNER,
          itemId: 'opp-card-1',
          callerPrincipal: PRINCIPAL,
          expectedItemRevision: itemRevision,
          expectedEvidenceRevision: 'ev-1',
          now: 10_000,
          readSnapshot: async () => ({ bytes: new Uint8Array([1]) }),
        }),
      ).toEqual({ status: 'expired', reason: 'expired' });
    } finally {
      await db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
