import type { PoApprovalOperation, PoApprovalPolicy, PoApprovalService } from '../../schemas/approval';

export interface ApprovalGateInput {
  readonly policy: PoApprovalPolicy | undefined;
  readonly operation: PoApprovalOperation;
  /** What `policy.describe` receives. */
  readonly input: unknown;
  /** The full call arguments, saved as JSON and replayed once approved. */
  readonly arguments: unknown;
  readonly argumentFormat?: 'positional';
  readonly environmentBinding?: { readonly profileId: string; readonly generation: number };
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly caller?: 'main' | 'child';
  /** A detached run such as `exec({ background: true })`. */
  readonly background?: boolean;
  /** The host's presence signal, never inferred from provenance or call arguments. */
  readonly interaction?: 'interactive' | 'unattended';
  /** The session's `po/approval`, when bound. */
  readonly service: PoApprovalService | undefined;
  readonly signal?: AbortSignal;
}

export type ApprovalGateResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly code?: string; readonly pending?: undefined }
  | {
      readonly ok: false;
      readonly pending: true;
      readonly approvalId: string;
      readonly reason: string;
      /** The policy asked the turn to end until the person decides. */
      readonly waitForDecision?: true;
    };
