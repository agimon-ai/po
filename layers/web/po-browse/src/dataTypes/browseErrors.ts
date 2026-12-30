import { Data } from 'effect';

export class IdentityControlFailure extends Data.TaggedError('IdentityControlFailure')<{ readonly message: string }> {
  override stack = undefined;
}

export class BrowserProviderFailure extends Data.TaggedError('BrowserProviderFailure')<{ readonly cause: unknown }> {}
