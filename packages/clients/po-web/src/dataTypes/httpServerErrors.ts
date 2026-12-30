import { Data } from 'effect';

export class ProxyFailure extends Data.TaggedError('ProxyFailure')<{ original: unknown }> {}

export class ListenerFailure extends Data.TaggedError('ListenerFailure')<{ original: Error }> {}

/** Distinguishes an oversized client body from an upstream failure in the shared catch. */
export class BodyTooLargeError extends Data.TaggedError('BodyTooLargeError')<{ readonly message: string }> {}

export class BodyBusyError extends Data.TaggedError('BodyBusyError')<{ readonly message: string }> {}
