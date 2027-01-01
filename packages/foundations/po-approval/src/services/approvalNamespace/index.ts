import type { PoCodemodeCall, PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { Check } from 'typebox/value';

import {
  ApprovalEscalateParametersSchema,
  ApprovalFolderParametersSchema,
  ApprovalWithdrawParametersSchema,
  type ApprovalEscalateParameters,
} from '../../schemas/apiContracts';
import type { ApprovalSession } from '../approvalSession/type';
import type { ApprovalNamespaceOptions } from './type';

export const APPROVAL_WITHDRAW_TOOL = 'approval_withdraw';
export const APPROVAL_ESCALATE_TOOL = 'approval_escalate';
const UNAVAILABLE = 'Approvals are not kept in this session.';

/** The `approval_withdraw` receipt, shared by the direct tool and `approval.withdraw` so both draw the same card. */
export async function withdrawApproval(session: ApprovalSession | undefined, id: string) {
  const withdrawn = await session?.withdraw(id);
  const text =
    session === undefined
      ? UNAVAILABLE
      : withdrawn === undefined
        ? `Approval ${id} is not pending in this session, so there was nothing to withdraw.`
        : `Withdrew approval ${id}. ${withdrawn.operation.name} will not run.`;
  return {
    content: [{ type: 'text' as const, text }],
    details: { approvalId: id, withdrawn: withdrawn !== undefined },
  };
}

/** Shared by `approval.escalate` and the direct `approval_escalate` tool for the nominated highest-authority member. */
export async function escalateApproval(
  session: ApprovalSession | undefined,
  input: unknown,
  meta?: { readonly caller?: 'main' | 'child'; readonly background?: boolean; readonly toolCallId?: string },
) {
  if (session === undefined) throw new Error(UNAVAILABLE);
  if (!Check(ApprovalEscalateParametersSchema, input)) {
    throw new Error(
      'Escalation requires bounded proposal, target, risk, and recommendation fields with no unknown or executable fields.',
    );
  }
  const params = input as ApprovalEscalateParameters;
  const result = await session.escalate({
    ...params,
    ...(meta?.caller === undefined ? {} : { caller: meta.caller }),
    ...(meta?.background === undefined ? {} : { background: meta.background }),
    ...(meta?.toolCallId === undefined ? {} : { toolCallId: meta.toolCallId }),
  });
  const text = result.deduplicated
    ? `Escalation already open (approval ${result.id}). Waiting for the owner's decision; no tool will run automatically.`
    : `Submitted optional escalation (approval ${result.id}) for the owner's decision. No tool will run automatically; keep working meanwhile.`;
  return {
    content: [{ type: 'text' as const, text }],
    details: {
      approvalId: result.id,
      ...(result.deduplicated === true ? { deduplicated: true as const } : {}),
    },
  };
}

const DECLARATIONS = `declare const approval: {
  /** Take back your own pending request. withdrawn is false when it was not pending in this session. */
  withdraw(input: { id: string }): Promise<{ approvalId: string; withdrawn: boolean }>;
  /**
   * Add evidence to your own pending request so the person decides better. Appends only; the request itself never
   * changes. Labels show as "Agent evidence: <label>". The card holds at most 12 details (note counts as one) and
   * 8 artifacts in total, including the original ones; over the limit nothing is added. The person re-checks the
   * card afterwards.
   */
  attachEvidence(input: {
    id: string;
    /** At most 300 characters. */
    note?: string;
    /** label at most 44 characters, value at most 300. */
    details?: { label: string; value: string }[];
    /** Paths relative to this session's artifact folder; label at most 44 characters. */
    artifacts?: { path: string; label: string }[];
    /**
     * Optional self-contained HTML report (.html or .htm, under 2 MiB, inline CSS, no scripts or network). Sets or
     * replaces the card's report; its label shows as written. Not counted in the 8 artifacts.
     */
    report?: { path: string; label: string };
  }): Promise<{ approvalId: string; revision: number; folder?: string }>;
  /**
   * Create the approvals/<folder>/ bundle for your own pending request: summary.md, the report and evidence you
   * attached. Original request files are listed, never copied. Keeps the revision, so the card is not made stale.
   * Refused for owner-only requests such as escalations.
   */
  folder(input: { id: string }): Promise<{ approvalId: string; folder: string }>;
  /**
   * Request an optional decision-only human approval card for a risky action outside required integration gates.
   * Only the main foreground agent currently occupying the chart's nominated delegationAuthorityWorkspaceId seat may
   * call this. Approval never executes tools or mints grants; the owner's approve/deny decision and optional note are
   * delivered back to this session.
   */
  escalate(input: {
    /** Short title describing the proposed risky decision (max 160 chars). */
    proposal: string;
    /** Affected system, repository, customer, or scope (max 300 chars). */
    target: string;
    /** Key risk, blast radius, or irreversibility impact (max 300 chars). */
    risk: string;
    /** Recommended decision and concise rationale (max 600 chars). */
    recommendation: string;
    /** What happens if this stays undecided (max 300 chars). */
    impact?: string;
    /** Up to 5 things already tried; shown as one row of at most 300 chars. */
    tried?: string[];
    /** Optional supporting note, details, and session-relative artifacts pinned as immutable snapshots. */
    evidence?: {
      note?: string;
      details?: { label: string; value: string }[];
      artifacts?: { path: string; label: string }[];
    };
    /** Optional self-contained HTML report (.html or .htm, under 2 MiB). Stays with the host owner, never in approvals/. */
    report?: { path: string; label: string };
    /** Work-item references, not authority. expiresAt is a Unix millisecond deadline. */
    taskId?: number;
    dispatchKey?: string;
    dormantSeatWorkspaceId?: string;
    expiresAt?: number;
    /** Optional deduplication key so retries do not create duplicate cards. */
    idempotencyKey?: string;
  }): Promise<{ approvalId: string; deduplicated?: true }>;
};`;

const copy = (input: unknown): Record<string, unknown> =>
  typeof input === 'object' && input !== null && !Array.isArray(input)
    ? (JSON.parse(JSON.stringify(input)) as Record<string, unknown>)
    : {};

/** The agent's own surface over this session's approvals. Deciding stays with the person. */
export function createApprovalNamespace(options: ApprovalNamespaceOptions): PoCodemodeNamespace {
  return {
    name: 'approval',
    // Every member acts on this session's own approval requests.
    access: { caller: 'main', effect: 'session' },
    summary:
      'Withdraw your own pending approval request, attach evidence or a report to it, bundle it into an approvals folder, or (when nominated as delegation authority) request an optional decision-only human escalation.',
    declarations: DECLARATIONS,
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('The approval namespace belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const call = async <T>(
        name: string,
        input: unknown,
        perform: () => Promise<{ value: T; result: NonNullable<PoCodemodeCall['result']> }>,
        tool?: string,
      ): Promise<T> => {
        const started = Date.now();
        const base = { name, args: copy(input) };
        try {
          run.signal.throwIfAborted();
          if (disposed) throw new Error('This exec run has ended. Nothing changed.');
          if (run.caller !== 'main') throw new Error('Approval requests belong to the main agent.');
          const { value, result } = await perform();
          if (tool !== undefined) run.record?.({ ...base, tool, ok: true, ms: Date.now() - started, result });
          return JSON.parse(JSON.stringify(value)) as T;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (tool !== undefined)
            run.record?.({
              ...base,
              tool,
              ok: false,
              ms: Date.now() - started,
              error: message,
              result: { content: [{ type: 'text', text: message }] },
            });
          throw error instanceof Error ? error : new Error(message, { cause: error });
        }
      };
      return {
        withdraw: (input: unknown) =>
          call(
            'approval.withdraw',
            input,
            async () => {
              if (!Check(ApprovalWithdrawParametersSchema, input))
                throw new Error('Provide the approval id to withdraw.');
              const result = await withdrawApproval(options.current(), input.id);
              return { value: result.details, result };
            },
            APPROVAL_WITHDRAW_TOOL,
          ),
        attachEvidence: (input: unknown) =>
          call('approval.attachEvidence', input, async () => {
            const session = options.current();
            if (session === undefined) throw new Error(UNAVAILABLE);
            const record = await session.attachEvidence(input);
            const folder = record.description.artifactFolder;
            const value = {
              approvalId: record.id,
              revision: record.revision,
              ...(folder === undefined ? {} : { folder }),
            };
            return { value, result: { content: [{ type: 'text', text: JSON.stringify(value) }], details: value } };
          }),
        folder: (input: unknown) =>
          call('approval.folder', input, async () => {
            const session = options.current();
            if (session === undefined) throw new Error(UNAVAILABLE);
            if (!Check(ApprovalFolderParametersSchema, input)) throw new Error('Provide the approval id.');
            const folder = await session.folder(input.id);
            const value = { approvalId: input.id, folder };
            return { value, result: { content: [{ type: 'text', text: JSON.stringify(value) }], details: value } };
          }),
        escalate: (input: unknown) =>
          call(
            'approval.escalate',
            input,
            async () => {
              if (run.background === true) {
                throw new Error('Optional escalations must be submitted from a foreground main-agent run.');
              }
              const result = await escalateApproval(options.current(), input, {
                caller: run.caller === 'fork-readonly' ? 'child' : run.caller,
                ...(run.background === undefined ? {} : { background: run.background }),
                ...(run.toolCallId === undefined ? {} : { toolCallId: run.toolCallId }),
              });
              return { value: result.details, result };
            },
            APPROVAL_ESCALATE_TOOL,
          ),
      };
    },
  };
}
