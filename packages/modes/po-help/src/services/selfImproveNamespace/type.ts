import type { PoHeadlessExecutionContext, PoHeadlessRefreshAxis } from '@agimon-ai/po-core/headless';
import type {
  PoPackageFailureRecord,
  PoSelfImprove,
  PoSelfImproveReloadResult,
  PoSelfImproveSyncResult,
} from '@agimon-ai/po-core/help';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type { ImprovementStore } from '../improvementStore/type';

/** What `propose`, `proposals`, `recordOutcome` and `rollback` need; read at use time so they fail closed when unbound. */
export interface SelfImproveProposalOptions {
  /** The host's `po/fs`; undefined when unbound. */
  readonly fs: () => FileSystem | undefined;
  /** The migrated proposal store over `po/db`; undefined when unbound or not yet migrated. */
  readonly store: () => ImprovementStore | undefined;
  /** The session's config root; every target path is relative to it. */
  readonly path: Path.Path;
  readonly configRoot: string;
  /** Admitted home directory, for validating domains and presets against the merged config. */
  readonly homeDirectory?: string;
  /** Admitted config locator environment (`PO_HOME` only). */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export interface SelfImproveNamespaceOptions {
  readonly sessionId: string;
  readonly service: PoSelfImprove;
  readonly services?: () => import('@agimon-ai/po-core/serverPlugin').BrainServicesSnapshot;
  readonly operationStore?: () => ImprovementStore['operations'];
  readonly operationSuffix?: () => string;
  readonly failures: () => readonly PoPackageFailureRecord[];
  /** Throws unless Help is still on for this session. */
  readonly assertActive: () => void;
  /** Fallback for hosts without bindCompletion; must be called while the submitting request is live. */
  readonly admitMessage?: PoHeadlessExecutionContext['session']['admitMessage'];
  /** Binds outcome delivery while the tool call is live, so the outcome still reaches the agent after the request ends. */
  readonly bindCompletion?: PoHeadlessExecutionContext['session']['bindCompletion'];
  /** Absent where the host cannot offer proposals; those members then refuse. */
  readonly proposals?: SelfImproveProposalOptions;
}

export type SelfImproveScope = 'session' | 'workspace' | 'host';

export interface SelfImproveOperation {
  readonly operationId: string;
  readonly requestedAt?: string;
  readonly packages?: readonly string[];
  readonly receiptWarning?: string;
  readonly scope: SelfImproveScope;
  /** Set on a refresh: the selection axes re-applied from disk. */
  readonly axes?: readonly PoHeadlessRefreshAxis[];
  /** `partial`: applied, but some packages failed and keep their previous build when they had one. */
  readonly state: 'queued' | 'applied' | 'partial' | 'failed';
  readonly result?: PoSelfImproveReloadResult;
  /** Set on a sync: what it staged and whether a reload is recommended. */
  readonly syncResult?: PoSelfImproveSyncResult;
  readonly error?: string;
  /** Why the outcome follow-up could not be admitted, when it was not. */
  readonly undelivered?: string;
}
