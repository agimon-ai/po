import { Data } from 'effect';

/** A refusal the caller can act on, as opposed to storage failing: an HTTP caller answers 400, 404 or 409 by `kind`. */
export class ProfileScriptRefusal extends Data.TaggedError('ProfileScriptRefusal')<{
  readonly kind: 'invalid' | 'missing' | 'conflict';
  readonly message: string;
}> {}
