import type { LaunchSelection } from '@agimon-ai/po-core/web';
import { Store } from '@tanstack/store';

import { defaultHostId, qualifyHostId, splitHostId } from '../lib/hostIdentity';
import { createGeneralSessionRequest, createWorkspaceSession } from '../lib/hubApi';
import { applySessionUpsert, waitForSession } from './sessionsStore';
import { applyWorkspaceUpsert } from './workspacesStore';

/** Session creation and workspace admission are distinct requests, even without a workspace id. */
export interface NewSessionState {
  open: boolean;
  kind: 'workspace' | 'general' | 'add-workspace';
  workspaceId: string | null;
  hostId?: string;
}

const initialState: NewSessionState = { open: false, kind: 'add-workspace', workspaceId: null };

export const newSessionStore = new Store<NewSessionState>(initialState);

export function openNewSession(workspaceId: string | null = null): void {
  const kind = workspaceId === null ? 'add-workspace' : 'workspace';
  const current = newSessionStore.state;
  if (current.open && current.kind === kind && current.workspaceId === workspaceId) return;
  resetDraftProfile(workspaceId);
  newSessionStore.setState(() => ({ open: true, kind, workspaceId }));
}

export function openGeneralSession(hostId: string | undefined = defaultHostId()): void {
  const current = newSessionStore.state;
  if (current.open && current.kind === 'general' && current.hostId === hostId) return;
  resetDraftProfile(generalSessionDraftKey(hostId));
  newSessionStore.setState(() => ({
    open: true,
    kind: 'general',
    workspaceId: null,
    ...(hostId === undefined ? {} : { hostId }),
  }));
}

/** Independent drafts per target host, never a selected workspace's draft. */
export function generalSessionDraftKey(hostId?: string): string {
  return `general-session:${hostId ?? ''}`;
}

export function closeNewSession(): void {
  const creating = newSessionStore.state;
  const draftKey = creating.kind === 'general' ? generalSessionDraftKey(creating.hostId) : creating.workspaceId;
  if (draftKey !== null && newSessionDraftStore.state[draftKey]?.pending) return;
  if (draftKey !== null)
    newSessionDraftStore.setState((state) => {
      const next = { ...state };
      delete next[draftKey];
      return next;
    });
  newSessionStore.setState((state) => (state.open ? initialState : state));
}

/** Test seam. */
export function resetNewSessionStore(): void {
  newSessionStore.setState(() => initialState);
  newSessionDraftStore.setState(() => ({}));
}

export interface NewSessionDraft {
  name: string;
  /**
   * The launch profile: undefined until one is chosen (a workspace default may apply), null for an explicit
   * "No profile", otherwise a profile name. Never restored from a past launch.
   */
  profile?: string | null | undefined;
  pending: boolean;
  error: string;
  createdId?: string;
}
export const EMPTY_NEW_SESSION_DRAFT: NewSessionDraft = { name: '', pending: false, error: '' };
export const newSessionDraftStore = new Store<Record<string, NewSessionDraft>>({});

function patchDraft(draftKey: string, update: Partial<NewSessionDraft>): void {
  newSessionDraftStore.setState((state) => ({
    ...state,
    [draftKey]: { ...(state[draftKey] ?? EMPTY_NEW_SESSION_DRAFT), ...update },
  }));
}

export function setNewSessionName(draftKey: string, name: string): void {
  patchDraft(draftKey, { name });
}

export function setNewSessionProfile(draftKey: string, profile: string | null | undefined): void {
  patchDraft(draftKey, { profile });
}

function resetDraftProfile(draftKey: string | null): void {
  if (draftKey !== null && newSessionDraftStore.state[draftKey]?.profile !== undefined)
    setNewSessionProfile(draftKey, undefined);
}

/** The create request's selection: only a made choice is sent, so omission keeps defaults eligible. */
function draftSelection(draft: NewSessionDraft): LaunchSelection | undefined {
  return draft.profile === undefined ? undefined : { profile: draft.profile };
}

/** A remount cannot admit another creation. A visibility retry reuses the already created session. */
export function createPlainSession(
  workspaceId: string,
  name?: string,
  selection?: LaunchSelection,
): Promise<{ sessionId: string } | { error: string }> {
  // A host-qualified workspace answers with its own local session id; qualify it like the rail does.
  return createFromDraft(
    workspaceId,
    name,
    selection,
    (draftName, chosen) =>
      createWorkspaceSession(workspaceId, { name: draftName, ...(chosen === undefined ? {} : { selection: chosen }) }),
    splitHostId(workspaceId)?.hostId,
  );
}

export function createGeneralSession(
  name?: string,
  hostId?: string,
  selection?: LaunchSelection,
): Promise<{ sessionId: string } | { error: string }> {
  return createFromDraft(
    generalSessionDraftKey(hostId),
    name,
    selection,
    (draftName, chosen) =>
      createGeneralSessionRequest({ name: draftName, ...(chosen === undefined ? {} : { selection: chosen }) }, hostId),
    hostId,
  );
}

async function createFromDraft(
  draftKey: string,
  name: string | undefined,
  selection: LaunchSelection | undefined,
  create: (
    name: string | undefined,
    selection: LaunchSelection | undefined,
  ) => ReturnType<typeof createWorkspaceSession>,
  hostId?: string,
): Promise<{ sessionId: string } | { error: string }> {
  const draft = newSessionDraftStore.state[draftKey] ?? EMPTY_NEW_SESSION_DRAFT;
  if (draft.pending) return { error: 'Session creation is already pending.' };
  patchDraft(draftKey, { pending: true, error: '' });
  try {
    let sessionId = draft.createdId;
    if (sessionId === undefined) {
      const outcome = await create((name ?? draft.name).trim() || undefined, selection ?? draftSelection(draft));
      if (!('sessionId' in outcome)) {
        patchDraft(draftKey, { error: outcome.error });
        return outcome;
      }
      sessionId = hostId === undefined ? outcome.sessionId : qualifyHostId(hostId, outcome.sessionId);
      patchDraft(draftKey, { createdId: sessionId });
      if (outcome.workspace !== undefined) applyWorkspaceUpsert({ workspace: outcome.workspace }, hostId);
      if (outcome.session !== undefined) applySessionUpsert({ session: outcome.session }, hostId);
    }
    if (!(await waitForSession(sessionId))) {
      const error = 'The session was created but has not appeared yet; it will show up in the rail.';
      patchDraft(draftKey, { error });
      return { error };
    }
    return { sessionId };
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : String(cause);
    patchDraft(draftKey, { error });
    return { error };
  } finally {
    patchDraft(draftKey, { pending: false });
  }
}
