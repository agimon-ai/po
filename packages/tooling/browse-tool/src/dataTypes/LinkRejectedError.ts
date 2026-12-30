import * as Data from 'effect/Data';

const LINK_REJECTED_MESSAGE = 'Browse link rejected: rebuild the extension or relaunch the browser';

/** The server refused this extension's link token; retrying cannot succeed. */
export class LinkRejectedError extends Data.TaggedError('LinkRejectedError')<{}> {
  override get message(): string {
    return LINK_REJECTED_MESSAGE;
  }
}
