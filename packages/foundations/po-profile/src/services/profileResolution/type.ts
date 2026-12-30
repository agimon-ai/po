import type { PoAppliedProfileIdentity } from '@agimon-ai/po-core/hubChannel';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';

import type { ProfileScope } from '../profileSources/type';

/**
 * What launched the session asked for.
 *
 * `unspecified` lets a workspace default apply, `named` asks for one profile, and `none` is an explicit choice
 * of no profile that no default may override.
 */
export type ProfileIntent =
  | { readonly kind: 'unspecified' }
  | { readonly kind: 'named'; readonly name: string }
  | { readonly kind: 'none' };

/** Why a session started without the profile it was meant to have. */
export interface InitialProfileWarning {
  readonly code: 'timeout' | 'missing' | 'source-failed' | 'invalid-default';
  /** The profile name that was asked for, or that a source offered as the default. */
  readonly requested?: string;
}

/**
 * The finished decision about a session's first profile. It holds names only: never a profile definition,
 * environment or credential, so it is safe to hand across a process boundary and to log.
 */
export interface InitialProfileOutcome {
  readonly intent: ProfileIntent;
  /** A saved named profile must not degrade to an anonymous session. */
  readonly required?: true;
  readonly workspaceId?: string;
  /** Absent means the session starts without a profile. */
  readonly resolvedProfile?: string;
  /** Non-secret provenance expected for the staged profile; never logged. */
  readonly expectedOwner?: PoAppliedProfileIdentity;
  readonly warning?: InitialProfileWarning;
}

export interface ResolveInitialProfileOptions {
  readonly invocation?: typeof PoInvocation.Service;
  readonly intent: ProfileIntent;
  readonly required?: true;
  /** Manual reopen only: wait through catalog changes until the saved name appears or the deadline passes. */
  readonly waitForProfile?: true;
  /** A source default applies only with a workspace id. */
  readonly scope?: ProfileScope;
  /** Aborting rejects the resolution; it is the owning session going away. */
  readonly signal: AbortSignal;
  /** The one absolute budget for every wait. Defaults to ten seconds. */
  readonly timeoutMs?: number;
  /** A catalog read shares its deadline with resolution and owns disposal. */
  readonly deadline?: Deadline;
}

/** What a single wait inside the deadline came to. */
export type DeadlineResult<T> =
  | { readonly status: 'done'; readonly value: T }
  | { readonly status: 'failed'; readonly cause: unknown }
  | { readonly status: 'timeout' };

/** One absolute deadline that every wait of a resolution shares. */
export interface Deadline {
  /** Aborts when the deadline passes, the caller aborts, or the deadline is disposed. */
  readonly signal: AbortSignal;
  /** Runs `start` and waits for it. A throw or rejection is `failed`; a late result changes nothing. */
  within<T>(start: (signal: AbortSignal) => Promise<T> | T): Promise<DeadlineResult<T>>;
  /** Clears the timer and the listeners. Always call it. */
  dispose(): void;
}
