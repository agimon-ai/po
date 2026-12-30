import { Data } from 'effect';

/** The check was superseded; not a failure. */
export class StaleCheck extends Data.TaggedError('StaleCheck') {}
