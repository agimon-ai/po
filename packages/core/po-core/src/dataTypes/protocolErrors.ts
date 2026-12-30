import { Data } from 'effect';

import type { ProtocolErrorPayload } from '../schemas/protocol';

export class PoProtocolError extends Data.Error<{
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
}> {
  readonly _tag: 'PoProtocolError' | 'PoProtocolValidationError' = 'PoProtocolError';
  override get name(): string {
    return this._tag;
  }
  constructor(payload: ProtocolErrorPayload) {
    super({
      code: payload.code,
      message: payload.message,
      retryable: payload.retryable ?? false,
    });
  }
}

export class PoProtocolValidationError extends PoProtocolError {
  override readonly _tag = 'PoProtocolValidationError' as const;
  constructor(props: { readonly channel: string; readonly details: string }) {
    super({ code: 'INVALID_MESSAGE', message: `Invalid message on ${props.channel}: ${props.details}` });
  }
}
