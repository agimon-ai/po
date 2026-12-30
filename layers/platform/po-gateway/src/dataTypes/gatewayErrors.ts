import { Data } from 'effect';

/** Carries a gateway transport, validation, or host error through Effect failure channels. */
export class GatewayError extends Data.TaggedError('GatewayError')<{
  readonly cause: unknown;
}> {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

export function asGatewayError(cause: unknown, fallback = 'Gateway operation failed.'): GatewayError {
  if (cause instanceof GatewayError) return cause;
  return new GatewayError({ cause: cause instanceof Error ? cause : new Error(fallback, { cause }) });
}
