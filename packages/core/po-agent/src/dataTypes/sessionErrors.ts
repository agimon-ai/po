import { Data } from 'effect';

import type { ConversationId } from '../services/session/types';

/**
 * A transaction read a table after its first table write, or admitted a submission (`submit(tx, draft)`) after it. Read
 * every required row, and admit, before writing.
 */
export class ReadAfterWrite extends Data.TaggedError('ReadAfterWrite')<{
  /** `operation` names the call, such as `Tx.task()`. */
  readonly operation: string;
}> {
  override get message(): string {
    return `${this.operation} cannot read tables after the first table write`;
  }
}

/**
 * A Storage read rejected an invalid request, such as an unknown conversation or a cursor from another scan, with no
 * durable effect. Unlike any other error a Storage throws, it fails only that read, not the Session; from `commit()` it is
 * fatal like any other.
 */
export class StorageRequestError extends Data.TaggedError('StorageRequestError')<{
  readonly message: string;
}> {}

/** A Storage call failed; `cause` is what the backend threw. Fatal to the Session from `commit()` or `mintId()`. */
export class StorageError extends Data.TaggedError('StorageError')<{
  readonly message: string;
  readonly cause: unknown;
}> {}

/** Work stopped because its caller's context or a conversation abort cancelled it. */
export class AbortedError extends Data.TaggedError('AbortedError')<{
  readonly message: string;
  readonly reason?: unknown;
}> {}

/** A control subscriber fell behind its soft queue limits (`maxQueueDepth`, `maxQueueBytes`). */
export class OverloadError extends Data.TaggedError('OverloadError')<{
  readonly message: string;
  readonly depth: number;
  readonly estimatedBytes: number;
}> {}

/** A record the caller named does not exist. */
export class NotFoundError extends Data.TaggedError('NotFoundError')<{
  readonly message: string;
  readonly id: string;
}> {}

/**
 * The Session failed, so nothing runs or commits any more. It fails when a Storage method throws, a commit cannot be
 * adopted, or the Harness's own bookkeeping throws (a scheduler commit, an internal commit listener, a registry whose
 * `snapshot()` throws). `cause` is that first error. Reopen the Session; reopening recovers from what was committed.
 */
export class SessionFailed extends Data.TaggedError('SessionFailed')<{
  readonly cause: unknown;
}> {
  override get message(): string {
    return 'Session failed after a storage error; close and reopen it';
  }
}

/**
 * The Harness was opened read-only (`HarnessOptions.readOnly`): a commit with writes, or a call that would run tasks, was
 * refused. Nothing was written, and the Harness stays usable for reads.
 */
export class ReadOnlySession extends Data.TaggedError('ReadOnlySession')<{
  readonly what: string;
}> {
  override get message(): string {
    return `Read-only Harness: ${this.what} refused`;
  }
}

/** A submission reached a busy conversation and was not admitted. */
export class ConversationBusy extends Data.TaggedError('ConversationBusy')<{
  readonly conversationId: ConversationId;
}> {
  override get message(): string {
    return `Conversation ${this.conversationId} is busy`;
  }
}

/** An input with `whenIdle: "reject"` reached an idle conversation and was not admitted. */
export class ConversationIdle extends Data.TaggedError('ConversationIdle')<{
  readonly conversationId: ConversationId;
}> {
  override get message(): string {
    return `Conversation ${this.conversationId} is idle`;
  }
}

/** A stored document is older than its definition and no migration step reaches the current version. Fails that call only. */
export class DocumentMigrationError extends Data.TaggedError('DocumentMigrationError')<{
  readonly message: string;
  readonly kind: string;
  readonly version: number;
}> {}
