import type { PoApprovalFailureCode } from '@agimon-ai/po-core/approval';
import { Data } from 'effect';

export class ApprovalRequestError extends Data.TaggedError('ApprovalRequestError')<{
  readonly message: string;
  readonly status: 400 | 403 | 404 | 409;
  /** Structured reason clients classify without parsing text; 403 and 404 default to forbidden and not_found. */
  readonly code: PoApprovalFailureCode | undefined;
}> {
  constructor(props: {
    readonly message: string;
    readonly status?: 400 | 403 | 404 | 409;
    readonly code?: PoApprovalFailureCode | undefined;
  }) {
    const status = props.status ?? 409;
    const code = props.code ?? (status === 403 ? 'forbidden' : status === 404 ? 'not_found' : undefined);
    super({ message: props.message, status, code });
  }
}

export class ApprovalOperationError extends Data.TaggedError('ApprovalOperationError')<{ readonly cause: unknown }> {}
