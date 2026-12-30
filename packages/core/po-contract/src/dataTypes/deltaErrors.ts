import { Data } from 'effect';

import type { Path, Seg } from '../services/delta';

export class UnsafePathError extends Data.TaggedError('UnsafePathError')<{
  readonly segment: Seg;
}> {
  override get message(): string {
    return `unsafe path segment: ${String(this.segment)}`;
  }
}

export class PathError extends Data.TaggedError('PathError')<{
  readonly path: Path | number;
}> {
  override get message(): string {
    return `unresolvable path: ${JSON.stringify(this.path)}`;
  }
}
