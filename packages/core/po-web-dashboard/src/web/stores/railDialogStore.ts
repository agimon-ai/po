import { Store } from '@tanstack/store';

import { defaultHostId, splitHostId } from '../lib/hostIdentity';
import {
  addCoordinator,
  createGeneralSessionRequest,
  createProfile,
  type CreateProfileInput,
  createWorkspaceSession,
  restartSession,
  moveSession,
  restoreRemovedSession,
  resumeSession,
  resumeWorkspaceSession,
} from '../lib/hubApi';
import type { RailRestartState } from '../lib/sessionRailModel';
import { applySessionUpsert, sessionsStore, waitForSession } from './sessionsStore';
import { applyWorkspaceUpsert } from './workspacesStore';

/** Which history the resume dialog browses: one session's, or a whole workspace's. */
export type ResumeTarget = { sessionId: string } | { workspaceId: string };

/** Dialog selection survives replacement of the dashboard app. */
export interface RailDialogState {
  resume: ResumeTarget | null;
  sharing: string | null;
  groups: string | null;
  move: { sessionId: string; pending: boolean; error: string } | null;
  /** The add-assistant dialog. Its state keeps the coordinator name from when it only created coordinators. */
  coordinator: {
    workspaceId?: string;
    hostId?: string;
    profile?: string;
    actAsCoordinator?: boolean;
    pending: boolean;
    editingProfile?: boolean;
    profileDraft?: CreateProfileInput;
    profileRevision?: number;
    error: string;
  } | null;
}

const initialState: RailDialogState = { resume: null, coordinator: null, move: null, sharing: null, groups: null };

export const railDialogStore = new Store<RailDialogState>(initialState);

export function openSessionSharing(sessionId: string): void {
  railDialogStore.setState((state) => ({ ...state, sharing: sessionId }));
}
export function closeSessionSharing(): void {
  railDialogStore.setState((state) => ({ ...state, sharing: null }));
}
export function openSessionGroups(sessionId: string): void {
  railDialogStore.setState((state) => ({ ...state, groups: sessionId }));
}
export function closeSessionGroups(): void {
  railDialogStore.setState((state) => ({ ...state, groups: null }));
}
export function openResumeDialog(target: ResumeTarget): void {
  if (resumeDraftStore.state.busy) return;
  resumeDraftStore.setState(() => EMPTY_RESUME_DRAFT);
  railDialogStore.setState((state) => ({ ...state, resume: target }));
}

export function closeResumeDialog(): void {
  if (resumeDraftStore.state.busy) return;
  railDialogStore.setState((state) => (state.resume === null ? state : { ...state, resume: null }));
  resumeDraftStore.setState(() => EMPTY_RESUME_DRAFT);
}

/** Opens the add-assistant dialog for Home without a workspace id, else for that workspace. Capture the destination now, not after a filter or host changes. */
export async function addDashboardCoordinator(
  workspaceId?: string,
  hostId?: string,
  initialProfile?: string,
): Promise<undefined> {
  if (railDialogStore.state.coordinator?.pending) return undefined;
  const target = {
    workspaceId,
    hostId: hostId ?? (workspaceId === undefined ? defaultHostId() : splitHostId(workspaceId)?.hostId),
  };
  railDialogStore.setState((state) => ({
    ...state,
    coordinator: {
      ...target,
      ...(initialProfile === undefined ? {} : { profile: initialProfile }),
      pending: false,
      error: '',
    },
  }));
  return undefined;
}

export function closeCoordinatorProfile(): void {
  railDialogStore.setState((state) => (state.coordinator?.pending ? state : { ...state, coordinator: null }));
}

export function setCoordinatorProfile(profile: string | undefined): void {
  railDialogStore.setState((state) =>
    !state.coordinator || state.coordinator.pending
      ? state
      : {
          ...state,
          coordinator: { ...state.coordinator, profile, error: '' },
        },
  );
}

export function setAssistantActAsCoordinator(actAsCoordinator: boolean): void {
  railDialogStore.setState((state) =>
    !state.coordinator || state.coordinator.pending
      ? state
      : { ...state, coordinator: { ...state.coordinator, actAsCoordinator, error: '' } },
  );
}
export function setCoordinatorProfileForm(open: boolean): void {
  railDialogStore.setState((state) => {
    const draft = state.coordinator;
    if (!draft || draft.pending) return state;
    return {
      ...state,
      coordinator: {
        ...draft,
        editingProfile: open,
        profileDraft: draft.profileDraft ?? { displayName: '', alias: '', preset: 'focused' },
        error: '',
      },
    };
  });
}

export function updateCoordinatorProfileDraft(profileDraft: CreateProfileInput): void {
  railDialogStore.setState((state) =>
    !state.coordinator?.editingProfile || state.coordinator.pending
      ? state
      : { ...state, coordinator: { ...state.coordinator, profileDraft, error: '' } },
  );
}

/** Keep the saved alias, but let the destination catalog confirm that it can launch there. */
export async function saveCoordinatorProfile(): Promise<void> {
  const draft = railDialogStore.state.coordinator;
  if (!draft?.editingProfile || !draft.profileDraft || draft.pending) return;
  railDialogStore.setState((state) => ({ ...state, coordinator: { ...draft, pending: true, error: '' } }));
  const hostId = draft.hostId ?? (draft.workspaceId === undefined ? undefined : splitHostId(draft.workspaceId)?.hostId);
  const result = await createProfile(draft.profileDraft, hostId);
  railDialogStore.setState((state) => ({
    ...state,
    coordinator:
      'error' in result
        ? { ...draft, pending: false, error: result.error }
        : {
            ...draft,
            pending: false,
            error: '',
            editingProfile: false,
            profile: result.name,
            profileRevision: (draft.profileRevision ?? 0) + 1,
          },
  }));
}

/**
 * A coordinator assistant goes through the coordinator route; any other assistant is a plain session with that profile.
 * `coordinatorBlocked` is the reason shown at submit time, so a stale opt-in never asks for a second coordinator.
 */
export async function createAssistantWithProfile(coordinatorBlocked?: string): Promise<void> {
  const draft = railDialogStore.state.coordinator;
  if (!draft?.profile || draft.pending || draft.editingProfile) return;
  railDialogStore.setState((state) => ({ ...state, coordinator: { ...draft, pending: true, error: '' } }));
  const selection = { profile: draft.profile };
  // Only this person's Create assistant action marks the session; the host records it, never the agent.
  const trustedAssistant = true as const;
  const result =
    draft.actAsCoordinator && !coordinatorBlocked
      ? await addCoordinator(draft.workspaceId, draft.hostId, draft.profile, trustedAssistant)
      : draft.workspaceId === undefined
        ? await createGeneralSessionRequest({ selection, bot: trustedAssistant }, draft.hostId)
        : await createWorkspaceSession(draft.workspaceId, { selection, bot: trustedAssistant });
  if (!('error' in result)) {
    const hostId = draft.workspaceId === undefined ? draft.hostId : splitHostId(draft.workspaceId)?.hostId;
    if ('workspace' in result && result.workspace !== undefined)
      applyWorkspaceUpsert({ workspace: result.workspace }, hostId);
    if ('session' in result && result.session !== undefined) applySessionUpsert({ session: result.session }, hostId);
  }
  railDialogStore.setState((state) => ({
    ...state,
    coordinator: 'error' in result ? { ...draft, pending: false, error: result.error } : null,
  }));
}
/** The resume dialog's two lists: saved history, or sessions removed in the last 7 days. */
export type ResumeView = 'history' | 'removed';

export interface ResumeDraft {
  view: ResumeView;
  query: string;
  selectedId: string | null;
  resumedId?: string;
  busy: boolean;
  error: string;
}
const EMPTY_RESUME_DRAFT: ResumeDraft = { view: 'history', query: '', selectedId: null, busy: false, error: '' };
export const resumeDraftStore = new Store<ResumeDraft>(EMPTY_RESUME_DRAFT);
export const railRestartStore = new Store<Record<string, RailRestartState>>({});

export function updateResumeDraft(update: Partial<Pick<ResumeDraft, 'query' | 'selectedId'>>): void {
  if (resumeDraftStore.state.busy) return;
  resumeDraftStore.setState((state) => ({
    ...state,
    ...update,
    ...(update.selectedId === undefined ? {} : { resumedId: undefined }),
  }));
}

/** Switching lists keeps the search text and drops a selection and error that belonged to the other list. */
export function setResumeView(view: ResumeView): void {
  if (resumeDraftStore.state.busy) return;
  resumeDraftStore.setState((state) =>
    state.view === view ? state : { ...state, view, selectedId: null, resumedId: undefined, error: '' },
  );
}

/**
 * Returns a removed session to History and selects it there, so the person
 * resumes it the usual way. A refusal lands in the dialog's error slot.
 */
export async function restoreRemovedThread(workspaceId: string, threadId: string): Promise<boolean> {
  if (resumeDraftStore.state.busy) return false;
  resumeDraftStore.setState((state) => ({ ...state, busy: true, error: '' }));
  try {
    const result = await restoreRemovedSession(workspaceId, threadId);
    if ('error' in result) {
      resumeDraftStore.setState((state) => ({ ...state, error: result.error }));
      return false;
    }
    resumeDraftStore.setState((state) => ({ ...state, view: 'history', selectedId: threadId, resumedId: undefined }));
    return true;
  } finally {
    resumeDraftStore.setState((state) => ({ ...state, busy: false }));
  }
}

export async function resumeDashboardSession(target: ResumeTarget): Promise<string | undefined> {
  const draft = resumeDraftStore.state;
  if (draft.busy || draft.selectedId === null || (!draft.resumedId && sessionsStore.state.byId[draft.selectedId]))
    return;
  resumeDraftStore.setState((state) => ({ ...state, busy: true, error: '' }));
  try {
    let sessionId = draft.resumedId;
    if (sessionId === undefined) {
      const result =
        'workspaceId' in target
          ? await resumeWorkspaceSession(target.workspaceId, draft.selectedId)
          : await resumeSession(target.sessionId, draft.selectedId);
      if ('error' in result) throw new Error(result.error);
      sessionId = result.sessionId;
      resumeDraftStore.setState((state) => ({ ...state, resumedId: sessionId }));
      if (result.session !== undefined) applySessionUpsert({ session: result.session });
    }
    if (!(await waitForSession(sessionId)))
      throw new Error('The thread resumed but has not appeared yet; it will show up in the rail.');
    return sessionId;
  } catch (cause) {
    resumeDraftStore.setState((state) => ({ ...state, error: cause instanceof Error ? cause.message : String(cause) }));
    return undefined;
  } finally {
    resumeDraftStore.setState((state) => ({ ...state, busy: false }));
  }
}

export async function restartDashboardSession(sessionId: string): Promise<void> {
  if (railRestartStore.state[sessionId]?.restarting) return;
  railRestartStore.setState((state) => ({ ...state, [sessionId]: { restarting: true } }));
  try {
    const result = await restartSession(sessionId);
    if ('error' in result) throw new Error(result.error);
    // The hub replaced the socket and may have rebuilt the app. Reload both together.
    globalThis.location.reload();
  } catch (cause) {
    railRestartStore.setState((state) => ({
      ...state,
      [sessionId]: { restarting: false, error: cause instanceof Error ? cause.message : String(cause) },
    }));
  }
}

/** Test seam. */
export function resetRailDialogStore(): void {
  railDialogStore.setState(() => initialState);
  resumeDraftStore.setState(() => EMPTY_RESUME_DRAFT);
  railRestartStore.setState(() => ({}));
}

export function openMoveSessionDialog(sessionId: string): void {
  if (railDialogStore.state.move?.pending) return;
  railDialogStore.setState((state) => ({ ...state, move: { sessionId, pending: false, error: '' } }));
}

export function closeMoveSessionDialog(): void {
  railDialogStore.setState((state) => (state.move?.pending ? state : { ...state, move: null }));
}

export async function moveDashboardSession(workspaceId: string): Promise<void> {
  const draft = railDialogStore.state.move;
  if (!draft || draft.pending) return;
  railDialogStore.setState((state) => ({ ...state, move: { ...draft, pending: true, error: '' } }));
  try {
    const result = await moveSession(draft.sessionId, workspaceId);
    if ('error' in result) throw new Error(result.error);
    // As with restart, refresh the socket and the rebuilt workspace app together.
    globalThis.location.reload();
  } catch (cause) {
    railDialogStore.setState((state) => ({
      ...state,
      move: { ...draft, pending: false, error: cause instanceof Error ? cause.message : String(cause) },
    }));
  }
}
