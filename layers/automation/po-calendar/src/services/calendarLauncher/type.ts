import type {
  PoHubCreatorResolution,
  PoHubSessionScope,
  PoHubSessionSelection,
  PoHubSessionService,
} from '@agimon-ai/po-core/hubChannel';

import type { CalendarCreator, CalendarOwner } from '../../types/calendar';

export interface CalendarLauncherOptions {
  sessions: PoHubSessionService;
  /** This host's id, absent while the host has no verified identity. */
  hostId?: () => string | undefined;
  /** Throws unless the explicit directory belongs to the workspace; a nested launch skips the host's own check. */
  validateCwd?: (target: { workspaceId: string; cwd: string }) => Promise<void>;
}
/** What the launcher may trust about who created an event. */
export interface CalendarLaunchOrigin {
  /** The event was written on this host, or its central origin is this authenticated host. */
  trusted: boolean;
  owner: CalendarOwner;
  createdBy?: CalendarCreator;
}
export interface CalendarLaunchRequest {
  workspaceId: string;
  cwd: string;
  name: string;
  selection?: PoHubSessionSelection;
  /** Top-level fallback owner; the host copies its recorded starter. */
  startedByOf?: string;
  /** Absent means a plain top-level launch. */
  origin?: CalendarLaunchOrigin;
}
/** Where a launch landed and who, if anyone, the host verified to hear of its outcome. */
export interface CalendarLaunchPlacement {
  session: PoHubSessionScope;
  recipient?: { sessionId: string; workspaceId: string };
}
export interface CalendarLauncher {
  /**
   * The trusted creator (or same-profile stand-in) of an event, never woken and never carrying identity.
   * Undefined when nothing is verified, which callers treat as "launch top-level".
   */
  resolveCreator(workspaceId: string, origin: CalendarLaunchOrigin): Promise<PoHubCreatorResolution | undefined>;
  /** Nests under the resolved creator as a child, else launches top-level exactly as before. */
  launch(request: CalendarLaunchRequest): Promise<PoHubSessionScope>;
  /** `launch`, plus the verified recipient of the run's completion notice. */
  place(request: CalendarLaunchRequest): Promise<CalendarLaunchPlacement>;
}
