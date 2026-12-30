import { Data } from 'effect';

/** A refusal the route answers with its status rather than a generic failure. */
export class PluginSettingsError extends Data.TaggedError('PluginSettingsError')<{
  readonly message: string;
  readonly status: 400 | 404 | 409 | 413 | 422;
}> {}
