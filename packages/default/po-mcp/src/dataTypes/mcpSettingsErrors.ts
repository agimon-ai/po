import { Data } from 'effect';

export class SettingsOperationError extends Data.TaggedError('SettingsOperationError')<{ cause: unknown }> {}

export class McpPluginOwnerChanged extends Data.TaggedError('McpPluginOwnerChanged')<{}> {
  override get message(): string {
    return 'This server changed. Nothing was saved. Check workspace servers again before continuing.';
  }
}
