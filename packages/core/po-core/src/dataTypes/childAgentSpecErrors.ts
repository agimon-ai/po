import { Data } from 'effect';

export class UnknownChildPluginError extends Data.TaggedError('UnknownChildPluginError')<{
  readonly plugin: string;
  readonly installed: readonly string[];
}> {
  override get message(): string {
    const installed = this.installed.length === 0 ? '(none)' : this.installed.join(', ');
    return `Unknown child plugin '${this.plugin}'. Installed: ${installed}`;
  }
}
