import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';

import type { SessionSummary } from '../../src/types/hub';
import { useNewSessionActions } from '../../src/web/features/sessions/useNewSessionActions';
import { createGeneralSessionRequest, createWorkspaceSession } from '../../src/web/lib/hubApi';
import {
  closeNewSession,
  createPlainSession,
  createGeneralSession,
  EMPTY_NEW_SESSION_DRAFT,
  generalSessionDraftKey,
  newSessionDraftStore,
  newSessionStore,
  openNewSession,
  openGeneralSession,
  resetNewSessionStore,
  setNewSessionName,
  setNewSessionProfile,
} from '../../src/web/stores/newSessionStore';
import { applySessionUpsert, waitForSession } from '../../src/web/stores/sessionsStore';
import { applyWorkspaceUpsert } from '../../src/web/stores/workspacesStore';

const navigate = vi.hoisted(() => vi.fn());
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }));
vi.mock('../../src/web/lib/hubApi', () => ({ createWorkspaceSession: vi.fn(), createGeneralSessionRequest: vi.fn() }));
vi.mock('../../src/web/stores/sessionsStore', () => ({ waitForSession: vi.fn(), applySessionUpsert: vi.fn() }));
vi.mock('../../src/web/stores/workspacesStore', () => ({ applyWorkspaceUpsert: vi.fn() }));

beforeEach(() => {
  resetNewSessionStore();
  vi.mocked(createWorkspaceSession).mockReset();
  vi.mocked(createGeneralSessionRequest).mockReset();
  vi.mocked(applyWorkspaceUpsert).mockClear();
  vi.mocked(applySessionUpsert).mockClear();
  vi.mocked(waitForSession).mockReset().mockResolvedValue(true);
});

it('preserves the creation draft and admits only one request across new consumers', async () => {
  openNewSession('workspace');
  setNewSessionName('workspace', 'unfinished name');
  let acknowledge!: (value: Awaited<ReturnType<typeof createWorkspaceSession>>) => void;
  vi.mocked(createWorkspaceSession).mockReturnValue(
    new Promise((resolve) => {
      acknowledge = resolve;
    }),
  );
  const pending = createPlainSession('workspace');
  expect(newSessionDraftStore.state.workspace).toMatchObject({ name: 'unfinished name', pending: true });
  closeNewSession();
  expect(newSessionStore.state.open).toBe(true);
  expect(await createPlainSession('workspace')).toHaveProperty('error');
  acknowledge({ sessionId: 'created' });
  expect(await pending).toEqual({ sessionId: 'created' });
  expect(createWorkspaceSession).toHaveBeenCalledTimes(1);
  closeNewSession();
  expect(newSessionStore.state.open).toBe(false);
  expect(newSessionDraftStore.state.workspace).toBeUndefined();
});

it('does not create a duplicate when a created session is slow to appear', async () => {
  vi.mocked(createWorkspaceSession).mockResolvedValue({ sessionId: 'created' });
  vi.mocked(waitForSession).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  expect(await createPlainSession('workspace', 'name')).toHaveProperty('error');
  expect(await createPlainSession('workspace', 'name')).toEqual({ sessionId: 'created' });
  expect(createWorkspaceSession).toHaveBeenCalledTimes(1);
});

it('keeps general creation distinct from workspace admission and workspace drafts', () => {
  openNewSession();
  expect(newSessionStore.state.kind).toBe('add-workspace');
  setNewSessionName('workspace', 'project draft');
  openGeneralSession();
  const held = newSessionStore.state;
  openGeneralSession();
  expect(newSessionStore.state).toBe(held);
  expect(newSessionStore.state).toMatchObject({ kind: 'general', workspaceId: null });
  setNewSessionName(generalSessionDraftKey(), 'general draft');
  closeNewSession();
  expect(newSessionDraftStore.state[generalSessionDraftKey()]).toBeUndefined();
  expect(newSessionDraftStore.state.workspace?.name).toBe('project draft');
});

it('refuses duplicate general creation and retains its acknowledged id across visibility retries', async () => {
  openGeneralSession();
  setNewSessionName(generalSessionDraftKey(), ' Everyday ');
  let acknowledge!: (value: Awaited<ReturnType<typeof createGeneralSessionRequest>>) => void;
  vi.mocked(createGeneralSessionRequest).mockReturnValue(
    new Promise((resolve) => {
      acknowledge = resolve;
    }),
  );
  vi.mocked(waitForSession).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const pending = createGeneralSession();
  closeNewSession();
  expect(newSessionStore.state.open).toBe(true);
  expect(await createGeneralSession()).toHaveProperty('error');
  acknowledge({ sessionId: 'fresh' });
  expect(await pending).toHaveProperty('error');
  expect(await createGeneralSession()).toEqual({ sessionId: 'fresh' });
  expect(createGeneralSessionRequest).toHaveBeenCalledExactlyOnceWith({ name: 'Everyday' }, undefined);
  closeNewSession();
  expect(newSessionStore.state.open).toBe(false);
});

it('retains general drafts and errors without falling back to workspace creation', async () => {
  openGeneralSession();
  setNewSessionName(generalSessionDraftKey(), 'Keep my name');
  vi.mocked(createGeneralSessionRequest)
    .mockResolvedValueOnce({ error: 'This host cannot create a general session.' })
    .mockRejectedValueOnce(new Error('offline'));
  expect(await createGeneralSession()).toEqual({ error: 'This host cannot create a general session.' });
  expect(newSessionDraftStore.state[generalSessionDraftKey()]).toMatchObject({ name: 'Keep my name', pending: false });
  expect(await createGeneralSession()).toEqual({ error: 'offline' });
  expect(newSessionDraftStore.state[generalSessionDraftKey()]).toMatchObject({ error: 'offline', pending: false });
  expect(newSessionStore.state.open).toBe(true);
  expect(createWorkspaceSession).not.toHaveBeenCalled();
});

it('hydrates backing membership before the created session and keeps host identities qualified', async () => {
  const hostId = '11111111-1111-1111-1111-111111111111';
  const workspace = { id: 'internal', root: '/server/general', kind: 'session' as const };
  const session: SessionSummary = {
    id: 'fresh',
    workspaceId: workspace.id,
    name: 'name',
    cwd: '/server/general/fresh',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    phase: 'idle',
    phaseSince: '',
    attach: 'attached',
    pendingMessageCount: 0,
    everPrompted: false,
    awaitingInput: false,
  };
  vi.mocked(createGeneralSessionRequest).mockResolvedValue({ sessionId: 'fresh', workspace, session });
  expect(await createGeneralSession('name', hostId)).toEqual({ sessionId: `${hostId}/fresh` });
  expect(createGeneralSessionRequest).toHaveBeenCalledWith({ name: 'name' }, hostId);
  expect(applyWorkspaceUpsert).toHaveBeenCalledWith({ workspace }, hostId);
  expect(applySessionUpsert).toHaveBeenCalledWith({ session }, hostId);
  expect(vi.mocked(applyWorkspaceUpsert).mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(applySessionUpsert).mock.invocationCallOrder[0]!,
  );
  expect(waitForSession).toHaveBeenCalledWith(`${hostId}/fresh`);
});

it('starts with no profile chosen and tells omitted, explicit none and a named profile apart', () => {
  openNewSession('workspace');
  expect(newSessionDraftStore.state.workspace?.profile).toBeUndefined();
  expect(EMPTY_NEW_SESSION_DRAFT).not.toHaveProperty('profile');
  setNewSessionProfile('workspace', 'work');
  expect(newSessionDraftStore.state.workspace?.profile).toBe('work');
  setNewSessionProfile('workspace', null);
  expect(newSessionDraftStore.state.workspace?.profile).toBeNull();
  setNewSessionProfile('workspace', undefined);
  expect(newSessionDraftStore.state.workspace?.profile).toBeUndefined();
});

it('creates with the drafted profile, an explicit none, or no selection at all', async () => {
  vi.mocked(createWorkspaceSession).mockResolvedValue({ sessionId: 'created' });
  setNewSessionProfile('workspace', 'work');
  await createPlainSession('workspace', 'n');
  expect(createWorkspaceSession).toHaveBeenLastCalledWith('workspace', { name: 'n', selection: { profile: 'work' } });
  resetNewSessionStore();
  setNewSessionProfile('workspace', null);
  await createPlainSession('workspace', 'n');
  expect(createWorkspaceSession).toHaveBeenLastCalledWith('workspace', { name: 'n', selection: { profile: null } });
  resetNewSessionStore();
  await createPlainSession('workspace', 'n');
  expect(createWorkspaceSession).toHaveBeenLastCalledWith('workspace', { name: 'n' });
});

it('lets a caller that holds its own choice override the draft', async () => {
  vi.mocked(createWorkspaceSession).mockResolvedValue({ sessionId: 'created' });
  setNewSessionProfile('workspace', 'draft');
  await createPlainSession('workspace', 'n', { profile: null });
  expect(createWorkspaceSession).toHaveBeenLastCalledWith('workspace', { name: 'n', selection: { profile: null } });
});

it('sends the general draft choice to the workspace-free route', async () => {
  vi.mocked(createGeneralSessionRequest).mockResolvedValue({ sessionId: 'fresh' });
  setNewSessionProfile(generalSessionDraftKey(), null);
  await createGeneralSession('n');
  expect(createGeneralSessionRequest).toHaveBeenLastCalledWith({ name: 'n', selection: { profile: null } }, undefined);
});

it('forgets the profile choice when the dialog closes and keeps other workspaces independent', () => {
  openNewSession('one');
  setNewSessionProfile('one', 'work');
  setNewSessionProfile('two', null);
  expect(newSessionDraftStore.state.three?.profile).toBeUndefined();
  closeNewSession();
  expect(newSessionDraftStore.state.one).toBeUndefined();
  expect(newSessionDraftStore.state.two?.profile).toBeNull();
  openNewSession('one');
  expect(newSessionDraftStore.state.one?.profile).toBeUndefined();
});

it('forgets a workspace profile when changing targets without discarding its name draft', () => {
  openNewSession('one');
  setNewSessionName('one', 'Keep this name');
  setNewSessionProfile('one', 'work');
  openNewSession('one');
  expect(newSessionDraftStore.state.one?.profile).toBe('work');
  openNewSession('two');
  setNewSessionProfile('two', null);
  openNewSession('one');
  expect(newSessionDraftStore.state.one?.profile).toBeUndefined();
  expect(newSessionDraftStore.state.one?.name).toBe('Keep this name');
  openNewSession('two');
  expect(newSessionDraftStore.state.two?.profile).toBeUndefined();
});

it('forgets a general profile when switching hosts or returning from a workspace', () => {
  openGeneralSession('one');
  const draftKey = generalSessionDraftKey('one');
  setNewSessionProfile(draftKey, null);
  openGeneralSession('one');
  expect(newSessionDraftStore.state[draftKey]?.profile).toBeNull();
  openGeneralSession('two');
  openGeneralSession('one');
  expect(newSessionDraftStore.state[draftKey]?.profile).toBeUndefined();
  setNewSessionProfile(draftKey, 'work');
  openNewSession('workspace');
  openGeneralSession('one');
  expect(newSessionDraftStore.state[draftKey]?.profile).toBeUndefined();
});

it.each(['plain', 'plugin'])('reports the visible %s destination before closing, never on failure', async (kind) => {
  const created = vi.fn();
  const close = vi.fn();
  let actions!: ReturnType<typeof useNewSessionActions>;
  function Dialog() {
    actions = useNewSessionActions('workspace', close, undefined, created);
    return null;
  }
  renderToStaticMarkup(createElement(Dialog));
  vi.mocked(createWorkspaceSession).mockResolvedValue({ sessionId: 'created' });
  vi.mocked(waitForSession).mockResolvedValueOnce(false);
  const submit = () => (kind === 'plain' ? actions.createPlain() : actions.openCreated('created'));
  expect(await submit()).toBeTruthy();
  expect(created).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  expect(await submit()).toBeUndefined();
  expect(created).toHaveBeenCalledExactlyOnceWith('created');
  expect(created).toHaveBeenCalledBefore(close);
  expect(navigate).toHaveBeenLastCalledWith({ to: '/session/$sessionId', params: { sessionId: 'created' } });
});
