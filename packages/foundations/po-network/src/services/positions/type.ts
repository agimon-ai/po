import type { PoPosition } from '@agimon-ai/po-core/hubChannel';

/** The workspace structure a position falls back to when it has no explicit line. */
export interface PositionWorkspace {
  readonly id: string;
  readonly name?: string;
  readonly home: boolean;
  readonly available: boolean;
  readonly reportsTo?: { readonly workspaceId: string; readonly suspended: boolean };
  /** The live or dormant coordinator, used only when the workspace has no recorded lead position. */
  readonly coordinatorSessionId?: string;
}

export type PositionSessionState = 'live' | 'dormant';

export interface PositionChart {
  readonly positions: readonly PoPosition[];
  readonly workspaces: readonly PositionWorkspace[];
  /** Undefined when the session no longer exists. */
  readonly sessionState: (sessionId: string) => PositionSessionState | undefined;
}

export type PositionChartFault =
  | { readonly kind: 'cycle'; readonly positionId: string }
  | { readonly kind: 'unknown-supervisor'; readonly positionId: string }
  | { readonly kind: 'two-leads'; readonly workspaceId: string }
  | { readonly kind: 'holder-taken'; readonly sessionId: string };
