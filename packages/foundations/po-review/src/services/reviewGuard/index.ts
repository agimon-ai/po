import { PO_APPROVAL_TEXT_LIMITS, type PoApprovalDescription } from '@agimon-ai/po-core/approval';
import type { PoOperationAfterResult, PoOperationBeforeResult } from '@agimon-ai/po-core/operationHook';
import { formatReviewFeedback, type ReviewFinding, type ReviewMatchRequest } from '@agimon-ai/po-core/review';

import type { PoReviewGuardService, ReviewGuardAfterInput, ReviewGuardBeforeInput } from '../../schemas/reviewGuard';
import type { GuardTargetCheckpoint } from '../guardCheckpoint';
import { createReviewSemaphore } from '../reviewSemaphore';
import type { ReviewGuardServiceOptions } from './type';

export type { ReviewGuardServiceOptions } from './type';

async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function canonicalFields(fields: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(fields ?? {}).sort()) out[key] = fields![key]!;
  return out;
}

/**
 * Checks whether every pinned label/value round-trips UTF-16-exact through approval details
 * (no trimming, whitespace collapsing, empty-value drop, or length clipping).
 */
function canUseDetailsExact(fields: Readonly<Record<string, string>>): boolean {
  const entries = Object.entries(fields);
  if (entries.length > PO_APPROVAL_TEXT_LIMITS.details) return false;
  for (const [label, value] of entries) {
    if (
      label.length === 0 ||
      value.length === 0 ||
      label.length > PO_APPROVAL_TEXT_LIMITS.label ||
      value.length > PO_APPROVAL_TEXT_LIMITS.value ||
      label !== label.trim() ||
      value !== value.trim() ||
      /\s{2,}|\r|\n/u.test(label) ||
      /\s{2,}|\r|\n/u.test(value)
    ) {
      return false;
    }
  }
  return true;
}

function buildApprovalDescription(
  input: ReviewGuardBeforeInput,
  reasonSummary: string,
  artifacts: readonly { readonly path: string; readonly label: string }[],
  evidenceRequired: boolean,
): PoApprovalDescription {
  const fields = canonicalFields(input.target.pinnedFields);
  const exactDetails = canUseDetailsExact(fields);
  let content: string;
  let details: readonly { readonly label: string; readonly value: string }[] | undefined;

  if (exactDetails) {
    details = Object.entries(fields).map(([label, value]) => ({ label, value }));
    content = input.content.text;
  } else {
    const header = Object.entries(fields)
      .map(([label, value]) => `${label}: ${value}`)
      .join('\n');
    content = header.length > 0 ? `${header}\n---\n${input.content.text}` : input.content.text;
  }

  if (content.length > PO_APPROVAL_TEXT_LIMITS.content) {
    throw new Error(
      `Approval content (${content.length} UTF-16 code units) exceeds the ${PO_APPROVAL_TEXT_LIMITS.content} limit. Shorten the draft before requesting approval.`,
    );
  }

  return {
    source: input.approvalSource ?? 'Review',
    title: (input.approvalTitle ?? `Approve ${input.subject}`).slice(0, PO_APPROVAL_TEXT_LIMITS.title),
    summary: (input.approvalSummary ?? reasonSummary).slice(0, PO_APPROVAL_TEXT_LIMITS.summary),
    ...(details && details.length > 0 ? { details } : {}),
    ...(content.length > 0 ? { content } : {}),
    ...(artifacts.length > 0 ? { artifacts } : {}),
    ...(evidenceRequired ? { evidenceRequired: true } : {}),
  };
}

function formatFindings(findings: readonly ReviewFinding[]): string {
  return findings.map((f) => `[${f.ruleId}] (${f.severity}): ${f.message}`).join('\n');
}

export function createReviewGuardService(options: ReviewGuardServiceOptions): PoReviewGuardService {
  const now = options.now ?? Date.now;
  const transitions = new Map<string, { semaphore: ReturnType<typeof createReviewSemaphore>; users: number }>();

  async function transition<A>(
    owner: string,
    targetKey: string,
    signal: AbortSignal,
    run: () => Promise<A>,
  ): Promise<A> {
    const key = JSON.stringify([owner, targetKey]);
    const entry = transitions.get(key) ?? { semaphore: createReviewSemaphore(1), users: 0 };
    transitions.set(key, entry);
    entry.users += 1;
    let permit;
    try {
      permit = await entry.semaphore.acquire(signal);
      signal?.throwIfAborted();
      return await run();
    } finally {
      permit?.release();
      if (--entry.users === 0) transitions.delete(key);
    }
  }

  const computePin = async (
    owner: string,
    subject: string,
    targetKey: string,
    pinnedFields: Readonly<Record<string, string>> | undefined,
    draftSha256: string,
    policyRevision: string,
  ): Promise<string> => {
    const payload = JSON.stringify({
      owner,
      subject,
      targetKey,
      pinnedFields: canonicalFields(pinnedFields),
      draftSha256,
      policyRevision,
    });
    return `sha256:${await sha256Hex(payload)}`;
  };

  const freshness = (input: ReviewGuardBeforeInput | ReviewGuardAfterInput, phase: 'before' | 'after') =>
    options.review.freshness
      ? {
          freshness: {
            owner: input.owner,
            purpose: `guard:${phase}:${input.subject}`,
            targetKey: input.target.key,
            reuse: 'review' as const,
          },
        }
      : {};

  const before = async (
    input: ReviewGuardBeforeInput,
    signal: AbortSignal,
    checkpoint: GuardCheckpointAccess,
  ): Promise<PoOperationBeforeResult | void> => {
    const emit = (event: string, fields: Readonly<Record<string, unknown>>) => {
      try {
        options.onTelemetry?.(event, {
          sessionId: options.sessionId,
          owner: input.owner,
          subject: input.subject,
          ...fields,
        });
        return true;
      } catch {
        // Telemetry delivery failed; it must not affect authorization.
        return false;
      }
    };

    if (input.event.argsLossy) {
      emit('review_guard.verdict', { phase: 'before', decision: 'block', reasonKind: 'args_lossy' });
      return {
        block: {
          code: 'review/args-lossy',
          reason: 'Operation arguments exceeded exact observation limits and cannot be reviewed safely. Nothing ran.',
        },
      };
    }

    // 1. Check owner checkpoint & quarantine state first (fail-closed on disk/quarantine error).
    const existing = await checkpoint.get();

    // 2. Check rule readability & policyRevision BEFORE any authorization.
    const matchInput = {
      subject: input.subject,
      phase: 'before' as const,
      facts: input.facts,
      ...(input.rules ? { rules: input.rules } : {}),
    };
    const matched = await options.review.matchRules(matchInput);
    if (!matched.policyReadable) {
      emit('review_guard.verdict', { phase: 'before', decision: 'block', reasonKind: 'policy_unreadable' });
      return {
        block: {
          code: 'review/policy-unreadable',
          reason: matched.warning ?? 'Review policy is unreadable or stale. Guarded effects are blocked. Nothing ran.',
        },
      };
    }

    const draftSha256 = await sha256Hex(input.content.text);
    const pin = await computePin(
      input.owner,
      input.subject,
      input.target.key,
      input.target.pinnedFields,
      draftSha256,
      matched.policyRevision,
    );
    const transitionId = globalThis.crypto.randomUUID();
    const baseCheckpoint = {
      targetKey: input.target.key,
      policyRevision: matched.policyRevision,
      draftSha256,
      pin,
      transitionId,
    };
    const protectiveState =
      existing?.state === 'held' || existing?.state === 'pendingEdit' ? existing.state : undefined;
    const approve = (entry: GuardTargetCheckpoint, summary: string) =>
      buildApprovalResult(input, entry, matchInput, signal, summary);
    // 3. Authoritative in-flight / denied pin reconciliation before model evaluation.
    if (existing?.pin === pin && existing.approvalId !== undefined) {
      if (existing.state === 'denied') {
        emit('review_guard.verdict', { phase: 'before', decision: 'block', reasonKind: 'previously_denied' });
        return {
          block: {
            code: 'review/denied',
            reason: 'This exact draft was denied by the person. Revise the draft before retrying. Nothing ran.',
          },
        };
      }
      if (
        (existing.state === 'pendingApproval' || (protectiveState && input.kind === 'edit')) &&
        options.grantDecisionStatus !== undefined
      ) {
        const status = await options.grantDecisionStatus(options.sessionId, existing.approvalId);
        if (status === 'denied') {
          await checkpoint.put({
            ...existing,
            state: protectiveState ?? 'denied',
            updatedAt: now(),
          });
          emit('review_guard.verdict', { phase: 'before', decision: 'block', reasonKind: 'denied_reconciled' });
          return {
            block: {
              code: 'review/denied',
              reason: 'This exact draft was denied by the person. Revise the draft before retrying. Nothing ran.',
            },
          };
        }
        if (status === 'pending' || status === 'approved' || status === 'minted') {
          // Re-emit approval gate for this exact pin so host dedupes pending or spends minted grant!
          const entry = { ...existing, ...baseCheckpoint, updatedAt: now() };
          await checkpoint.put(entry);
          return approve(entry, 'Awaiting human approval for this exact draft.');
        }
      }
    }

    // 4. For `submit` operations, verify target is not held/pendingEdit and draft matches accepted baseline.
    if (input.kind === 'submit') {
      if (protectiveState) {
        emit('review_guard.verdict', { phase: 'before', decision: 'block', reasonKind: 'target_held' });
        return {
          block: {
            code: 'review/target-held',
            reason:
              'Target has an unverified or held edit. Re-check or revise the draft before submitting. Nothing ran.',
          },
        };
      }
      if (existing?.acceptedDraftSha256 !== undefined && existing.acceptedDraftSha256 !== draftSha256) {
        emit('review_guard.verdict', { phase: 'before', decision: 'block', reasonKind: 'draft_changed' });
        return {
          block: {
            code: 'review/draft-changed',
            reason: 'Draft changed since it was last reviewed. Re-review before submitting. Nothing ran.',
          },
        };
      }
    }

    // 5. Run model review (if rules match).
    const reviewResult = await options.review.review(
      {
        subject: input.subject,
        phase: 'before',
        facts: input.facts,
        content: input.content,
        ...freshness(input, 'before'),
        ...(input.rules ? { rules: input.rules } : {}),
        ...(input.model ? { model: input.model } : {}),
      },
      signal,
    );

    signal.throwIfAborted();
    if (
      reviewResult.policyRevision !== undefined &&
      reviewResult.policyRevision !== matched.policyRevision &&
      reviewResult.policyReadable !== false
    ) {
      return {
        block: {
          code: 'review/policy-changed',
          reason: 'Review policy changed during review. Retry with current policy. Nothing ran.',
        },
      };
    }
    if (reviewResult.policyReadable === false) {
      return {
        block: {
          code: 'review/policy-unreadable',
          reason: reviewResult.reason ?? 'Review policy became unreadable. Nothing ran.',
        },
      };
    }

    const hardErrors = reviewResult.findings.filter((f) => f.severity === 'error' && f.escalateAfter === undefined);
    const escalatableErrors = reviewResult.findings.filter(
      (f) => f.severity === 'error' && f.escalateAfter !== undefined,
    );
    const humanFindings = reviewResult.findings.filter((f) => f.severity === 'human');
    const warnings = reviewResult.findings.filter((f) => f.severity === 'warn');

    // Hard errors ALWAYS block (never overridden by human escalation or after-only escalations).
    if (hardErrors.length > 0) {
      emit('review_guard.verdict', { phase: 'before', decision: 'block', reasonKind: 'hard_error' });
      return {
        block: {
          code: 'review/hard-block',
          reason: `Blocked by review policy:\n${formatReviewFeedback(hardErrors, reviewResult.freshness?.budgets ?? [])}`,
        },
      };
    }

    // Check opt-in escalateAfter threshold on escalatable error findings.
    // With freshness, v1 checkpoints only mirror progress. Never seed a rule budget from them.
    const shared = options.review.freshness !== undefined || reviewResult.freshness !== undefined;
    const prevAttempts = !shared && existing?.policyRevision === matched.policyRevision ? existing.attempts : 0;
    if (escalatableErrors.length > 0) {
      const budgets = (reviewResult.freshness?.budgets ?? []).filter((budget) =>
        escalatableErrors.some((finding) => finding.ruleId === budget.ruleId),
      );
      const nextAttempts = shared ? Math.max(0, ...budgets.map((budget) => budget.attemptsUsed)) : prevAttempts + 1;
      const thresholdReached =
        reviewResult.status === 'reviewed' &&
        (shared
          ? budgets.some((budget) => budget.escalationDue)
          : escalatableErrors.some((f) => f.escalateAfter !== undefined && nextAttempts >= f.escalateAfter));
      const feedback = formatReviewFeedback(escalatableErrors, budgets);
      const entry: GuardTargetCheckpoint = {
        ...baseCheckpoint,
        state: thresholdReached ? (protectiveState ?? 'pendingApproval') : 'held',
        attempts: nextAttempts,
        updatedAt: now(),
      };
      await checkpoint.put(entry);
      if (!thresholdReached) {
        emit('review_guard.verdict', {
          phase: 'before',
          decision: 'block',
          reasonKind: 'escalatable_error',
          attempts: nextAttempts,
        });
        return {
          block: {
            code: 'review/rejected',
            reason: `Review rejected draft:\n${feedback}`,
          },
        };
      }
      emit('review_guard.escalated', {
        phase: 'before',
        reasonKind: 'escalate_after_threshold',
        attempts: nextAttempts,
      });
      return approve(entry, `Escalated after ${nextAttempts} review rejections:\n${feedback}`);
    }

    // Human findings OR separate-submit-approval policy require human decision.
    if (humanFindings.length > 0 || (input.kind === 'submit' && input.submitPolicy === 'separate-submit-approval')) {
      const summary =
        humanFindings.length > 0
          ? `Human review required:\n${formatFindings(humanFindings)}`
          : `Separate human approval required before submitting ${input.subject}.`;
      emit('review_guard.escalated', {
        phase: 'before',
        reasonKind: humanFindings.length > 0 ? 'human_rule' : 'submit_policy',
      });
      const entry: GuardTargetCheckpoint = {
        ...baseCheckpoint,
        state: protectiveState ?? 'pendingApproval',
        ...(existing?.acceptedDraftSha256 ? { acceptedDraftSha256: existing.acceptedDraftSha256 } : {}),
        attempts: prevAttempts,
        updatedAt: now(),
      };
      await checkpoint.put(entry);
      return approve(entry, summary);
    }

    // Passing before-review: for submit-capable edits, persist protective `pendingEdit` BEFORE effect runs!
    if (input.kind === 'edit') {
      await checkpoint.put({ ...baseCheckpoint, state: 'pendingEdit', attempts: prevAttempts, updatedAt: now() });
    }

    emit('review_guard.verdict', { phase: 'before', decision: 'allow' });
    return {
      lockArgs: true,
      ...(warnings.length > 0 ? { notes: [formatFindings(warnings)] } : {}),
      meta: {
        guardPin: pin,
        guardDraftSha256: draftSha256,
        guardPolicyRevision: matched.policyRevision,
        guardTargetKey: input.target.key,
        guardTransitionId: transitionId,
      },
    };
  };

  async function after(input: ReviewGuardAfterInput): Promise<PoOperationAfterResult | void> {
    const { event, owner, signal } = input;
    const targetKey = input.target.key;
    if (event.outcome !== 'pending' && event.outcome !== 'executed') return;
    const meta = event.beforeMeta as
      | {
          guardDraftSha256?: string;
          guardPolicyRevision?: string;
          guardTransitionId?: string;
        }
      | undefined;
    let existing: GuardTargetCheckpoint | undefined;
    let policyRevision = meta?.guardPolicyRevision;
    let draftSha256 = meta?.guardDraftSha256;
    let transitionId = meta?.guardTransitionId;
    const save = (state: GuardTargetCheckpoint['state'], attempts: number, fields?: Partial<GuardTargetCheckpoint>) =>
      options.checkpoints.upsertTarget(owner, {
        targetKey,
        state,
        policyRevision: policyRevision ?? existing?.policyRevision ?? '',
        ...(draftSha256 === undefined ? {} : { draftSha256 }),
        ...(transitionId ? { transitionId } : {}),
        attempts,
        updatedAt: now(),
        ...fields,
      });
    const hold = async (code: string, reason: string) => {
      await save('held', existing?.attempts ?? 0);
      return { block: { code, reason } };
    };

    try {
      existing = await options.checkpoints.getTarget(owner, targetKey);
      if (meta?.guardTransitionId && existing?.transitionId && meta.guardTransitionId !== existing.transitionId) {
        if (event.outcome === 'executed') {
          return {
            block: {
              code: 'review/after-stale',
              reason: 'The effect ran, but a newer guard transition owns this target. Its checkpoint was not changed.',
            },
          };
        }
        return;
      }
      transitionId ??= existing?.transitionId;
      if (event.outcome === 'pending') {
        if (event.pendingApproval && (policyRevision !== undefined || existing !== undefined)) {
          const state =
            existing?.state === 'held' || existing?.state === 'pendingEdit' ? existing.state : 'pendingApproval';
          await save(state, existing?.attempts ?? 0, {
            pin: event.pendingApproval.pin,
            approvalId: event.pendingApproval.approvalId,
            ...(existing?.acceptedDraftSha256 ? { acceptedDraftSha256: existing.acceptedDraftSha256 } : {}),
          });
        }
        return;
      }

      const captured = await event.capture?.();
      const facts = captured?.facts ?? input.facts ?? event.facts ?? {};
      const content = captured?.content ?? input.content ?? { text: event.content?.text ?? '' };
      draftSha256 = await sha256Hex(content.text);
      const matchInput = {
        subject: input.subject,
        phase: 'after' as const,
        facts,
        ...(input.rules ? { rules: input.rules } : {}),
      };
      const matched = await options.review.matchRules(matchInput);
      policyRevision = matched.policyRevision;
      if (!matched.policyReadable) {
        return await hold('review/policy-unreadable', 'The effect ran, but review policy is unreadable. Target held.');
      }
      const result = await options.review.review(
        { ...matchInput, content, ...freshness(input, 'after'), ...(input.model ? { model: input.model } : {}) },
        signal ?? new AbortController().signal,
      );
      signal?.throwIfAborted();
      if (result.policyReadable === false) {
        return await hold(
          'review/policy-unreadable',
          'The effect ran, but review policy became unreadable. Target held.',
        );
      }
      if (result.policyRevision !== undefined && result.policyRevision !== policyRevision) {
        return await hold(
          'review/policy-changed',
          'The effect ran, but review policy changed during the after-check. Target held.',
        );
      }
      const blocking = result.findings.filter((f) => f.severity === 'error' || f.severity === 'human');
      if (blocking.length > 0) {
        return await hold(
          'review/after-rejected',
          `Rendered result failed review:\n${formatReviewFeedback(blocking, result.freshness?.budgets ?? [])}`,
        );
      }
      const warnings = result.findings.filter((f) => f.severity === 'warn');
      const notes = warnings.length > 0 ? [formatFindings(warnings)] : undefined;
      await save('clean', 0, { acceptedDraftSha256: draftSha256 });
      return notes && { notes };
    } catch {
      if (event.outcome === 'pending') {
        return {
          block: { code: 'review/checkpoint-unavailable', reason: 'Guardrail checkpoint is unavailable. Nothing ran.' },
        };
      }
      try {
        return await hold('review/after-unavailable', 'The effect ran, but the after-check failed. Target held.');
      } catch {
        return {
          block: {
            code: 'review/after-unavailable',
            reason:
              'The effect ran, but the after-check and checkpoint write failed. Inspect the target before retrying.',
          },
        };
      }
    }
  }

  return {
    sessionId: options.sessionId,
    async before(input) {
      const signal = input.signal ?? new AbortController().signal;
      let checkpointFailed = false;
      const checkpoint = async <A>(run: () => Promise<A>) => {
        try {
          return await run();
        } catch (error) {
          checkpointFailed = true;
          throw error instanceof Error ? error : new Error('Guardrail checkpoint is unavailable.', { cause: error });
        }
      };
      try {
        return await transition(input.owner, input.target.key, signal, async () => {
          const result = await before(input, signal, {
            get: () => checkpoint(() => options.checkpoints.getTarget(input.owner, input.target.key)),
            put: (entry) => checkpoint(() => options.checkpoints.upsertTarget(input.owner, entry)),
          });
          signal.throwIfAborted();
          return result;
        });
      } catch {
        signal.throwIfAborted();
        return {
          block: checkpointFailed
            ? { code: 'review/checkpoint-unavailable', reason: 'Guardrail checkpoint is unavailable. Nothing ran.' }
            : { code: 'review/guard-unavailable', reason: 'Guardrail verification failed. Nothing ran.' },
        };
      }
    },
    after(input) {
      // An executed effect still needs protective state even if its caller cancelled.
      return transition(input.owner, input.target.key, new AbortController().signal, () => after(input));
    },
    clearTarget(owner, targetKey) {
      return transition(owner, targetKey, new AbortController().signal, () =>
        options.checkpoints.deleteTarget(owner, targetKey),
      );
    },
  };

  function buildApprovalResult(
    input: ReviewGuardBeforeInput,
    entry: GuardTargetCheckpoint,
    matchInput: ReviewMatchRequest,
    signal: AbortSignal,
    summary: string,
  ): PoOperationBeforeResult {
    const { pin, draftSha256, policyRevision, transitionId } = entry;
    if (!pin || !draftSha256 || !transitionId) throw new Error('Missing guard transition.');
    const evidenceRequired = input.evidencePolicy === 'required';
    return {
      approval: {
        requirement: 'human',
        pin,
        describe: async () => {
          const collected = await input.event.evidence?.();
          if (evidenceRequired && (!collected || collected.unavailable || collected.artifacts.length === 0)) {
            throw new Error('Required evidence could not be captured for this approval. Nothing ran.');
          }
          return buildApprovalDescription(input, summary, collected?.artifacts ?? [], evidenceRequired);
        },
        ...(input.verifyLive || input.kind === 'edit'
          ? {
              verifyBeforeSpend: async () => {
                try {
                  if (
                    input.verifyLive &&
                    !(await input.verifyLive({ exact: true, expectedDraftSha256: draftSha256, expectedPin: pin }))
                  )
                    return false;
                  if (input.kind !== 'edit') return !signal.aborted;
                  return await transition(input.owner, input.target.key, signal, async () => {
                    const existing = await options.checkpoints.getTarget(input.owner, input.target.key);
                    if (existing?.transitionId !== transitionId) return false;
                    const matched = await options.review.matchRules(matchInput);
                    if (!matched.policyReadable || matched.policyRevision !== policyRevision) return false;
                    signal.throwIfAborted();
                    await options.checkpoints.upsertTarget(input.owner, {
                      ...existing,
                      state: 'pendingEdit',
                      updatedAt: now(),
                    });
                    return !signal.aborted;
                  });
                } catch {
                  return false;
                }
              },
            }
          : {}),
      },
      meta: {
        guardPin: pin,
        guardDraftSha256: draftSha256,
        guardTargetKey: input.target.key,
        guardPolicyRevision: policyRevision,
        guardTransitionId: transitionId,
      },
    };
  }
}

interface GuardCheckpointAccess {
  get(): Promise<GuardTargetCheckpoint | undefined>;
  put(entry: GuardTargetCheckpoint): Promise<void>;
}
