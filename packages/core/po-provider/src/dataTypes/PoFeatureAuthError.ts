import { Data } from 'effect';

import type { PoFeatureAuthFailure } from '../schemas/featureAuth';

/** Credential-free Po feature auth error that survives independently bundled package graphs. */
export class PoFeatureAuthError extends Data.TaggedError('PoFeatureAuthError')<{
  readonly message: string;
  readonly authFailure: PoFeatureAuthFailure;
}> {}
