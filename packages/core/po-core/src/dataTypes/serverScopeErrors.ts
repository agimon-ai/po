import { Data } from 'effect';

export class SiblingRegistryConflict extends Data.TaggedError('SiblingRegistryConflict')<{
  readonly message: string;
}> {}

export class ReportedReloadFailure extends Data.TaggedError('ReportedReloadFailure')<{
  readonly message: string;
}> {}

export class ExclusiveRetirementIncompleteError extends Data.TaggedError('ExclusiveRetirementIncompleteError')<{
  readonly packageName: string;
}> {
  override get message(): string {
    return `ExclusiveRetirementIncompleteError: Generation still held: ${this.packageName}`;
  }
}
