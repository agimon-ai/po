import { Data } from 'effect';

export class SessionSendRefused extends Data.TaggedError('SessionSendRefused')<{ cause: unknown }> {}
