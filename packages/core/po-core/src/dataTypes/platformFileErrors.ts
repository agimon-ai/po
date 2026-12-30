import { Data } from 'effect';

export class FileTooLargeError extends Data.TaggedError('FileTooLargeError')<{
  readonly filePath: string;
  readonly maxBytes: number;
}> {
  override get message(): string {
    return `File exceeds ${this.maxBytes} byte read limit: ${this.filePath}`;
  }
}
