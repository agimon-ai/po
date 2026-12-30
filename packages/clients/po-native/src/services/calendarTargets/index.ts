import { t } from '@agimon-ai/po-core/native';
import { localHostId, sessionsStore, splitHostId, workspacesStore } from '@agimon-ai/po-web-dashboard/core';

/** Host-owned metadata lets a provider page operate in a calendar-less workspace. */
export function calendarTargetsForSession(sessionId: string) {
  const hostId = splitHostId(sessionId)?.hostId;
  const session = sessionsStore.state.byId[sessionId]?.summary;
  const workspace = session?.workspaceId ? workspacesStore.state.byId[session.workspaceId] : undefined;
  if (!hostId || !session || !workspace || workspace.available === false)
    return {
      status: 'unavailable' as const,
      hostId: hostId ?? 'local',
      items: [],
      message: t(
        'native.calendar.unavailable',
        'This session or workspace is unavailable. Your saved events are unchanged.',
      ),
    };
  const localWorkspaceId = localHostId(hostId, workspace.id);
  return {
    status: 'ok' as const,
    targets: {
      owner: { level: 'session' as const, workspaceId: localWorkspaceId, sessionId: localHostId(hostId, sessionId) },
      workspaces: [
        { id: localWorkspaceId, name: workspace.name || workspace.root, path: workspace.root, active: true },
      ],
      sessions: Object.values(sessionsStore.state.byId).flatMap(({ summary }) =>
        summary.workspaceId === workspace.id
          ? [
              {
                sessionId: localHostId(hostId, summary.id),
                workspaceId: localWorkspaceId,
                name: summary.name,
                asleep: summary.attach !== 'attached',
              },
            ]
          : [],
      ),
    },
  };
}
