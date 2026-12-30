import { Data } from 'effect';

/** A refusal from `McpSession.supplySecret`, carrying the HTTP status the session API answers with. */
export class McpSecretSupplyError extends Data.TaggedError('McpSecretSupplyError')<{
  readonly status: 400 | 404 | 503;
  readonly message: string;
}> {}
