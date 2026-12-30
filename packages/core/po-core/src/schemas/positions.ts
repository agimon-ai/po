import { defineServiceContract } from './serverScope';

/** A lead speaks for its workspace. Everyone else there reports to it unless an explicit line says otherwise. */
export type PoPositionRole = 'lead' | 'member';

/** A job on the org chart. It keeps its objectives, rules, history and reporting line when its holder changes. */
export interface PoPosition {
  readonly id: string;
  readonly title: string;
  readonly responsibility?: string;
  readonly workspaceId: string;
  readonly role: PoPositionRole;
  /** An explicit reporting line. Absent means the workspace structure applies. */
  readonly reportsTo?: string;
  /** A suspended line goes straight to the owner. */
  readonly lineSuspended?: boolean;
  /** The session the owner assigned. Being assigned is not enough to act: see `tenureOpen`. */
  readonly holderSessionId?: string;
  /** Rises each time a holder starts. Work addressed to an earlier tenure can never be answered by a later one. */
  readonly tenure: number;
  /** False once the holder loses trust or is replaced, until a new tenure starts. */
  readonly tenureOpen: boolean;
  readonly revision: number;
  /** When the owner created it. Its duties never reach back before this. */
  readonly createdAt?: number;
}

/** One supervisor on the way up. A coordinator without a recorded position has no `positionId` or `tenure`. */
export interface PoPositionStep {
  readonly workspaceId: string;
  readonly positionId?: string;
  readonly sessionId: string;
  readonly tenure?: number;
  readonly state: 'live' | 'dormant';
}

export interface PoPositionSkip {
  readonly workspaceId: string;
  readonly positionId?: string;
  /** `self` keeps anyone from supervising their own work through a second seat. */
  readonly reason: 'vacant' | 'self';
}

/** Every route ends at the owner. `endedBy` says why no further assistant was asked. */
export interface PoPositionRoute {
  readonly steps: readonly PoPositionStep[];
  readonly skipped: readonly PoPositionSkip[];
  readonly endedBy: 'top' | 'suspended' | 'cycle' | 'unavailable';
}

export type PoPositionCallerCheck =
  | { readonly ok: true; readonly position: PoPosition }
  | {
      readonly ok: false;
      readonly reason: 'not-main' | 'not-assigned' | 'not-trusted' | 'tenure-ended';
    };

/** One record waiting for a position. The text comes from another assistant: treat it as data, not instructions. */
export interface PoPositionInboxItem {
  readonly id: string;
  readonly revision: number;
  readonly kind: 'decision' | 'blocker' | 'report';
  readonly title: string;
}

/** A package that keeps durable records addressed to positions, such as decisions or blockers. */
export interface PoPositionInboxSource {
  readonly id: string;
  /** Items this exact position must handle now. Work it out from the current chart on every call. */
  openFor(position: PoPosition): Promise<readonly PoPositionInboxItem[]>;
}

/** A pointer to waiting work. It carries no item text, because the session reads that itself. */
export interface PoPositionInboxNotice {
  /** Stable per item revision, position and tenure, so a retry never notifies twice. */
  readonly requestId: string;
  readonly kind: PoPositionInboxItem['kind'];
  readonly positionId: string;
  readonly positionTitle: string;
}

export type PoPositionInboxNotify = (notice: PoPositionInboxNotice) => Promise<void>;

export type PoPositionInboxRead =
  | {
      readonly ok: true;
      readonly position: PoPosition;
      readonly items: readonly (PoPositionInboxItem & { readonly source: string })[];
      /** Sources that could not be read. Their items are unknown, not absent. */
      readonly unavailable: readonly string[];
    }
  | Extract<PoPositionCallerCheck, { readonly ok: false }>;

export const PO_POSITIONS_SERVICE = 'po/positions';

/**
 * Host-owned positions. Active direct reporting lines allow messaging, not session starts,
 * repository coordination, communication history or business data.
 */
export interface PoPositionsService {
  list(): readonly PoPosition[];
  /** The position this session is assigned to, whether or not it may act now. */
  positionOf(sessionId: string): PoPosition | undefined;
  /** Checks current trust, assignment and tenure. Call it again inside the transaction that acts on the answer. */
  verifyCaller(caller: { readonly sessionId: string; readonly main: boolean }): PoPositionCallerCheck;
  /** The supervisors above a position, nearest first. */
  route(positionId: string): PoPositionRoute;
  /** What waits for the caller's own position. Needs no messaging permission and shows no other position's items. */
  inbox(caller: { readonly sessionId: string; readonly main: boolean }): Promise<PoPositionInboxRead>;
  registerInboxSource(source: PoPositionInboxSource): { changed(): void; dispose(): void };
  /** The live session's own surface receives a notice for each waiting item. */
  attachInbox(sessionId: string, notify: PoPositionInboxNotify): () => void;
  /** Called after any change to the chart, a holder or a tenure. */
  onChanged(listener: () => void): () => void;
}

export const PO_POSITIONS_CONTRACT = defineServiceContract<PoPositionsService>()(PO_POSITIONS_SERVICE, {
  scope: 'host',
  description: 'Read org chart positions, check who may act for one now, and walk its supervisors up to the owner.',
});
