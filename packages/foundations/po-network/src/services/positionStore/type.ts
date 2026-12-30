import type { PoPosition, PoPositionRole } from '@agimon-ai/po-core/hubChannel';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';

import type { PositionChartFault } from '../positions/type';

export interface PositionSnapshot {
  /** Rises with every saved change. A decision made on an older chart is refused. */
  readonly revision: number;
  readonly positions: readonly PoPosition[];
}

export interface PositionDraft {
  readonly id: string;
  readonly title: string;
  readonly responsibility?: string;
  readonly workspaceId: string;
  readonly role: PoPositionRole;
  readonly reportsTo?: string;
  readonly lineSuspended?: boolean;
}

export type PositionChange =
  | { readonly kind: 'save'; readonly position: PositionDraft }
  | { readonly kind: 'assign'; readonly positionId: string; readonly sessionId: string | null }
  | { readonly kind: 'retire'; readonly positionId: string };

export interface PositionStoreOptions {
  readonly connection: ScopedPoDbNamespace;
  /** Host-owned marker, read live. Being assigned a position never makes a session trusted. */
  readonly trusted: (sessionId: string) => boolean;
  /** Checks the whole proposed chart, so no saved line can close a loop. */
  readonly fault: (positions: readonly PoPosition[]) => PositionChartFault | undefined;
  readonly now?: () => number;
}

/** Internal storage. The caller must already have proved that the host owner made the change. */
export interface PositionStore {
  read(): Promise<PositionSnapshot>;
  /** Saves every change or none. */
  apply(expectedRevision: number, changes: readonly PositionChange[]): Promise<PositionSnapshot>;
  /** Records one trust change in the order it happened. Losing trust ends the tenure; regaining it starts a new one. */
  trustChanged(sessionId: string, trusted: boolean): Promise<PositionSnapshot>;
}
