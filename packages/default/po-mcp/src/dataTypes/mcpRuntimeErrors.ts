import { Data } from 'effect';

export class ContainerStartupError extends Data.TaggedError('ContainerStartupError')<{ cause: unknown }> {}
