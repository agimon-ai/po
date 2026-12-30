import type { PoApprovalDescription, PoApprovalGrantKey } from './approval';
import type { PoCodemodeEffect, PoOutputDescriptor } from './codemode';
import type { PoLintReviewService } from './lintReview';
import type { PoReviewService } from './review';
import { defineServiceContract } from './serverScope';

/** One intercepted call: a direct headless tool or a code-mode member such as `browser.fill`. */
export interface PoOperationCall {
  /** Trusted in-process Live Browse adapter only. Receipts are never serialized. */
  readonly liveApproval?: {
    readonly liveFenceId: string;
    readonly firstDeadlineAt: number;
    readonly approvalScope: string;
    readonly receipt?: object;
  };
  readonly operation: { readonly kind: 'tool' | 'codemode'; readonly name: string };
  readonly callId: string;
  /** Outer direct tool invocation, used to propagate code-mode turn termination. */
  readonly parentCallId?: string;
  /** Bounded detached observation. Non-JSON values and limits are marked placeholders, never executable arguments. */
  readonly args: readonly unknown[];
  /** Validates explicitly replaced arguments before any effect. Throw to reject a patch. In-process only. */
  readonly validateArgs?: (args: readonly unknown[]) => void;
  readonly caller?: 'main' | 'child';
  readonly background?: boolean;
  readonly interaction?: 'interactive' | 'unattended';
  /** In-process only: set on the host's replay of a person-approved call, so changed arguments are asked again. */
  readonly approvedCall?: { readonly approvalId: string; readonly strictArgs?: boolean };
  readonly environmentBinding?: { readonly profileId: string; readonly generation: number };
  readonly facts?: Readonly<Record<string, string>>;
  readonly content?: { readonly text?: string; readonly inserted?: string; readonly structure?: string };
  /**
   * In-process only, never persisted: rereads the target and resolves false when it is no longer the one `facts`
   * describe. `exact`: the content it would produce must be unchanged too. For hooks that took time to decide.
   */
  readonly recheck?: (exact: boolean) => Promise<boolean>;
  /** In-process only: the rendered result once the call ran, for an `operation_after` review. */
  readonly capture?: () => Promise<PoOperationCapture | undefined>;
  /** In-process only: files saved for an approval card, such as screenshots of the target. */
  readonly evidence?: () => Promise<PoOperationEvidence>;
  /** Host-resolved effect of the called tool or member. Never supplied by namespace code. */
  readonly effect?: PoCodemodeEffect;
  /** Host-resolved output path arguments of the called tool or member. */
  readonly outputs?: readonly PoOutputDescriptor[];
}

export interface PoOperationCapture {
  readonly facts: Readonly<Record<string, string>>;
  readonly content: {
    readonly text: string;
    readonly structure?: string;
    readonly images?: readonly { readonly data: string; readonly mimeType: string }[];
  };
  /** Why part of the capture is missing, such as no screenshot. */
  readonly missing?: string;
}

export interface PoOperationEvidence {
  readonly artifacts: readonly { readonly path: string; readonly label: string }[];
  /** Some evidence could not be saved. */
  readonly unavailable: boolean;
}

/**
 * A hook asks the person before the call runs. Approval mints one single-use grant for this hook, operation and
 * pin; the agent repeats the exact call, every hook runs again and the grant is spent.
 */
export interface PoOperationApproval {
  readonly requirement: 'human' | 'ask';
  /** Canonical key of the exact target and content the person approves. */
  readonly pin: string;
  readonly describe: () => PoApprovalDescription | Promise<PoApprovalDescription>;
  /** Replaces the default pending message, for callers that parse a structured hold. */
  readonly heldMessage?: (approvalId: string) => string;
  /** In-process final-admission check run right before spending a minted grant. Return false to refuse without spending. */
  readonly verifyBeforeSpend?: () => boolean | Promise<boolean>;
}

export interface PoOperationBeforeEvent extends PoOperationCall {
  readonly argsLossy: boolean;
  readonly review?: PoReviewService;
  readonly lint?: PoLintReviewService;
}

export interface PoOperationBeforeResult {
  readonly args?: readonly unknown[];
  /** Locks arguments against later before-hooks; any subsequent argument patch blocks with `operation/reviewed-args-changed`. */
  readonly lockArgs?: true;
  readonly block?: { readonly reason: string; readonly code?: string; readonly terminate?: boolean };
  /** Stops this call and ends the caller's turn. */
  readonly terminate?: boolean;
  readonly approval?: PoOperationApproval;
  readonly notes?: readonly string[];
  /** Passed to this hook's own `operation_after` as `beforeMeta`. */
  readonly meta?: Readonly<Record<string, unknown>>;
}

export type PoOperationOutcome = 'executed' | 'pending' | 'blocked' | 'failed';

export interface PoOperationAfterEvent extends PoOperationCall {
  readonly outcome: PoOperationOutcome;
  readonly result?: unknown;
  readonly review?: PoReviewService;
  readonly lint?: PoLintReviewService;
  readonly beforeMeta?: Readonly<Record<string, unknown>>;
  /** Set only for the hook owner whose approval request transitioned this call to `pending`. */
  readonly pendingApproval?: { readonly approvalId: string; readonly pin: string };
}

/** Applied only when the outcome is `executed`. A block reports the call as failed after it already ran. */
export interface PoOperationAfterResult {
  readonly block?: { readonly reason: string; readonly code?: string; readonly terminate?: boolean };
  readonly terminate?: boolean;
  readonly notes?: readonly string[];
  readonly result?: unknown;
}

export type PoOperationRunResult<T> =
  | {
      readonly status: 'executed';
      readonly value: T;
      readonly notes: readonly string[];
      readonly failure?: string;
      readonly failureCode?: string;
      readonly terminate?: boolean;
    }
  | {
      readonly status: 'blocked';
      readonly reason: string;
      readonly code?: string;
      readonly notes: readonly string[];
      readonly terminate?: boolean;
    }
  | {
      readonly status: 'pending';
      readonly liveGrant?: PoApprovalGrantKey & { readonly approvalId: string };
      readonly approvalId: string;
      readonly reason: string;
      readonly notes: readonly string[];
    };

/** `perform` receives the hook-patched arguments and runs the real call. */
export type PoOperationRunner = <T>(
  call: PoOperationCall,
  perform: (args: readonly unknown[]) => Promise<T>,
  signal?: AbortSignal,
) => Promise<PoOperationRunResult<T>>;

/** The reviewers a session lends every operation hook as `event.review` and `event.lint`. Absent means none. */
export interface PoOperationReviewers {
  readonly review?: PoReviewService;
  readonly lint?: PoLintReviewService;
}

export const PO_OPERATION_REVIEWERS_CONTRACT = defineServiceContract<PoOperationReviewers>()('po/operation-reviewers', {
  scope: 'session',
  description: 'Lend review services to operation hooks as event.review and event.lint.',
});

/** What a namespace that dispatches its own effects tells Help about one operation it emits. */
export interface PoOperationDeclaration {
  /** The `operation.name` hooks receive, such as `browser.fill`. */
  readonly name: string;
  readonly summary: string;
  /** TypeScript of `args`, such as `[text: string]`. */
  readonly args: string;
  /** `facts` keys the call carries when they are known. */
  readonly facts?: readonly string[];
  /** Optional event fields this operation fills in. */
  readonly fields?: readonly ('content' | 'recheck' | 'capture' | 'evidence')[];
}

export { PO_OPERATION_HOOK_DECLARATIONS } from './operationHookDeclarations';
