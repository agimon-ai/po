import { Data } from 'effect';

export type SessionMcpOAuthErrorCode =
  | 'invalid_client'
  | 'invalid_grant'
  | 'invalid_request'
  | 'unsupported_grant_type';

export class SessionMcpOAuthError extends Data.TaggedError('SessionMcpOAuthError')<{
  readonly code: SessionMcpOAuthErrorCode;
  readonly message: string;
}> {}
