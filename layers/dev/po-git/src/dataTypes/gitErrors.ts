/**
 * Expected failures, kept private to this package.
 *
 * `@agimon-ai/po-core` does not export `invalidRequest` or
 * an expected-error base, so this mirrors po-team's shape rather than
 * reaching across a layer boundary for it. The duplication is deliberate and
 * small; a shared helper would be the better answer only once a third package
 * needs one.
 */

import { Data } from 'effect';
export type PoGitErrorCode =
  | 'invalid_request'
  | 'not_a_repository'
  | 'worktree_exists'
  | 'worktree_not_found'
  | 'worktree_not_owned'
  | 'worktree_peer_unavailable'
  | 'worktree_dirty'
  | 'hub_unavailable'
  | 'spawn_cancelled'
  | 'registry_read_failed'
  | 'registry_write_failed'
  | 'registry_busy'
  | 'task_delivery_failed'
  | 'message_delivery_failed'
  | 'message_too_large'
  | 'git_failed'
  // A read that guards destruction failed; nothing was removed because the state is unknown.
  | 'git_status_failed'
  | 'git_worktree_list_failed'
  // The checkout changed between the person's approval and the replay.
  | 'approval_stale'
  // A subagent called an action that changes worktrees or speaks as the main agent.
  | 'main_agent_only'
  // A merge stopped on conflicts and left the parent mid-merge.
  | 'merge_conflict'
  // The repository opted into Rift but the CLI is not on PATH. Dialogs key their install notice on it.
  | 'rift_missing'
  | 'rift_create_failed'
  | 'rift_remove_failed'
  // Remote auth and sync. Each carries its own recovery line; git's stderr is
  // only ever matched, never shown, because it can carry a token in a URL.
  | 'auth_failed'
  | 'host_key_unknown'
  | 'host_key_changed'
  | 'remote_unreachable'
  | 'repository_not_found'
  | 'push_needs_force'
  | 'push_lease_rejected'
  | 'no_upstream'
  | 'no_remote'
  | 'no_base'
  | 'detached_head'
  | 'rebase_in_progress'
  | 'git_timeout';

export class PoGitExpectedError extends Data.TaggedError('PoGitExpectedError')<{
  readonly code: PoGitErrorCode;
  readonly detail: string;
  readonly retryable: boolean;
  readonly recovery: string;
  readonly cause?: unknown;
}> {
  override get message(): string {
    // The recovery line rides in the message because a tool result is read as
    // text: an error the model cannot act on costs a turn to rediscover.
    return `[${this.code}] ${this.detail}\nRecovery: ${this.recovery}`;
  }
}

/** Raised when a worktree action needs the canonical hub but it is not injected. */
export class HubUnavailableError extends Data.TaggedError('HubUnavailableError')<{
  readonly message: string;
}> {}
