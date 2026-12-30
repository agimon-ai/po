import { Data } from 'effect';

export class PoServerManifestError extends Data.TaggedError('PoServerManifestError')<{
  readonly packageDir: string;
  readonly detail: string;
}> {
  override get message(): string {
    return `poServer manifest in ${this.packageDir}: ${this.detail}`;
  }
}
