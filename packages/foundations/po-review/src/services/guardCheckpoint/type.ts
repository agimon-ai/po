import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

export type GuardTargetState = 'clean' | 'pendingEdit' | 'held' | 'pendingApproval' | 'denied';

export interface GuardTargetCheckpoint {
  readonly targetKey: string;
  readonly state: GuardTargetState;
  readonly policyRevision: string;
  readonly draftSha256?: string;
  readonly acceptedDraftSha256?: string;
  readonly pin?: string;
  readonly approvalId?: string;
  readonly transitionId?: string;
  readonly attempts: number;
  readonly updatedAt: number;
}

export interface GuardOwnerCheckpointFile {
  readonly version: 1;
  readonly sessionId: string;
  readonly owner: string;
  readonly targets: Readonly<Record<string, GuardTargetCheckpoint>>;
}

export interface GuardCheckpointStoreOptions {
  readonly fs: FileSystem;
  readonly path: Pick<Path.Path, 'dirname'>;
  readonly baseDirectory: string;
  readonly sessionId: string;
  readonly now?: () => number;
}

export interface GuardCheckpointStore {
  isQuarantined(owner: string): Promise<boolean>;
  getTarget(owner: string, targetKey: string): Promise<GuardTargetCheckpoint | undefined>;
  upsertTarget(owner: string, entry: GuardTargetCheckpoint): Promise<void>;
  deleteTarget(owner: string, targetKey: string): Promise<void>;
}
