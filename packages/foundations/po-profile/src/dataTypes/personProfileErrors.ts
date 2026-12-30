import { Data } from 'effect';

export class PersonProfileConflictError extends Data.TaggedError('PersonProfileConflictError')<{
  readonly message: string;
}> {
  readonly status = 409;

  constructor(props?: { readonly message?: string }) {
    super({ message: props?.message ?? 'Person changed since it was read' });
  }
}
