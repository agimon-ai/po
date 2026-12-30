import { Data } from 'effect';

/** A plugin document kind breaks the `<pkg-prefix>.<name>` rule or claims `po.*` without the core flag. */
export class PluginDocKindError extends Data.TaggedError('PluginDocKindError')<{
  readonly message: string;
  readonly kind: string;
  readonly owner: string;
}> {}
