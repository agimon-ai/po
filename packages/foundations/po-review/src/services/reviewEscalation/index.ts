import { REVIEW_ASK_SOURCE, REVIEW_NOTICE_REF_KIND, type ReviewView } from '@agimon-ai/po-core/review';

import { ExternalDecisionConflict } from '../../dataTypes/ExternalDecisionConflict';
import { externallyDecided, RUNAWAY_WHY } from '../reviewRounds';
import type { ReviewActionResult, ReviewEscalationOptions, ReviewEscalationService } from './type';

/** Custom message type for guidance: the model reads the text, the transcript shows a one-line notice. */
export const REVIEW_GUIDANCE_MESSAGE_TYPE = 'po-review/guidance';

const MAX_GUIDANCE_CHARACTERS = 4_000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && item.length > 0)
    ? (value as string[])
    : undefined;

/** Escalations that still need the person: not decided elsewhere and not already answered with guidance. */
export function openAsks(view: ReviewView): number {
  return view.escalations.filter(
    (item) => !item.externalDecision && item.guidance?.status !== 'queued' && item.guidance?.status !== 'admitted',
  ).length;
}

/**
 * Turns ledger escalations into one phone notice per batch and per-source asks on the session summary,
 * and runs the person's actions from the Review tab.
 */
export function createReviewEscalation(options: ReviewEscalationOptions): ReviewEscalationService {
  const { activity } = options;
  let chain: Promise<void> = Promise.resolve();
  let disposed = false;
  let lastAsks: number | undefined;
  const report = (error: unknown) => options.onError?.(error);
  const serial = (work: () => Promise<void>) => {
    chain = chain.then(work).catch(report);
    return chain;
  };
  const fresh = async () => {
    activity.changed();
    return activity.view();
  };
  // The cached view may lag the ledger by one debounce; actions answer with a view built now.
  const rebuild = async (): Promise<ReviewView> => {
    const view = await activity.view();
    const state = await options.ledger().read();
    const ids = new Set(state.escalations.map((item) => item.id));
    if (view.escalations.every((item) => ids.has(item.id)) && view.escalations.length === ids.size) return view;
    return fresh();
  };
  const fail = async (status: 400 | 404 | 409 | 503, error: string): Promise<ReviewActionResult> => ({
    status,
    error,
    view: await rebuild(),
  });
  const ok = async (): Promise<ReviewActionResult> => ({ status: 200, view: await fresh() });

  const sync = (view: ReviewView) =>
    serial(async () => {
      if (disposed) return;
      const asks = openAsks(view);
      if (asks !== lastAsks) {
        options.publishAsks?.(asks, REVIEW_ASK_SOURCE);
        lastAsks = asks;
      }
      if (!options.notify) return;
      const state = await options.ledger().read();
      const batch = state.escalations.filter((item) => !item.notified && !item.externalDecision);
      if (batch.length === 0) return;
      const first = batch[0]!;
      const runaway = first.kind === 'runaway';
      const title = runaway ? RUNAWAY_WHY : 'Review needs you';
      const body = runaway
        ? 'Po stopped automatic fixes. Open Review to give guidance or let Po continue.'
        : batch.length === 1
          ? 'The same problem came back after several fixes. Open Review to decide.'
          : batch.length + ' problems came back after several fixes. Open Review to decide.';
      try {
        await options.notify({
          title,
          body,
          level: 'warning',
          attention: true,
          ref: { kind: REVIEW_NOTICE_REF_KIND, id: first.id },
          localization: {
            title: { key: runaway ? 'review.notice.runawayTitle' : 'review.notice.title', fallback: title },
            body: {
              key: runaway
                ? 'review.notice.runawayBody'
                : batch.length === 1
                  ? 'review.notice.body'
                  : 'review.notice.bodyMany',
              fallback: body,
              vars: { count: String(batch.length) },
            },
          },
        });
        // Flag only after delivery, so a session without a client yet still tells the person later.
        await options.ledger().markNotified(batch.map((item) => item.id));
      } catch (error) {
        report(error);
      }
    });

  const stop = activity.onView((view) => void sync(view));

  return {
    sync,
    async guidance(input) {
      if (!isRecord(input) || typeof input.escalationId !== 'string' || typeof input.text !== 'string')
        return fail(400, 'Guidance needs an escalation and some text.');
      const text = input.text.trim();
      if (!text || text.length > MAX_GUIDANCE_CHARACTERS) return fail(400, 'Guidance must be 1 to 4000 characters.');
      const state = await options.ledger().read();
      const item = state.escalations.find((candidate) => candidate.id === input.escalationId);
      if (!item) return fail(404, 'This item was already handled.');
      if (item.guidance?.status === 'queued') return fail(409, 'Guidance for this item is already queued.');
      if (!options.admitMessage) return fail(503, 'This session cannot take guidance right now.');
      await options.ledger().setGuidance(item.id, 'queued');
      const subject = item.kind === 'runaway' ? RUNAWAY_WHY : (item.title ?? item.why);
      try {
        await options.admitMessage(
          {
            type: REVIEW_GUIDANCE_MESSAGE_TYPE,
            text:
              'Review guidance from the person about "' +
              subject +
              '" (findings: ' +
              (item.fingerprints.join(', ') || 'none') +
              '):\n\n' +
              text,
            display: true,
            details: { notice: 'Guidance sent to Po', escalationId: item.id },
          },
          'po-review/guidance/' + item.id + '/' + (state.escalations.indexOf(item) + 1) + '/' + text.length,
        );
      } catch (error) {
        await options.ledger().setGuidance(item.id, 'failed', error instanceof Error ? error.message : String(error));
        return { status: 200, view: await fresh() };
      }
      return ok();
    },
    async accept(input) {
      if (!isRecord(input) || typeof input.reviewerId !== 'string') return fail(400, 'Accept needs a reviewer.');
      const fingerprints = strings(input.fingerprints);
      if (!fingerprints) return fail(400, 'Accept needs at least one finding.');
      const view = await activity.view();
      const reviewer = view.reviewers.find((item) => item.reviewerId === input.reviewerId);
      if (externallyDecided(await options.ledger().read(), input.reviewerId, fingerprints))
        return fail(409, 'These findings require an external decision.');
      const escalated = view.escalations
        .filter((item) => item.reviewerId === input.reviewerId)
        .flatMap((item) => item.findings ?? []);
      const known = new Map([...(reviewer?.findings ?? []), ...escalated].map((item) => [item.fingerprint, item]));
      const missing = fingerprints.filter((fingerprint) => !known.has(fingerprint));
      if (missing.length === fingerprints.length) return fail(409, 'These findings are not current any more.');
      const blocking = fingerprints.some((fingerprint) => known.get(fingerprint)?.severity === 'blocking');
      if (blocking && input.confirm !== true) return fail(409, 'Confirm to accept a blocking finding.');
      const ledgerState = await options.ledger().read();
      const already = new Set(
        ledgerState.accepted.filter((item) => item.reviewerId === input.reviewerId).map((item) => item.fingerprint),
      );
      const fresh = fingerprints.filter((fingerprint) => known.has(fingerprint) && !already.has(fingerprint));
      if (fresh.length === 0) return fail(409, 'Already accepted for this session.');
      try {
        await options.ledger().accept(
          fresh.map((fingerprint) => ({
            reviewerId: input.reviewerId as string,
            fingerprint,
            title: known.get(fingerprint)?.title ?? fingerprint,
          })),
        );
      } catch (error) {
        if (error instanceof ExternalDecisionConflict) return fail(409, 'These findings require an external decision.');
        throw error;
      }
      await activity.act(input.reviewerId, { kind: 'accept', fingerprints: fresh }).catch(report);
      return ok();
    },
    async undoAccept(input) {
      if (!isRecord(input) || typeof input.reviewerId !== 'string') return fail(400, 'Undo needs a reviewer.');
      const fingerprints = strings(input.fingerprints);
      if (!fingerprints) return fail(400, 'Undo needs at least one finding.');
      if (externallyDecided(await options.ledger().read(), input.reviewerId, fingerprints))
        return fail(409, 'These findings require an external decision.');
      const state = await options.ledger().read();
      if (
        !state.accepted.some((item) => item.reviewerId === input.reviewerId && fingerprints.includes(item.fingerprint))
      )
        return fail(404, 'Nothing to undo.');
      try {
        await options.ledger().undoAccept(input.reviewerId, fingerprints);
      } catch (error) {
        if (error instanceof ExternalDecisionConflict) return fail(409, 'These findings require an external decision.');
        throw error;
      }
      await activity.act(input.reviewerId, { kind: 'undo-accept', fingerprints }).catch(report);
      return ok();
    },
    async request(input) {
      if (!isRecord(input) || typeof input.kind !== 'string') return fail(400, 'Unknown request.');
      if (input.kind === 'continue') {
        if (typeof input.escalationId !== 'string') return fail(400, 'Continue needs an escalation.');
        const state = await options.ledger().read();
        const item = state.escalations.find((candidate) => candidate.id === input.escalationId);
        if (!item) return fail(404, 'This item was already handled.');
        if (item.kind !== 'runaway') return fail(409, 'Only a runaway item can continue.');
        await options.ledger().close(item.id, 'continue');
        return ok();
      }
      if (input.kind !== 'fix-suggestions' && input.kind !== 'change-rule') return fail(400, 'Unknown request.');
      if (typeof input.reviewerId !== 'string') return fail(400, 'This request needs a reviewer.');
      const fingerprints = strings(input.fingerprints);
      if (!fingerprints) return fail(400, 'This request needs at least one finding.');
      const action =
        input.kind === 'fix-suggestions'
          ? ({ kind: 'fix-suggestions', fingerprints } as const)
          : ({
              kind: 'change-rule',
              fingerprints,
              ...(typeof input.ruleId === 'string' ? { ruleId: input.ruleId } : {}),
            } as const);
      try {
        const handled = await activity.act(input.reviewerId, action);
        if (!handled) return fail(409, 'This reviewer cannot take that request.');
      } catch (error) {
        return fail(409, error instanceof Error ? error.message : String(error));
      }
      if (input.kind === 'change-rule' && typeof input.escalationId === 'string')
        await options.ledger().close(input.escalationId, 'change-rule');
      return ok();
    },
    async admitted(escalationId) {
      const item = await options.ledger().setGuidance(escalationId, 'admitted');
      if (item) activity.changed();
    },
    dispose() {
      disposed = true;
      stop();
    },
  };
}
