import type { PoPosition, PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';

import type { PositionSessionState, PositionWorkspace } from '../positions/type';
import type { PositionChange, PositionSnapshot } from '../positionStore/type';

/** One session the host stores, live or dormant, with its trust marker read now. */
export interface PositionSession {
  readonly state: PositionSessionState;
  readonly trusted: boolean;
  readonly workspaceId?: string;
  readonly name?: string;
}

export interface PositionServiceOptions {
  readonly connection: ScopedPoDbNamespace;
  readonly session: (sessionId: string) => PositionSession | undefined;
  readonly workspaces: () => readonly PositionWorkspace[];
  readonly onError: (error: unknown) => void;
  readonly now?: () => number;
}

/** The public contract plus the owner-only writes that the route layer guards. */
export interface PositionService extends PoPositionsService {
  snapshot(): PositionSnapshot;
  sessionName(sessionId: string): string | undefined;
  workspaceName(workspaceId: string): string | undefined;
  /** The chart these changes would save. Throws what `apply` would throw, and saves nothing. */
  preview(expectedRevision: number, changes: readonly PositionChange[]): readonly PoPosition[];
  /** The caller must already have proved that the host owner made this change. */
  apply(expectedRevision: number, changes: readonly PositionChange[]): Promise<PositionSnapshot>;
  /** Records a trust change in the order the host reported it. */
  trustChanged(sessionId: string, trusted: boolean): void;
  /** Brings saved tenures in line with the trust markers of sessions the host has finished restoring. */
  reconcile(): void;
  close(): Promise<void>;
}

/** Package-internal. Other packages read positions through `po/positions`, which cannot write. */
export const POSITION_ADMIN_CONTRACT = defineServiceContract<PositionService>()('po-network/position-admin', {
  scope: 'host',
  description: 'Owner-approved org chart writes, used only by the po-network session surface.',
});
