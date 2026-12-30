import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useProfileCatalog } from '@agimon-ai/po-web-components';
import { fetchWithStepUp } from '@agimon-ai/po-web-security/browser';
import { useStore } from '@tanstack/react-store';
import { createElement, type ComponentType, useState } from 'react';

import { listLaunchProfiles } from '../../lib/hubApi';
import { HOST_SLOTS, workspaceSlotFills } from '../../lib/pluginRegistry';
import { assistantCoordinatorBlocked, sessionMoveTarget } from '../../lib/sessionRailModel';
import { closeNewSession, newSessionStore } from '../../stores/newSessionStore';
import {
  closeMoveSessionDialog,
  moveDashboardSession,
  closeCoordinatorProfile,
  closeResumeDialog,
  closeSessionGroups,
  closeSessionSharing,
  createAssistantWithProfile,
  railDialogStore,
  setAssistantActAsCoordinator,
  setCoordinatorProfile,
  setCoordinatorProfileForm,
  updateCoordinatorProfileDraft,
  saveCoordinatorProfile,
  type RailDialogState,
} from '../../stores/railDialogStore';
import { sessionsStore } from '../../stores/sessionsStore';
import { usePluginSlotProps } from '../../stores/usePluginSlotProps';
import { useWebPluginRegistry } from '../../stores/useWebPluginRegistry';
import { workspacesStore } from '../../stores/workspacesStore';
import { SessionSharing } from '../session/SessionSharing';
import { CoordinatorProfileDialog } from './CoordinatorProfileDialog';
import { MoveSessionDialog } from './MoveSessionDialog';
import { NewSessionDialog } from './NewSessionDialog';
import { ResumeSessionDialog } from './ResumeSessionDialog';
import { SessionGroupsDialog } from './SessionGroupsDialog';
import { useNewSessionActions } from './useNewSessionActions';

/** A workspace plugin's replacement for the new-session dialog, handed the host's create helpers. */
function PluginNewSessionDialog({
  component,
  onCreated,
  workspaceId,
  workspaceRoot,
}: {
  onCreated?: (sessionId: string) => void;
  component: ComponentType<WebPluginSlotProps>;
  workspaceId: string;
  workspaceRoot: string;
}) {
  const props = usePluginSlotProps(null);
  const actions = useNewSessionActions(workspaceId, closeNewSession, undefined, onCreated);
  return createElement(component, {
    ...props,
    newSession: { workspaceId, workspaceRoot, close: closeNewSession, requestWithStepUp: fetchWithStepUp, ...actions },
  });
}

function CoordinatorProfilePrompt({ draft }: { draft: NonNullable<RailDialogState['coordinator']> }) {
  const t = useT();
  const [attempt, setAttempt] = useState(0);
  const catalog = useProfileCatalog(
    JSON.stringify([draft.workspaceId, draft.hostId, attempt, draft.profileRevision]),
    (signal) => listLaunchProfiles(draft.workspaceId, signal, draft.hostId),
  );
  const workspacesById = useStore(workspacesStore, (state) => state.byId);
  const workspace = draft.workspaceId === undefined ? undefined : workspacesById[draft.workspaceId];
  const blocked = useStore(sessionsStore, (state) =>
    assistantCoordinatorBlocked(
      draft,
      workspacesById,
      Object.values(state.byId).map(({ summary }) => summary),
    ),
  );
  return (
    <CoordinatorProfileDialog
      profiles={catalog?.profiles ?? []}
      status={catalog?.status ?? 'unavailable'}
      profile={draft.profile}
      workspaceName={
        draft.workspaceId === undefined
          ? undefined
          : (workspace?.name ??
            workspace?.root.split('/').pop() ??
            t('webDashboard.common.thisWorkspace', 'this workspace'))
      }
      actAsCoordinator={draft.actAsCoordinator === true}
      coordinatorBlocked={blocked}
      pending={draft.pending}
      error={draft.error}
      savedProfile={draft.profileRevision ? draft.profile : undefined}
      profileForm={
        draft.editingProfile && draft.profileDraft
          ? {
              value: draft.profileDraft,
              onChange: updateCoordinatorProfileDraft,
              onBack: () => setCoordinatorProfileForm(false),
              onSave: () => {
                void saveCoordinatorProfile();
              },
            }
          : undefined
      }
      onProfile={setCoordinatorProfile}
      onActAsCoordinator={setAssistantActAsCoordinator}
      onNewProfile={() => setCoordinatorProfileForm(true)}
      onCreate={() => {
        void createAssistantWithProfile(blocked);
      }}
      onRetry={() => setAttempt((value) => value + 1)}
      onClose={closeCoordinatorProfile}
    />
  );
}
/**
 * The rail's dialogs that call their own APIs. Rendered beside the template, not
 * inside it, so they open even while a drawer template has its rail closed.
 * Adding a workspace is the template's own dialog. A workspace plugin's
 * `new-session` fill stands in for the host's new-session dialog.
 */
export function SessionRailDialogs({ onCreated }: { onCreated?: (sessionId: string) => void } = {}) {
  const t = useT();
  useWebPluginRegistry();
  const creating = useStore(newSessionStore, (state) => state);
  const workspacesById = useStore(workspacesStore, (state) => state.byId);
  const resume = useStore(railDialogStore, (state) => state.resume);
  const move = useStore(railDialogStore, (state) => state.move);
  const sharing = useStore(railDialogStore, (state) => state.sharing);
  const groups = useStore(railDialogStore, (state) => state.groups);
  const session = useStore(sessionsStore, (state) => (move ? state.byId[move.sessionId]?.summary : undefined));
  const workspaceOrder = useStore(workspacesStore, (state) => state.order);
  const moveTarget = session ? sessionMoveTarget(session, workspacesById, workspaceOrder) : undefined;
  const coordinator = useStore(railDialogStore, (state) => state.coordinator);
  const targetWorkspace = creating.workspaceId === null ? undefined : workspacesById[creating.workspaceId];
  const replacement =
    targetWorkspace === undefined
      ? undefined
      : workspaceSlotFills(targetWorkspace.id, HOST_SLOTS.newSession).find((fill) => fill.component !== undefined);
  return (
    <>
      {sharing ? <SessionSharing key={sharing} sessionId={sharing} onClose={closeSessionSharing} /> : null}
      {groups ? <SessionGroupsDialog key={groups} sessionId={groups} onClose={closeSessionGroups} /> : null}
      {move && session ? (
        <MoveSessionDialog
          key={move.sessionId}
          name={session.name}
          workspaceName={moveTarget?.workspaceName ?? t('webDashboard.common.thisWorkspace', 'this workspace')}
          destinations={moveTarget?.destinations ?? []}
          blocked={!moveTarget || moveTarget.blocked}
          moving={move.pending}
          error={move.error}
          onClose={closeMoveSessionDialog}
          onMove={(workspaceId) => {
            if (
              moveTarget &&
              !moveTarget.blocked &&
              moveTarget.destinations.some((workspace) => workspace.id === workspaceId)
            )
              void moveDashboardSession(workspaceId);
          }}
        />
      ) : null}
      {creating.open && creating.kind === 'general' ? (
        <NewSessionDialog
          onCreated={onCreated}
          key={`general:${creating.hostId ?? ''}`}
          hostId={creating.hostId}
          onClose={closeNewSession}
        />
      ) : creating.open && targetWorkspace !== undefined ? (
        replacement?.component !== undefined ? (
          <PluginNewSessionDialog
            onCreated={onCreated}
            key={`${replacement.pluginId}:${replacement.id}`}
            component={replacement.component}
            workspaceId={targetWorkspace.id}
            workspaceRoot={targetWorkspace.root}
          />
        ) : (
          <NewSessionDialog
            onCreated={onCreated}
            workspaceId={targetWorkspace.id}
            workspaceRoot={targetWorkspace.root}
            onClose={closeNewSession}
          />
        )
      ) : null}
      {coordinator === null ? null : (
        <CoordinatorProfilePrompt
          key={JSON.stringify([coordinator.workspaceId, coordinator.hostId])}
          draft={coordinator}
        />
      )}
      {resume === null ? null : 'sessionId' in resume ? (
        <ResumeSessionDialog sessionId={resume.sessionId} onClose={closeResumeDialog} />
      ) : (
        <ResumeSessionDialog workspaceId={resume.workspaceId} onClose={closeResumeDialog} />
      )}
    </>
  );
}
