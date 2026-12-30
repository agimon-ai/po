import type { GitAuthConfig } from '../gitAuth/type';
import type { GitInvocation } from '../gitEffect';
import type { GitHost } from '../gitHost';
import type { GitHostCapabilities } from '../gitHostCapabilities';

export interface GitSyncContext {
  signal?: AbortSignal;
  /** Human UI caller only. Agent operations retain the English diagnostic. */
  t?: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;
  /** The session's checkout. */
  cwd: string;
  /** The base the session's worktree was created from, when it owns one. */
  recordedBaseRef?: string;
  /** The workspace's saved auth, read fresh for this one operation. */
  auth: GitAuthConfig;
}

export type GitSyncOutcome = { outcome: 'done' } | { outcome: 'paused'; conflicts: string[] };

export interface GitSync {
  pull(context: GitSyncContext): Promise<GitSyncOutcome>;
  /** `force` is a lease force, sent only after the reader confirmed a rejected push. */
  push(context: GitSyncContext, force: boolean): Promise<GitSyncOutcome>;
  rebase(context: GitSyncContext): Promise<GitSyncOutcome>;
  abortRebase(context: GitSyncContext): Promise<GitSyncOutcome>;
}

export interface GitSyncOptions {
  gitHost?: GitHost;
  invocation?: GitInvocation;
  homeDir: string;
  reapplySparse?: (cwd: string, signal?: AbortSignal) => Promise<void>;
  /** The environment remote calls start from; empty by default. */
  baseEnv?: Record<string, string | undefined>;
  host?: Pick<GitHostCapabilities, 'fs' | 'path' | 'hostRuntime'>;
}
