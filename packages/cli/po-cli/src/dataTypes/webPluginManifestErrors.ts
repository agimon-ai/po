import { Data } from 'effect';

import type { PluginManifestField } from '../builders/web/webPluginManifest';

export class WebPluginManifestError extends Data.TaggedError('WebPluginManifestError')<{
  readonly packageDir: string;
  readonly detail: string;
  readonly field?: PluginManifestField;
}> {
  override get message(): string {
    return `${this.field ?? 'poWeb'} manifest in ${this.packageDir}: ${this.detail}`;
  }
}
