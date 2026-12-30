import {
  PoHubParentUnavailableError,
  type PoHubCreatorResolution,
  type PoHubSessionScope,
} from '@agimon-ai/po-core/hubChannel';

import type {
  CalendarLauncher,
  CalendarLauncherOptions,
  CalendarLaunchOrigin,
  CalendarLaunchPlacement,
  CalendarLaunchRequest,
} from './type';

/** One Node launch path for the dispatcher and the same-host pinned central worker. */
export function createCalendarLauncher({ sessions, hostId, validateCwd }: CalendarLauncherOptions): CalendarLauncher {
  const resolveCreator = async (
    workspaceId: string,
    origin: CalendarLaunchOrigin,
  ): Promise<PoHubCreatorResolution | undefined> => {
    const host = hostId?.();
    if (!origin.trusted || !host || !sessions.resolveCreator) return undefined;
    const { createdBy } = origin;
    // A recorded creator must come from this host.
    const recorded = createdBy?.hostId === host && createdBy.workspaceId === workspaceId ? createdBy : undefined;
    if (!recorded) return undefined;
    return sessions.resolveCreator({
      workspaceId,
      creatorSessionId: recorded.sessionId,
      ...(recorded.profile ? { profile: recorded.profile } : {}),
      ...(recorded.personKey ? { personKey: recorded.personKey } : {}),
    });
  };
  const place = async ({
    workspaceId,
    cwd,
    name,
    selection,
    startedByOf,
    origin,
  }: CalendarLaunchRequest): Promise<CalendarLaunchPlacement> => {
    const base = {
      cwd,
      name,
      sessionProvenance: 'calendar',
      interaction: 'unattended' as const,
      ...(selection ? { selection } : {}),
    };
    const parent = origin ? await resolveCreator(workspaceId, origin) : undefined;
    // The run is told to whoever the host verified last, in the workspace it was placed in; never a guess.
    let recipient = parent;
    const placed = (session: PoHubSessionScope): CalendarLaunchPlacement => ({
      session,
      ...(recipient ? { recipient: { sessionId: recipient.sessionId, workspaceId } } : {}),
    });
    if (parent && validateCwd) {
      await validateCwd({ workspaceId, cwd });
      // Re-read just before the launch so a creator closed meanwhile is not named as a parent.
      const current = await resolveCreator(workspaceId, origin!);
      recipient = current;
      if (current?.sessionId === parent.sessionId) {
        // The host checks and captures the parent before creating a child. Only that pre-create refusal permits fallback.
        try {
          const session = await sessions.create({
            ...base,
            parentSessionId: parent.sessionId,
            requiredParentWorkspaceId: workspaceId,
          });
          const scope = sessions.scopes?.().find((entry) => entry.sessionId === session.sessionId);
          if (session.workspaceId !== workspaceId || (scope && scope.parentSessionId !== parent.sessionId)) {
            await sessions.close(session.sessionId);
            throw new Error('Calendar nested launch did not attach to its creator');
          }
          return placed(session);
        } catch (error) {
          if (!(error instanceof PoHubParentUnavailableError)) throw error;
          // The parent was refused before anything was created; the verified creator is still who hears of it.
          recipient = parent;
        }
      }
    }
    return placed(
      await sessions.create({
        ...base,
        workspaceId,
        // The host gives the new session its owning session's recorded starter; Calendar names no person.
        ...(startedByOf ? { startedByOf } : {}),
      }),
    );
  };
  return {
    resolveCreator,
    place,
    launch: async (request) => (await place(request)).session,
  };
}
