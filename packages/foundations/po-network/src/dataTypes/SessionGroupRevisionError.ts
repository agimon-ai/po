import { Data } from 'effect';

export class SessionGroupRevisionError extends Data.TaggedError('SessionGroupRevisionError')<{
  readonly groupId: string;
  readonly expected: number;
  readonly actual: number;
}> {
  override get message(): string {
    return `Session group '${this.groupId}' revision conflict: expected ${this.expected}, current ${this.actual}.`;
  }
}
