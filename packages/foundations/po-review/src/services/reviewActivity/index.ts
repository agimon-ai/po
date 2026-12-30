import {
  isReviewView,
  type ReviewerRegistration,
  type ReviewerView,
  type ReviewEscalation,
  type ReviewFindingView,
  type ReviewRoundTicket,
  type ReviewView,
} from '@agimon-ai/po-core/review';

import type { RoundsState, StoredEscalation } from '../reviewRounds/type';
import type { ReviewActivity, ReviewActivityOptions } from './type';

/**
 * Registry of reviewers for one session. Registrations of one id stack (a reload registers its
 * replacement before the old one leaves). Merges reviewer snapshots, the round ledger and settings into
 * one {@link ReviewView}, published with a short debounce.
 */
export function createReviewActivity(options: ReviewActivityOptions): ReviewActivity {
  const debounceMs = options.debounceMs ?? 100;
  const maxEscalations = options.maxEscalations ?? 20;
  const now = options.now ?? Date.now;
  const report = (error: unknown) => options.onError?.(error);
  const stacks = new Map<string, ReviewerRegistration[]>();
  const unsubscribes = new Map<ReviewerRegistration, () => void>();
  const listeners = new Set<(view: ReviewView) => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let latest: ReviewView | undefined;

  const current = (id: string) => stacks.get(id)?.at(-1);

  const findingsOf = async (registration: ReviewerRegistration) => {
    try {
      return await registration.snapshot();
    } catch (error) {
      report(error);
      return undefined;
    }
  };

  const build = async (): Promise<ReviewView> => {
    const state: RoundsState = await options.ledger().read();
    const open = state.escalations;
    const reviewers: ReviewerView[] = [];
    const byFingerprint = new Map<string, ReviewFindingView>();
    let suggestions = 0;
    const ids = [...stacks.keys()].sort();
    for (const id of ids) {
      const registration = current(id);
      if (!registration) continue;
      const snapshot = await findingsOf(registration);
      if (!snapshot) continue;
      const enabled = options.isEnabled?.(id);
      const needsYou = open.some((item) => item.reviewerId === id && !item.externalDecision);
      const accepted = new Set(state.accepted.filter((item) => item.reviewerId === id).map((item) => item.fingerprint));
      const escalated = new Set(open.filter((item) => item.reviewerId === id).flatMap((item) => item.fingerprints));
      for (const finding of snapshot.findings) {
        byFingerprint.set(id + '\u0000' + finding.fingerprint, finding);
        if (
          !accepted.has(finding.fingerprint) &&
          !escalated.has(finding.fingerprint) &&
          (finding.delivery === 'held' || (finding.delivery === 'sent-once' && finding.severity === 'advisory'))
        )
          suggestions++;
      }
      const stateName = enabled === false ? 'off' : needsYou ? 'needs-you' : snapshot.state;
      const rounds = Object.values(state.findings[id] ?? {}).map((finding) => finding.rounds);
      const round =
        stateName === 'fixing' && typeof registration.escalateAfter === 'number' && rounds.length > 0
          ? Math.min(registration.escalateAfter, Math.max(1, ...rounds))
          : undefined;
      reviewers.push({
        ...snapshot,
        reviewerId: id,
        state: stateName,
        label: registration.label,
        escalateAfter: registration.escalateAfter,
        ...(round === undefined ? {} : { round }),
      });
    }
    const escalations: ReviewEscalation[] = [...open]
      .sort((a, b) => a.pausedAt - b.pausedAt)
      .slice(0, maxEscalations)
      .map(({ notified: _notified, ...item }: StoredEscalation) => {
        const findings = item.reviewerId
          ? item.fingerprints.flatMap((fingerprint) => {
              const finding = byFingerprint.get(item.reviewerId + '\u0000' + fingerprint);
              return finding ? [finding] : [];
            })
          : [];
        return {
          ...item,
          ...(item.title === undefined && findings[0] ? { title: findings[0].title } : {}),
          ...(findings.length > 0 ? { findings } : {}),
        };
      });
    const view: ReviewView = {
      sessionId: options.sessionId,
      reviewers,
      escalations,
      accepted: state.accepted,
      ...(state.resumedAt === undefined ? {} : { resumedAt: state.resumedAt }),
      totals: {
        handled: Object.values(state.handled).reduce((sum, value) => sum + value, 0),
        suggestions,
        needsYou: open.filter((item) => !item.externalDecision).length,
      },
      updatedAt: now(),
    };
    return view;
  };

  const flush = async () => {
    timer = undefined;
    if (disposed) return;
    try {
      const view = await build();
      if (disposed || !isReviewView(view)) return;
      latest = view;
      options.publish?.(view);
      for (const listener of listeners) {
        try {
          listener(view);
        } catch (error) {
          report(error);
        }
      }
    } catch (error) {
      report(error);
    }
  };

  const changed = () => {
    if (disposed || timer !== undefined) return;
    timer = setTimeout(() => void flush(), debounceMs);
  };

  const afterLedger = async <A>(work: Promise<A>): Promise<A> => {
    const result = await work;
    changed();
    return result;
  };

  return {
    register(registration) {
      if (disposed) throw new Error('Review activity is disposed.');
      const stack = stacks.get(registration.id) ?? [];
      stack.push(registration);
      stacks.set(registration.id, stack);
      try {
        unsubscribes.set(registration, registration.subscribe(changed));
      } catch (error) {
        report(error);
      }
      changed();
      return {
        dispose: () => {
          unsubscribes.get(registration)?.();
          unsubscribes.delete(registration);
          const index = stack.indexOf(registration);
          if (index < 0) return;
          stack.splice(index, 1);
          if (stack.length === 0 && stacks.get(registration.id) === stack) stacks.delete(registration.id);
          changed();
        },
      };
    },
    beginRound: (reviewerId, fingerprints): Promise<ReviewRoundTicket> =>
      afterLedger(options.ledger().beginRound(reviewerId, fingerprints)),
    delivered: (roundId) => afterLedger(options.ledger().delivered(roundId)),
    released: (roundId) => afterLedger(options.ledger().released(roundId)),
    openEscalation: (reviewerId, escalation) => afterLedger(options.ledger().openEscalation(reviewerId, escalation)),
    resolve: (reviewerId, fingerprints) => afterLedger(options.ledger().resolve(reviewerId, fingerprints)),
    view: async () => latest ?? build(),
    escalateAfter: (reviewerId) => current(reviewerId)?.escalateAfter ?? 'never',
    reviewer: current,
    async act(reviewerId, action, signal) {
      const registration = current(reviewerId);
      if (!registration?.act) return false;
      await registration.act(action, signal);
      changed();
      return true;
    },
    changed,
    onView(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      for (const unsubscribe of unsubscribes.values()) unsubscribe();
      unsubscribes.clear();
      stacks.clear();
      listeners.clear();
    },
  };
}
