import { Data } from 'effect';

export class DiRealmMismatchError extends Data.TaggedError('DiRealmMismatchError')<{
  readonly packageName: string;
}> {
  readonly code = 'di_realm_mismatch';
  override get message(): string {
    return `${this.packageName}: incompatible DI runtime or cell owner; restart-required`;
  }
}
