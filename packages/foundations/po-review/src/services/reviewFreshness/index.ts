import {
  buildReviewBinding,
  computeReviewContentHash,
  computeReviewDigest,
  hashReviewTarget,
  formatReviewFeedback,
  type ReviewBindingV1,
  type ReviewPreparation,
  type ReviewResult,
  type ReviewReceiptStatus,
  type PoReviewFreshnessService,
  type ReviewFreshnessResult,
  type PreparedReview,
} from '@agimon-ai/po-core/review';

import { createReviewFreshnessLedger } from '../reviewFreshnessLedger';
import type { Ledger, Lineage } from '../reviewFreshnessLedger/type';
import { reviewSignature, similarRetry } from '../reviewSimilarity';
import type { ReviewFreshnessServiceOptions, Reservation } from './type';

function identity({ request, rules, policyRevision, configuration }: ReviewPreparation) {
  const { freshness, content, rules: _, ...settings } = request;
  const { owner, purpose, targetKey, evidenceDigest } = freshness;
  const scope = computeReviewDigest({ owner, purpose, policyRevision, subject: request.subject, phase: request.phase });
  if (targetKey !== undefined && !targetKey.trim()) throw new Error('Invalid review target.');
  const targetHash = hashReviewTarget(targetKey ?? '');
  const base = { owner, purpose, targetHash, contentHash: computeReviewContentHash(content), policyRevision };
  const reviewDigest = computeReviewDigest({ ...settings, ...base, rules, configuration, evidenceDigest });
  return { scope, binding: buildReviewBinding({ ...base, reviewDigest }) };
}

function resolve(state: Ledger, input: ReviewPreparation, { scope, binding }: ReturnType<typeof identity>) {
  const { targetKey, lineageId, previousContentHash, similarityFallback } = input.request.freshness;
  const candidates = state.entries.filter((e) => e.scope === scope && e.targetHash === binding.targetHash);
  const signature =
    similarityFallback && targetKey === undefined
      ? reviewSignature(input.request.content.text, state.salt + scope + binding.targetHash)
      : undefined;
  let lineageMatch: ReviewFreshnessResult['lineageMatch'] = 'new';
  let entry: Lineage | undefined;
  if (targetKey !== undefined && candidates.length) {
    entry = candidates[0];
    lineageMatch = 'target';
  } else if (lineageId || previousContentHash) {
    const matches = candidates.filter(
      (e) =>
        (!lineageId || e.lineageId === lineageId) && (!previousContentHash || e.contentHash === previousContentHash),
    );
    if (matches.length !== 1) throw new Error('Unknown or ambiguous review predecessor.');
    entry = matches[0];
    lineageMatch = 'predecessor';
  } else {
    const exact = candidates.filter((e) => e.reviewDigest === binding.reviewDigest);
    if (exact.length === 1) {
      entry = exact[0];
      lineageMatch = 'predecessor';
    } else if (signature) {
      const recent = candidates.filter((e) => e.rejected.length && !e.lease).sort((a, b) => b.updatedAt - a.updatedAt);
      const retry = similarRetry(signature, recent);
      entry = recent.find((e) => e.lineageId === retry);
      if (entry) lineageMatch = 'similarity';
    }
  }
  return { entry, lineageMatch, signature };
}

function account(entry: Lineage, input: ReviewPreparation, digest: string, result?: ReviewResult) {
  const failed = new Set(result?.findings.filter((f) => f.severity === 'error').map((f) => f.ruleId));
  return input.rules
    .filter((r) => r.severity === 'error')
    .map((r) => {
      const rule = computeReviewDigest({ rule: r });
      let streak = entry.rejected.find((s) => s.rule === rule);
      const duplicate = !!streak?.digests.includes(digest);
      if (result?.status === 'reviewed' && result.policyReadable !== false) {
        if (!failed.has(r.id)) {
          entry.rejected = entry.rejected.filter((s) => s.rule !== rule);
          streak = undefined;
        } else if (!duplicate) {
          if (!streak) {
            streak = { rule, digests: [] };
            entry.rejected.push(streak);
          }
          if (streak.digests.length >= 256) throw new Error('Review rejection history full.');
          streak.digests.push(digest);
        }
      }
      const attemptsUsed = streak?.digests.length ?? 0;
      const maxAttempts = r.escalateAfter ?? input.request.freshness.defaultMaxAttempts;
      return {
        ruleId: r.id,
        attemptsUsed,
        duplicate: duplicate && !!streak,
        escalationDue: maxAttempts !== undefined && attemptsUsed >= maxAttempts,
        ...(maxAttempts === undefined
          ? {}
          : { maxAttempts, attemptsRemaining: Math.max(0, maxAttempts - attemptsUsed) }),
      };
    });
}

function finish(
  entry: Lineage,
  { input, binding, lineageMatch }: Pick<Reservation, 'input' | 'binding' | 'lineageMatch'>,
  result: ReviewResult,
  source: ReviewFreshnessResult['source'],
  humanDecision?: ReviewReceiptStatus,
): ReviewResult {
  const budgets = account(entry, input, binding.reviewDigest, source === 'evaluated' ? result : undefined);
  const denied = humanDecision?.state === 'denied';
  const blocked =
    denied || (input.request.freshness.humanApproval === 'required' && humanDecision?.state !== 'approved');
  const findings = blocked
    ? [
        ...result.findings,
        {
          ruleId: 'review.human-approval',
          severity: 'error' as const,
          phase: input.request.phase,
          message: denied ? humanDecision.feedback || 'Human approval denied.' : 'Human approval required.',
        },
      ]
    : result.findings;
  const feedback = formatReviewFeedback(findings, budgets, { nextStep: 'Stop automatic retries.' });
  return {
    ...result,
    findings,
    freshness: {
      binding,
      lineageId: entry.lineageId,
      lineageMatch,
      source: denied ? 'rejection' : source,
      budgets,
      ...(feedback ? { feedback } : {}),
      ...(humanDecision ? { humanDecision } : {}),
    },
  };
}

export function createReviewFreshnessService(options: ReviewFreshnessServiceOptions): PoReviewFreshnessService {
  const run = createReviewFreshnessLedger(options);
  const now = options.now ?? Date.now;
  const reservations = new Map<string, Reservation>();
  const cache = new Map<string, ReviewResult>();
  async function receipt(input: ReviewPreparation, binding: ReviewBindingV1): Promise<ReviewReceiptStatus | undefined> {
    const { humanApproval, reuse } = input.request.freshness;
    if (humanApproval !== 'required' && reuse !== 'review-or-approval') return;
    try {
      const decision = await options.lookupReviewReceipt?.(binding);
      if (decision?.state === 'approved') {
        if (!input.reusable || !input.request.freshness.targetKey)
          return { state: 'unavailable', reason: 'Review evidence not reusable.' };
        if (!(decision.expiresAt > now())) return { state: 'expired' };
      }
      if (decision) return decision;
    } catch {
      /* Fail closed without leaking provider errors. */
    }
    return { state: 'unavailable', reason: 'Review receipts unavailable.' };
  }
  return {
    async prepare(input, signal) {
      const id = identity(input);
      const { binding, scope } = id;
      const { reuse } = input.request.freshness;
      let joined: string | undefined;
      let delayMs = 25;
      for (;;) {
        signal?.throwIfAborted();
        const decision = await receipt(input, binding);
        const outcome = await run((state): PreparedReview | { wait: string } => {
          signal?.throwIfAborted();
          const { entry: existing, lineageMatch, signature } = resolve(state, input, id);
          const at = now();
          const entry: Lineage = existing ?? {
            lineageId: globalThis.crypto.randomUUID(),
            scope,
            targetHash: binding.targetHash,
            updatedAt: at,
            generation: 0,
            contentHash: binding.contentHash,
            reviewDigest: binding.reviewDigest,
            verdict: 'unknown',
            rejected: [],
          };
          const exact = entry.reviewDigest === binding.reviewDigest && lineageMatch !== 'similarity';
          const key = entry.lineageId + ':' + entry.generation;
          if (joined && joined !== key) throw new Error('Review superseded.');
          if (exact && entry.lease && entry.lease.expiresAt > at) return { wait: key };
          const human = lineageMatch === 'similarity' ? undefined : decision;
          const context = { input, binding, lineageMatch };
          const hit = (result: ReviewResult, source: ReviewFreshnessResult['source']): PreparedReview => ({
            state: 'hit',
            result: finish(entry, context, result, source, human),
          });
          if (!existing) {
            if (state.entries.length >= 256) {
              const oldest = state.entries
                .filter((e) => (!e.lease || e.lease.expiresAt <= at) && !e.rejected.length)
                .sort((a, b) => a.updatedAt - b.updatedAt)[0];
              if (!oldest) throw new Error('Review lineage capacity reached.');
              state.entries.splice(state.entries.indexOf(oldest), 1);
            }
            state.entries.push(entry);
          }
          const clean: ReviewResult = { status: 'reviewed', findings: [], policyRevision: input.policyRevision };
          if (human?.state === 'denied' || (human?.state === 'approved' && reuse === 'review-or-approval')) {
            if (existing && !exact) {
              entry.generation++;
              delete entry.lease;
              entry.verdict = 'unknown';
              entry.reviewDigest = binding.reviewDigest;
              entry.contentHash = binding.contentHash;
              entry.updatedAt = at;
            }
            return hit(clean, human.state === 'approved' ? 'approval' : 'rejection');
          }
          if (exact && !entry.lease && input.reusable && reuse !== 'none') {
            const cached = cache.get(key);
            if (entry.verdict === 'passed' && (cached || entry.clean))
              return hit(cached ? structuredClone(cached) : clean, 'review');
            if (entry.verdict === 'rejected') {
              if (cached) return hit(structuredClone(cached), 'rejection');
              // After restart never dispatch another attempt for an exhausted unchanged rejection.
              const budgets = account(entry, input, binding.reviewDigest);
              if (budgets.some((b) => b.duplicate && b.escalationDue)) {
                const findings = input.rules
                  .filter((r) => budgets.some((b) => b.ruleId === r.id && b.duplicate))
                  .map(({ id, phase, severity, prose, escalateAfter }) => ({
                    ruleId: id,
                    phase,
                    severity,
                    message: prose,
                    escalateAfter,
                  }));
                return hit({ ...clean, findings }, 'rejection');
              }
            }
          }
          const token = globalThis.crypto.randomUUID();
          const expiresAt = at + (options.leaseMs ?? 300_000);
          entry.generation++;
          entry.updatedAt = at;
          entry.lease = { token, expiresAt };
          entry.verdict = 'unknown';
          entry.reviewDigest = binding.reviewDigest;
          entry.contentHash = binding.contentHash;
          if (signature) entry.signature = signature;
          else delete entry.signature;
          for (const [key, value] of reservations)
            if (value.expiresAt <= at || value.lineageId === entry.lineageId) reservations.delete(key);
          reservations.set(token, { ...context, lineageId: entry.lineageId, generation: entry.generation, expiresAt });
          return { state: 'reserved', token, binding };
        });
        if (!('wait' in outcome)) return outcome;
        joined = outcome.wait;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        delayMs = Math.min(1000, delayMs * 2);
      }
    },
    async commit(token, result) {
      const reservation = reservations.get(token);
      if (!reservation) throw new Error('Unknown or superseded review reservation.');
      const { input, binding, lineageId, lineageMatch, generation } = reservation;
      const human = lineageMatch === 'similarity' ? undefined : await receipt(input, binding);
      const completed = await run((state) => {
        const entry = state.entries.find((e) => e.lineageId === lineageId);
        if (!entry || entry.generation !== generation || entry.lease?.token !== token || entry.lease.expiresAt <= now())
          throw new Error('Review reservation expired or superseded.');
        delete entry.lease;
        entry.updatedAt = now();
        if (result.status === 'reviewed' && result.policyReadable !== false) {
          entry.verdict = !input.reusable
            ? 'unknown'
            : result.findings.some((f) => f.severity !== 'warn')
              ? 'rejected'
              : 'passed';
          entry.clean =
            !result.findings.length &&
            !result.references &&
            !result.evaluations &&
            result.certainty === undefined &&
            !result.reason &&
            !result.rendered;
          const { attempts: _attempts, correlationId: _correlationId, freshness: _freshness, ...summary } = result;
          if (cache.size >= 64) cache.delete(cache.keys().next().value!);
          cache.set(lineageId + ':' + generation, structuredClone(summary));
        }
        return finish(entry, reservation, result, 'evaluated', human);
      });
      reservations.delete(token);
      return completed;
    },
    async release(token) {
      await run((state) => {
        const entry = state.entries.find((e) => e.lease?.token === token);
        if (entry) delete entry.lease;
      });
      reservations.delete(token);
    },
    async inspect(input) {
      const id = identity(input);
      return run((state) => {
        const { entry, lineageMatch } = resolve(state, input, id);
        if (!entry) return;
        return {
          binding: id.binding,
          lineageId: entry.lineageId,
          lineageMatch,
          source: entry.verdict === 'rejected' ? ('rejection' as const) : ('evaluated' as const),
          budgets: account(entry, input, id.binding.reviewDigest),
        };
      });
    },
  };
}
