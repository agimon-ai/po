import { BACKGROUND_CONTEXT, fileMutationRunner, readTextIfExists, writeFileAtomic } from '@agimon-ai/po-core/platform';
import { REVIEW_RUNAWAY_CAP, type ReviewRoundTicket } from '@agimon-ai/po-core/review';

import { ExternalDecisionConflict } from '../../dataTypes/ExternalDecisionConflict';
import type { ReviewRoundsLedger, ReviewRoundsOptions, RoundsState, StoredEscalation } from './type';

/** Shown on the one runaway item and its notice. */
export const RUNAWAY_WHY = 'Po kept finding new problems';

export function externallyDecided(
  state: Pick<RoundsState, 'escalations'>,
  reviewerId: string,
  fingerprints: readonly string[],
) {
  return state.escalations.some(
    (item) =>
      item.externalDecision &&
      item.reviewerId === reviewerId &&
      (item.fingerprints.some((fp) => fingerprints.includes(fp)) ||
        item.findings?.some((f) => fingerprints.includes(f.fingerprint))),
  );
}

const empty = (): RoundsState => ({
  version: 1,
  findings: {},
  handled: {},
  pending: {},
  escalations: [],
  accepted: [],
  automatic: 0,
});

function isState(value: unknown): value is RoundsState {
  if (typeof value !== 'object' || value === null) return false;
  const state = value as Partial<RoundsState>;
  return (
    state.version === 1 &&
    typeof state.findings === 'object' &&
    state.findings !== null &&
    typeof state.handled === 'object' &&
    state.handled !== null &&
    typeof state.pending === 'object' &&
    state.pending !== null &&
    Array.isArray(state.escalations) &&
    Array.isArray(state.accepted) &&
    Number.isSafeInteger(state.automatic) &&
    (state.automatic ?? -1) >= 0
  );
}

const range = (n: number) => Array.from({ length: Math.max(0, n) }, (_, index) => index + 1);

/**
 * Per-finding round ledger for one session. A finding that is still present after N delivered rounds
 * escalates once; reviewers never share counters; a released reservation is not a round. All reviewers
 * share one runaway cap of automatic follow-ups per person turn.
 */
export function createReviewRounds(options: ReviewRoundsOptions): ReviewRoundsLedger {
  const { fs, baseDirectory, sessionId } = options;
  const cap = options.runawayCap ?? REVIEW_RUNAWAY_CAP;
  const now = options.now ?? Date.now;
  const path = baseDirectory + '/' + encodeURIComponent(sessionId) + '.json';
  const run = fileMutationRunner.forKey(path);

  const legacyAutomatic = async (): Promise<number> => {
    if (!options.legacyBudgetPath) return 0;
    try {
      const text = await readTextIfExists(fs, options.legacyBudgetPath, BACKGROUND_CONTEXT);
      if (text === undefined) return 0;
      const legacy = JSON.parse(text) as { committed?: unknown };
      return Number.isSafeInteger(legacy.committed) && (legacy.committed as number) > 0
        ? (legacy.committed as number)
        : 0;
    } catch {
      return 0;
    }
  };

  const read = async (): Promise<RoundsState> => {
    const text = await readTextIfExists(fs, path, BACKGROUND_CONTEXT);
    if (text === undefined) return { ...empty(), automatic: await legacyAutomatic() };
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isState(parsed)) throw new Error('Invalid review round ledger.');
      return parsed;
    } catch (error) {
      // Keep the corrupt file next to a fresh ledger so nothing is lost, and report it.
      const keptAs = path + '.corrupt-' + now() + '.json';
      let kept: string | undefined;
      try {
        await writeFileAtomic(fs, keptAs, text, BACKGROUND_CONTEXT, options.path);
        kept = keptAs;
      } catch {
        kept = undefined;
      }
      options.onCorrupt?.(path, kept, error);
      return empty();
    }
  };

  const save = async (state: RoundsState) => {
    const created = await fs.createDir(baseDirectory, { recursive: true }, BACKGROUND_CONTEXT);
    if (!created.ok) throw new Error(created.error.message);
    await writeFileAtomic(fs, path, JSON.stringify(state), BACKGROUND_CONTEXT, options.path);
    options.onChange?.();
  };

  const mutate = <A>(change: (state: RoundsState) => A | Promise<A>): Promise<A> =>
    run(async () => {
      const state = await read();
      const result = await change(state);
      await save(state);
      return result;
    });

  const escalatedFor = (state: RoundsState, reviewerId: string) =>
    new Set(
      state.escalations
        .filter((item) => item.kind === 'repeat' && item.reviewerId === reviewerId)
        .flatMap((item) => item.fingerprints),
    );
  const acceptedFor = (state: RoundsState, reviewerId: string) =>
    new Set(state.accepted.filter((item) => item.reviewerId === reviewerId).map((item) => item.fingerprint));

  const openRunaway = (state: RoundsState) => {
    if (state.escalations.some((item) => item.kind === 'runaway')) return;
    state.escalations.push({
      id: 'runaway-' + globalThis.crypto.randomUUID(),
      kind: 'runaway',
      fingerprints: [],
      rounds: range(state.automatic),
      why: RUNAWAY_WHY,
      pausedAt: now(),
    });
  };

  const forgetFindings = (state: RoundsState, reviewerId: string, fingerprints: readonly string[]) => {
    const findings = state.findings[reviewerId];
    if (!findings) return;
    for (const fingerprint of fingerprints) delete findings[fingerprint];
  };

  return {
    beginRound: (reviewerId, fingerprints) =>
      mutate((state): ReviewRoundTicket => {
        const present = new Set(fingerprints);
        const findings = (state.findings[reviewerId] ??= {});
        // A finding that disappeared was handled by Po.
        for (const fingerprint of Object.keys(findings)) {
          if (present.has(fingerprint)) continue;
          delete findings[fingerprint];
          state.handled[reviewerId] = (state.handled[reviewerId] ?? 0) + 1;
        }
        // Repeat escalations whose findings are all gone resolve on their own.
        state.escalations = state.escalations.filter(
          (item) =>
            item.kind !== 'repeat' ||
            item.reviewerId !== reviewerId ||
            item.fingerprints.some((fingerprint) => present.has(fingerprint)),
        );
        const escalated = escalatedFor(state, reviewerId);
        const accepted = acceptedFor(state, reviewerId);
        const candidates = [...present].filter(
          (fingerprint) => !escalated.has(fingerprint) && !accepted.has(fingerprint),
        );
        const limit = options.escalateAfter(reviewerId);
        const escalate =
          typeof limit === 'number'
            ? candidates.filter((fingerprint) => (findings[fingerprint]?.rounds ?? 0) >= limit)
            : [];
        if (escalate.length > 0) {
          const rounds = Math.max(...escalate.map((fingerprint) => findings[fingerprint]?.rounds ?? 0));
          state.escalations.push({
            id: reviewerId + '-' + globalThis.crypto.randomUUID(),
            kind: 'repeat',
            reviewerId,
            fingerprints: escalate,
            rounds: range(rounds),
            why: 'The same problem came back after ' + rounds + ' rounds of fixes',
            pausedAt: now(),
          });
        }
        const deliver = candidates.filter((fingerprint) => !escalate.includes(fingerprint));
        if (deliver.length === 0) return { deliver: [], escalate, capped: false };
        const reserved = Object.keys(state.pending).length;
        if (state.escalations.some((item) => item.kind === 'runaway') || state.automatic + reserved >= cap) {
          openRunaway(state);
          return { deliver: [], escalate, capped: true };
        }
        const roundId = reviewerId + '/' + globalThis.crypto.randomUUID();
        state.pending[roundId] = { reviewerId, fingerprints: deliver, at: now() };
        for (const fingerprint of deliver) {
          findings[fingerprint] ??= { rounds: 0, firstAt: now(), lastAt: now() };
        }
        return { roundId, deliver, escalate, capped: false };
      }),
    delivered: (roundId) =>
      mutate((state) => {
        const round = state.pending[roundId];
        if (!round) return;
        delete state.pending[roundId];
        state.automatic++;
        const findings = (state.findings[round.reviewerId] ??= {});
        for (const fingerprint of round.fingerprints) {
          const finding = (findings[fingerprint] ??= { rounds: 0, firstAt: now(), lastAt: now() });
          finding.rounds++;
          finding.lastAt = now();
        }
      }),
    released: (roundId) =>
      mutate((state) => {
        const round = state.pending[roundId];
        if (!round) return;
        delete state.pending[roundId];
        const findings = state.findings[round.reviewerId];
        if (!findings) return;
        for (const fingerprint of round.fingerprints) {
          if (findings[fingerprint]?.rounds === 0) delete findings[fingerprint];
        }
      }),
    openEscalation: (reviewerId, escalation) =>
      mutate((state) => {
        const existing = state.escalations.find(
          (item) =>
            item.reviewerId === reviewerId &&
            item.kind === 'repeat' &&
            item.fingerprints.length === escalation.fingerprints.length &&
            item.fingerprints.every((fingerprint) => escalation.fingerprints.includes(fingerprint)),
        );
        if (existing) {
          if (escalation.externalDecision) existing.externalDecision = escalation.externalDecision;
          return existing.id;
        }
        const id = reviewerId + '-' + globalThis.crypto.randomUUID();
        state.escalations.push({
          id,
          kind: 'repeat',
          reviewerId,
          fingerprints: [...escalation.fingerprints],
          rounds: [...(escalation.rounds ?? [])],
          why: escalation.why,
          ...(escalation.title === undefined ? {} : { title: escalation.title }),
          ...(escalation.externalDecision === undefined ? {} : { externalDecision: escalation.externalDecision }),
          pausedAt: now(),
        });
        return id;
      }),
    resolve: (reviewerId, fingerprints) =>
      mutate((state) => {
        if (fingerprints === undefined) {
          delete state.findings[reviewerId];
          state.escalations = state.escalations.filter((item) => item.reviewerId !== reviewerId);
          return;
        }
        forgetFindings(state, reviewerId, fingerprints);
        state.escalations = state.escalations.flatMap((item): StoredEscalation[] => {
          if (item.reviewerId !== reviewerId) return [item];
          const left = item.fingerprints.filter((fingerprint) => !fingerprints.includes(fingerprint));
          return left.length === 0 ? [] : [{ ...item, fingerprints: left }];
        });
      }),
    resetOnPersonMessage: () =>
      mutate((state) => {
        state.automatic = 0;
        state.escalations = state.escalations.filter((item) => item.kind !== 'runaway');
      }),
    setGuidance: (escalationId, status, error) =>
      mutate((state) => {
        const item = state.escalations.find((candidate) => candidate.id === escalationId);
        if (!item) return undefined;
        if (status === 'admitted') {
          state.escalations = state.escalations.filter((candidate) => candidate.id !== escalationId);
          if (item.reviewerId) forgetFindings(state, item.reviewerId, item.fingerprints);
          if (item.kind === 'runaway') state.automatic = 0;
          state.resumedAt = now();
          return { ...item, guidance: { status, at: now() } };
        }
        item.guidance = { status, at: now(), ...(error === undefined ? {} : { error }) };
        return item;
      }),
    accept: (accepted) =>
      mutate((state) => {
        const at = now();
        if (accepted.some((f) => externallyDecided(state, f.reviewerId, [f.fingerprint])))
          throw new ExternalDecisionConflict();
        for (const finding of accepted) {
          if (
            state.accepted.some(
              (item) => item.reviewerId === finding.reviewerId && item.fingerprint === finding.fingerprint,
            )
          )
            continue;
          state.accepted.push({ ...finding, acceptedAt: at });
          forgetFindings(state, finding.reviewerId, [finding.fingerprint]);
        }
        state.escalations = state.escalations.flatMap((item): StoredEscalation[] => {
          if (item.kind !== 'repeat') return [item];
          const left = item.fingerprints.filter(
            (fingerprint) =>
              !accepted.some(
                (finding) => finding.reviewerId === item.reviewerId && finding.fingerprint === fingerprint,
              ),
          );
          return left.length === 0 ? [] : [{ ...item, fingerprints: left }];
        });
      }),
    undoAccept: (reviewerId, fingerprints) =>
      mutate((state) => {
        if (externallyDecided(state, reviewerId, fingerprints)) throw new ExternalDecisionConflict();
        state.accepted = state.accepted.filter(
          (item) => item.reviewerId !== reviewerId || !fingerprints.includes(item.fingerprint),
        );
      }),
    close: (escalationId, reason) =>
      mutate((state) => {
        const item = state.escalations.find((candidate) => candidate.id === escalationId);
        if (!item) return undefined;
        state.escalations = state.escalations.filter((candidate) => candidate.id !== escalationId);
        if (item.reviewerId) forgetFindings(state, item.reviewerId, item.fingerprints);
        if (item.kind === 'runaway' || reason === 'continue') state.automatic = 0;
        state.resumedAt = now();
        return item;
      }),
    markNotified: (escalationIds) =>
      mutate((state) => {
        for (const item of state.escalations) if (escalationIds.includes(item.id)) item.notified = true;
      }),
    read: () => run(read),
    reserve: (producer) =>
      mutate((state) => {
        const reserved = Object.keys(state.pending).length;
        if (state.escalations.some((item) => item.kind === 'runaway') || state.automatic + reserved >= cap) {
          openRunaway(state);
          return undefined;
        }
        const roundId = producer + '/' + globalThis.crypto.randomUUID();
        state.pending[roundId] = { reviewerId: producer, fingerprints: [], at: now() };
        return roundId;
      }),
    cap,
  };
}
