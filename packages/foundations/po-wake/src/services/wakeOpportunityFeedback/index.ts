import {
  OPPORTUNITY_FEEDBACK_MAX_HISTORY,
  OPPORTUNITY_FEEDBACK_REASON_MAX_CHARS,
  canTransitionFeedbackState,
  isTerminalFeedbackState,
  validateFeedbackSubmission,
  type WakeOpportunityFeedbackRecord,
} from '../../schemas/wakeOpportunity';
import type { WakeOwner } from '../wakeDeadlines/type';
import type {
  SubmitWakeOpportunityFeedbackInput,
  SubmitWakeOpportunityFeedbackResult,
  TransitionWakeOpportunityFeedbackInput,
  TransitionWakeOpportunityFeedbackResult,
  WakeOpportunityFeedbackService,
  WakeOpportunityFeedbackServiceOptions,
  WakeOpportunityFeedbackStore,
} from './type';

export type {
  SubmitWakeOpportunityFeedbackInput,
  SubmitWakeOpportunityFeedbackResult,
  TransitionWakeOpportunityFeedbackInput,
  TransitionWakeOpportunityFeedbackResult,
  WakeOpportunityFeedbackOpportunityView,
  WakeOpportunityFeedbackService,
  WakeOpportunityFeedbackServiceOptions,
  WakeOpportunityFeedbackStore,
} from './type';

const scopeKey = (owner: WakeOwner): string => JSON.stringify([owner.workspaceId, owner.sessionId]);

function cloneRecord(record: WakeOpportunityFeedbackRecord): WakeOpportunityFeedbackRecord {
  return {
    ...record,
    history: record.history.map((entry) => ({ ...entry })),
  };
}

/**
 * In-memory implementation of `WakeOpportunityFeedbackStore`.
 * Safe across Node and Cloudflare Workers; returns detached clones so callers cannot mutate state.
 */
export function createInMemoryWakeOpportunityFeedbackStore(): WakeOpportunityFeedbackStore {
  const byScope = new Map<string, Map<string, WakeOpportunityFeedbackRecord>>();
  const byRequest = new Map<string, Map<string, string>>();
  const scopeSessions = new Map<string, string>();

  const ensureScope = (owner: WakeOwner) => {
    const key = scopeKey(owner);
    let records = byScope.get(key);
    let requests = byRequest.get(key);
    if (!records || !requests) {
      records = new Map();
      requests = new Map();
      byScope.set(key, records);
      byRequest.set(key, requests);
      scopeSessions.set(key, owner.sessionId);
    }
    return { records, requests };
  };

  return {
    async getById(owner, feedbackId) {
      const record = byScope.get(scopeKey(owner))?.get(feedbackId);
      return record ? cloneRecord(record) : undefined;
    },
    async getByRequestId(owner, requestId) {
      const key = scopeKey(owner);
      const id = byRequest.get(key)?.get(requestId);
      if (!id) return undefined;
      const record = byScope.get(key)?.get(id);
      return record ? cloneRecord(record) : undefined;
    },
    async listForItem(owner, itemId) {
      const records = byScope.get(scopeKey(owner));
      if (!records) return [];
      const result: WakeOpportunityFeedbackRecord[] = [];
      for (const record of records.values()) {
        if (record.itemId === itemId) result.push(cloneRecord(record));
      }
      result.sort((a, b) => a.createdAt - b.createdAt || a.feedbackId.localeCompare(b.feedbackId));
      return result;
    },
    async listAll(owner) {
      const records = byScope.get(scopeKey(owner));
      if (!records) return [];
      return [...records.values()]
        .map(cloneRecord)
        .sort((a, b) => a.createdAt - b.createdAt || a.feedbackId.localeCompare(b.feedbackId));
    },
    async insert(owner, record) {
      const { records, requests } = ensureScope(owner);
      const cloned = cloneRecord(record);
      records.set(cloned.feedbackId, cloned);
      requests.set(cloned.requestId, cloned.feedbackId);
    },
    async update(owner, record) {
      const { records } = ensureScope(owner);
      records.set(record.feedbackId, cloneRecord(record));
    },
    async purgeSession(sessionId) {
      for (const [key, sid] of scopeSessions.entries()) {
        if (sid === sessionId) {
          byScope.delete(key);
          byRequest.delete(key);
          scopeSessions.delete(key);
        }
      }
    },
  };
}

let defaultIdCounter = 0;

function defaultGenerateId(): string {
  defaultIdCounter += 1;
  return `fb-${Date.now()}-${defaultIdCounter}`;
}

function sameSubmissionBinding(
  existing: WakeOpportunityFeedbackRecord,
  submitted: {
    readonly itemId: string;
    readonly itemRevision: string;
    readonly evidenceRevision: string;
    readonly verifiedOwner: string;
    readonly assistant: string;
    readonly note: string;
  },
): boolean {
  return (
    existing.itemId === submitted.itemId &&
    existing.itemRevision === submitted.itemRevision &&
    existing.evidenceRevision === submitted.evidenceRevision &&
    existing.verifiedOwner === submitted.verifiedOwner &&
    existing.assistant === submitted.assistant &&
    existing.note === submitted.note
  );
}

/**
 * Exact-item feedback lifecycle service bound to
 * `(itemId, itemRevision, evidenceRevision, verifiedOwner, assistant)`.
 * Enforces explicit state machine transitions:
 * `submitted -> acknowledged -> addressed -> verified` (or `clarification-needed` / `unable-to-address`).
 * Never silently drops feedback, never expands permissions, and never alters organizational direction.
 */
export function createWakeOpportunityFeedbackService(
  options: WakeOpportunityFeedbackServiceOptions = {},
): WakeOpportunityFeedbackService {
  const store = options.store ?? createInMemoryWakeOpportunityFeedbackStore();
  const generateId = options.generateId ?? defaultGenerateId;

  return {
    async submit(input: SubmitWakeOpportunityFeedbackInput): Promise<SubmitWakeOpportunityFeedbackResult> {
      const validated = validateFeedbackSubmission({
        requestId: input.requestId,
        itemId: input.itemId,
        itemRevision: input.itemRevision,
        evidenceRevision: input.evidenceRevision,
        verifiedOwner: input.verifiedOwner,
        assistant: input.assistant,
        note: input.note,
      });
      if (!validated.ok) {
        return { status: 'invalid_request', error: validated.error };
      }

      const binding = validated.value;
      const existingByRequest = await store.getByRequestId(input.owner, binding.requestId);
      if (existingByRequest) {
        if (existingByRequest.verifiedOwner !== binding.verifiedOwner) {
          return { status: 'forbidden_owner' };
        }
        if (sameSubmissionBinding(existingByRequest, binding)) {
          return { status: 'replayed', record: existingByRequest };
        }
        return { status: 'idempotency_conflict', record: existingByRequest };
      }

      if (options.resolveOpportunity) {
        const opp = await options.resolveOpportunity(input.owner, binding.itemId);
        if (!opp) {
          return { status: 'not_found' };
        }
        if (opp.ownerPrincipal !== binding.verifiedOwner) {
          return { status: 'forbidden_owner' };
        }
        if (opp.itemRevision !== binding.itemRevision || opp.evidenceRevision !== binding.evidenceRevision) {
          return { status: 'stale_revision' };
        }
      }

      const feedbackId = input.feedbackId ?? generateId();
      const record: WakeOpportunityFeedbackRecord = {
        feedbackId,
        requestId: binding.requestId,
        itemId: binding.itemId,
        itemRevision: binding.itemRevision,
        evidenceRevision: binding.evidenceRevision,
        verifiedOwner: binding.verifiedOwner,
        assistant: binding.assistant,
        note: binding.note,
        state: 'submitted',
        expandsPermissions: false,
        altersOrgDirection: false,
        createdAt: input.now,
        updatedAt: input.now,
        history: [{ state: 'submitted', at: input.now, actor: binding.verifiedOwner }],
      };
      await store.insert(input.owner, record);
      return { status: 'submitted', record };
    },

    async transition(input: TransitionWakeOpportunityFeedbackInput): Promise<TransitionWakeOpportunityFeedbackResult> {
      const existing = await store.getById(input.owner, input.feedbackId);
      if (!existing) {
        return { status: 'not_found' };
      }
      if (existing.verifiedOwner !== input.callerPrincipal) {
        return { status: 'forbidden_owner' };
      }
      if (existing.state !== input.expectedState) {
        return { status: 'state_conflict', record: existing };
      }
      if (!canTransitionFeedbackState(existing.state, input.nextState)) {
        return { status: 'invalid_transition', record: existing };
      }
      if (existing.history.length >= OPPORTUNITY_FEEDBACK_MAX_HISTORY) {
        return { status: 'history_limit_reached', record: existing };
      }

      let reason: string | undefined;
      if (input.reason !== undefined) {
        const trimmed = input.reason.trim();
        if (trimmed.length === 0 || trimmed.length > OPPORTUNITY_FEEDBACK_REASON_MAX_CHARS) {
          return { status: 'invalid_reason', record: existing };
        }
        reason = trimmed;
      }

      const updated: WakeOpportunityFeedbackRecord = {
        ...existing,
        state: input.nextState,
        updatedAt: input.now,
        history: [
          ...existing.history,
          {
            state: input.nextState,
            at: input.now,
            actor: input.actor,
            ...(reason !== undefined ? { reason } : {}),
          },
        ],
      };
      await store.update(input.owner, updated);
      return { status: 'transitioned', record: updated };
    },

    async get(owner, feedbackId, callerPrincipal) {
      const record = await store.getById(owner, feedbackId);
      if (!record) return { status: 'not_found' };
      if (record.verifiedOwner !== callerPrincipal) return { status: 'forbidden_owner' };
      return { status: 'ok', record };
    },

    async listForItem(owner, itemId, callerPrincipal) {
      const all = await store.listForItem(owner, itemId);
      if (all.some((record) => record.verifiedOwner !== callerPrincipal)) {
        return { status: 'forbidden_owner' };
      }
      return { status: 'ok', records: all };
    },

    async listUnresolved(owner, callerPrincipal) {
      const all = await store.listAll(owner);
      return all.filter((record) => record.verifiedOwner === callerPrincipal && !isTerminalFeedbackState(record.state));
    },
  };
}
