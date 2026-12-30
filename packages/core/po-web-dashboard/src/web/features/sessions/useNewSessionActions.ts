import { t, type LaunchProfileCatalog, type LaunchSelection } from '@agimon-ai/po-core/web';
import { useNavigate } from '@tanstack/react-router';

import { listLaunchProfiles } from '../../lib/hubApi';
import { createGeneralSession, createPlainSession } from '../../stores/newSessionStore';
import { waitForSession } from '../../stores/sessionsStore';

/**
 * Shared ways to finish a new-session dialog: create a plain session in the
 * workspace root, or open one another package created. Both resolve an error
 * message to show, or undefined once the dialog closed and the session is open.
 * `createPlain` takes the launcher's profile choice when its caller holds one;
 * without it the dialog's own draft decides. A workspace-free session has no
 * profile list to offer, so `loadProfiles` exists only for a workspace.
 */
export function useNewSessionActions(
  workspaceId: string | null,
  onClose: () => void,
  hostId?: string,
  onCreated?: (sessionId: string) => void,
) {
  const navigate = useNavigate();

  const openCreated = async (sessionId: string): Promise<string | undefined> => {
    if (!(await waitForSession(sessionId)))
      return t(
        'webDashboard.newSession.notYetVisible',
        'The session was created but has not appeared yet; it will show up in the rail.',
      );
    onCreated?.(sessionId);
    onClose();
    await navigate({ to: '/session/$sessionId', params: { sessionId } });
    return undefined;
  };

  const createPlain = async (name?: string, selection?: LaunchSelection): Promise<string | undefined> => {
    const outcome =
      workspaceId === null
        ? await createGeneralSession(name, hostId, selection)
        : await createPlainSession(workspaceId, name, selection);
    if (!('sessionId' in outcome)) return outcome.error;
    onCreated?.(outcome.sessionId);
    onClose();
    await navigate({ to: '/session/$sessionId', params: { sessionId: outcome.sessionId } });
    return undefined;
  };

  const loadProfiles =
    workspaceId === null
      ? undefined
      : (signal?: AbortSignal): Promise<LaunchProfileCatalog> => listLaunchProfiles(workspaceId, signal);

  return { createPlain, openCreated, ...(loadProfiles === undefined ? {} : { loadProfiles }) };
}
