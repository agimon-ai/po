import type { PoSessionStorageService } from '@agimon-ai/po-persist';

import type { OpenSessionRecord, OpenSessionRegistry } from '../openSessionRegistry';

interface MoveWorkspace {
  readonly id: string;
  readonly root: string;
  readonly available?: boolean;
  readonly sandbox?: string;
  readonly kind?: 'session';
}

interface MoveSession {
  readonly id: string;
  readonly workspaceId?: string;
  readonly parentSessionId?: string;
  readonly sessionProvenance?: string;
  readonly phase?: 'idle' | 'turn' | 'compaction' | 'retry';
}

export interface SessionWorkspaceMoveOptions {
  hub: {
    session(id: string): MoveSession | undefined;
    snapshot(): readonly MoveSession[];
    workspaces(): readonly MoveWorkspace[];
    closeSession(id: string, options: { keepDormant: true }): Promise<void>;
  };
  records: Pick<OpenSessionRegistry, 'list' | 'add'>;
  sessions: PoSessionStorageService;
  /** Validate the destination checkout before releasing the source runtime. */
  validateDestination(workspace: MoveWorkspace): Promise<void>;
  /** Reopen this identity in the supplied workspace and durably publish its new record. */
  open(record: OpenSessionRecord, workspace: MoveWorkspace): Promise<void>;
}
