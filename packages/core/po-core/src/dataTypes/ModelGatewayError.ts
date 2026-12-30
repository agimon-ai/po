import { Data } from 'effect';

const PO_PROTOCOL_ERROR = Symbol.for('po/protocol-error');

/**
 * Why a call ended without a provider answer: the gateway refused, the host cancelled or the link closed. Its text is
 * written for the caller, so it crosses the wire as a protocol error with the code `failed` it always had.
 */
export class ModelGatewayError extends Data.TaggedError('ModelGatewayError')<{
  readonly message: string;
}> {
  readonly code = 'failed' as const;
  readonly reason: string | undefined = undefined;
  readonly [PO_PROTOCOL_ERROR] = true;
}
