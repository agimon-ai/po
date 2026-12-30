import { Data } from 'effect';

import type { HostIntelligenceIdentityErrorCode } from '../builders/server/intelligenceAuthority';

export class HostIntelligenceAuthorityError extends Data.TaggedError('HostIntelligenceAuthorityError')<{
  readonly code: HostIntelligenceIdentityErrorCode;
  readonly message: string;
}> {}
