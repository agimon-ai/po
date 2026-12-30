import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { setDefaultHostId } from '../../src/web/lib/hostIdentity';
import {
  addCoordinator,
  createGeneralSessionRequest,
  createProfile,
  createWorkspaceSession,
  restartSession,
  moveSession,
  restoreRemovedSession,
  resumeSession,
  resumeWorkspaceSession,
} from '../../src/web/lib/hubApi';
import {
  addDashboardCoordinator,
  closeCoordinatorProfile,
  createAssistantWithProfile,
  setAssistantActAsCoordinator,
  setCoordinatorProfile,
  setCoordinatorProfileForm,
  updateCoordinatorProfileDraft,
  saveCoordinatorProfile,
  closeResumeDialog,
  openResumeDialog,
  openMoveSessionDialog,
  closeMoveSessionDialog,
  moveDashboardSession,
  railDialogStore,
  railRestartStore,
  resetRailDialogStore,
  restartDashboardSession,
  restoreRemovedThread,
  resumeDashboardSession,
  resumeDraftStore,
  setResumeView,
  updateResumeDraft,
} from '../../src/web/stores/railDialogStore';
import { waitForSession } from '../../src/web/stores/sessionsStore';

vi.mock('../../src/web/lib/hubApi', () => ({
  addCoordinator: vi.fn(),
  createGeneralSessionRequest: vi.fn(),
  createProfile: vi.fn(),
  createWorkspaceSession: vi.fn(),
  restartSession: vi.fn(),
  moveSession: vi.fn(),
  restoreRemovedSession: vi.fn(),
  resumeSession: vi.fn(),
  resumeWorkspaceSession: vi.fn(),
}));
vi.mock('../../src/web/stores/sessionsStore', () => ({
  applySessionUpsert: vi.fn(),
  waitForSession: vi.fn(),
  sessionsStore: { state: { byId: {} } },
}));
vi.mock('../../src/web/stores/workspacesStore', () => ({ applyWorkspaceUpsert: vi.fn() }));
beforeEach(() => {
  resetRailDialogStore();
  setDefaultHostId(undefined);
  vi.clearAllMocks();
  vi.mocked(waitForSession).mockResolvedValue(true);
});
afterEach(() => vi.unstubAllGlobals());

it('preserves the resume target, selection and pending admission through a view replacement', async () => {
  let resolve!: (value: Awaited<ReturnType<typeof resumeWorkspaceSession>>) => void;
  vi.mocked(resumeWorkspaceSession).mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const target = { workspaceId: 'workspace' };
  openResumeDialog(target);
  updateResumeDraft({ query: 'draft', selectedId: 'saved' });
  const pending = resumeDashboardSession(target);
  closeResumeDialog();
  openResumeDialog({ sessionId: 'other' });
  updateResumeDraft({ selectedId: 'other' });
  expect(railDialogStore.state.resume).toEqual(target);
  expect(resumeDraftStore.state).toMatchObject({ query: 'draft', selectedId: 'saved', busy: true });
  expect(await resumeDashboardSession(target)).toBeUndefined();
  expect(resumeWorkspaceSession).toHaveBeenCalledExactlyOnceWith('workspace', 'saved');
  resolve({ sessionId: 'resumed' });
  expect(await pending).toBe('resumed');
  closeResumeDialog();
  expect(railDialogStore.state.resume).toBeNull();
  expect(resumeDraftStore.state.selectedId).toBeNull();
});

it('retries visibility without resuming the same thread twice', async () => {
  vi.mocked(resumeSession).mockResolvedValue({ sessionId: 'resumed' });
  vi.mocked(waitForSession).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  updateResumeDraft({ selectedId: 'saved' });
  expect(await resumeDashboardSession({ sessionId: 'live' })).toBeUndefined();
  expect(resumeDraftStore.state.error).toContain('has not appeared');
  expect(await resumeDashboardSession({ sessionId: 'live' })).toBe('resumed');
  expect(resumeSession).toHaveBeenCalledTimes(1);
});

it('keeps errors and selection for retry, and ignores an empty selection', async () => {
  expect(await resumeDashboardSession({ sessionId: 'live' })).toBeUndefined();
  expect(resumeSession).not.toHaveBeenCalled();
  updateResumeDraft({ selectedId: 'saved' });
  vi.mocked(resumeSession).mockResolvedValue({ error: 'unavailable' });
  expect(await resumeDashboardSession({ sessionId: 'live' })).toBeUndefined();
  expect(resumeDraftStore.state).toMatchObject({ busy: false, error: 'unavailable', selectedId: 'saved' });
});

it('switches lists without carrying a selection, and restores a removed thread into History', async () => {
  updateResumeDraft({ query: 'spike', selectedId: 'saved' });
  setResumeView('removed');
  expect(resumeDraftStore.state).toMatchObject({ view: 'removed', query: 'spike', selectedId: null, error: '' });
  vi.mocked(restoreRemovedSession).mockResolvedValueOnce({
    error: 'This session is being deleted or is already gone.',
  });
  expect(await restoreRemovedThread('workspace', 'gone')).toBe(false);
  expect(resumeDraftStore.state).toMatchObject({
    view: 'removed',
    busy: false,
    error: 'This session is being deleted or is already gone.',
  });
  vi.mocked(restoreRemovedSession).mockResolvedValueOnce({ ok: true });
  expect(await restoreRemovedThread('workspace', 'back')).toBe(true);
  expect(restoreRemovedSession).toHaveBeenLastCalledWith('workspace', 'back');
  expect(resumeDraftStore.state).toMatchObject({ view: 'history', selectedId: 'back', busy: false, error: '' });
});

it('admits one restart and reloads only after acknowledgement', async () => {
  const reload = vi.fn();
  vi.stubGlobal('location', { reload });
  let resolve!: (value: Awaited<ReturnType<typeof restartSession>>) => void;
  vi.mocked(restartSession).mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const pending = restartDashboardSession('live');
  await restartDashboardSession('live');
  expect(railRestartStore.state.live).toEqual({ restarting: true });
  expect(restartSession).toHaveBeenCalledTimes(1);
  expect(reload).not.toHaveBeenCalled();
  resolve({ ok: true });
  await pending;
  expect(reload).toHaveBeenCalledTimes(1);
});

it('retains restart failure after a remount and releases admission for retry', async () => {
  vi.mocked(restartSession).mockResolvedValueOnce({ error: 'offline' }).mockRejectedValueOnce(new Error('failed'));
  await restartDashboardSession('live');
  expect(railRestartStore.state.live).toEqual({ restarting: false, error: 'offline' });
  await restartDashboardSession('live');
  expect(railRestartStore.state.live).toEqual({ restarting: false, error: 'failed' });
});

it('opens the assistant dialog without a request, then creates a plain assistant or, when ticked, a coordinator', async () => {
  vi.mocked(createWorkspaceSession).mockResolvedValueOnce({ sessionId: 'plain' });
  vi.mocked(addCoordinator).mockResolvedValueOnce({ sessionId: 'c', created: true });
  expect(await addDashboardCoordinator('workspace')).toBeUndefined();
  expect(addCoordinator).not.toHaveBeenCalled();
  expect(railDialogStore.state.coordinator).toMatchObject({ workspaceId: 'workspace', pending: false, error: '' });
  setCoordinatorProfile('work');
  await createAssistantWithProfile();
  expect(createWorkspaceSession).toHaveBeenCalledExactlyOnceWith('workspace', {
    selection: { profile: 'work' },
    bot: true,
  });
  expect(addCoordinator).not.toHaveBeenCalled();
  expect(railDialogStore.state.coordinator).toBeNull();
  await addDashboardCoordinator('workspace');
  setCoordinatorProfile('work');
  setAssistantActAsCoordinator(true);
  await createAssistantWithProfile();
  expect(addCoordinator).toHaveBeenCalledExactlyOnceWith('workspace', undefined, 'work', true);
  expect(createWorkspaceSession).toHaveBeenCalledTimes(1);
  expect(railDialogStore.state.coordinator).toBeNull();
});

it('creates a plain assistant when a stale coordinator opt-in is blocked at submit time', async () => {
  vi.mocked(createWorkspaceSession).mockResolvedValueOnce({ sessionId: 'plain' });
  await addDashboardCoordinator('workspace');
  setCoordinatorProfile('work');
  setAssistantActAsCoordinator(true);
  await createAssistantWithProfile('Workspace already has a coordinator.');
  expect(addCoordinator).not.toHaveBeenCalled();
  expect(createWorkspaceSession).toHaveBeenCalledExactlyOnceWith('workspace', {
    selection: { profile: 'work' },
    bot: true,
  });
});

it('starts a plain Home assistant on the captured host as a workspace-free session', async () => {
  vi.mocked(createGeneralSessionRequest).mockResolvedValueOnce({ sessionId: 'plain' });
  setDefaultHostId('first-host');
  await addDashboardCoordinator();
  setDefaultHostId('second-host');
  setCoordinatorProfile('work');
  await createAssistantWithProfile();
  expect(createGeneralSessionRequest).toHaveBeenCalledExactlyOnceWith(
    { selection: { profile: 'work' }, bot: true },
    'first-host',
  );
  expect(railDialogStore.state.coordinator).toBeNull();
});

it('captures Home ownership, preserves selection on failure, and sends only request-local profile', async () => {
  vi.mocked(addCoordinator)
    .mockResolvedValueOnce({ error: 'Unavailable' })
    .mockResolvedValueOnce({ sessionId: 'c', created: true });
  setDefaultHostId('first-host');
  await addDashboardCoordinator();
  setDefaultHostId('second-host');
  setCoordinatorProfile('work');
  setAssistantActAsCoordinator(true);
  openResumeDialog({ sessionId: 'other' });
  closeResumeDialog();
  await createAssistantWithProfile();
  expect(railDialogStore.state.coordinator).toMatchObject({
    hostId: 'first-host',
    profile: 'work',
    pending: false,
    error: 'Unavailable',
  });
  await createAssistantWithProfile();
  expect(addCoordinator).toHaveBeenNthCalledWith(1, undefined, 'first-host', 'work', true);
  expect(addCoordinator).toHaveBeenNthCalledWith(2, undefined, 'first-host', 'work', true);
  expect(railDialogStore.state.coordinator).toBeNull();
});

it('blocks duplicate submits, cancellation and retargeting during creation', async () => {
  let finish!: (value: Awaited<ReturnType<typeof addCoordinator>>) => void;
  vi.mocked(addCoordinator).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const host = '11111111-1111-4111-8111-111111111111';
  await addDashboardCoordinator(`${host}/workspace`);
  setCoordinatorProfile('work');
  setAssistantActAsCoordinator(true);
  const pending = createAssistantWithProfile();
  await createAssistantWithProfile();
  closeCoordinatorProfile();
  setCoordinatorProfile('personal');
  await addDashboardCoordinator('other');
  expect(railDialogStore.state.coordinator).toMatchObject({
    hostId: host,
    workspaceId: `${host}/workspace`,
    profile: 'work',
    pending: true,
  });
  expect(addCoordinator).toHaveBeenCalledTimes(1);
  finish({ sessionId: 'created', created: true });
  await pending;
  expect(railDialogStore.state.coordinator).toBeNull();
});

const PROFILE_DRAFT = { displayName: 'Rhea', alias: 'rhea', preset: 'focused' } as const;

it('preserves the inline draft on Back, then selects the saved profile for the captured Home host', async () => {
  vi.mocked(addCoordinator).mockResolvedValueOnce({ sessionId: 'created', created: true });
  vi.mocked(createProfile).mockResolvedValueOnce({ name: PROFILE_DRAFT.alias });
  setDefaultHostId('first-host');
  await addDashboardCoordinator();
  setCoordinatorProfileForm(true);
  updateCoordinatorProfileDraft(PROFILE_DRAFT);
  setCoordinatorProfileForm(false);
  setCoordinatorProfileForm(true);
  expect(railDialogStore.state.coordinator?.profileDraft).toEqual(PROFILE_DRAFT);
  setDefaultHostId('second-host');
  await saveCoordinatorProfile();
  expect(createProfile).toHaveBeenCalledExactlyOnceWith(PROFILE_DRAFT, 'first-host');
  expect(railDialogStore.state.coordinator).toMatchObject({
    editingProfile: false,
    pending: false,
    error: '',
    profile: PROFILE_DRAFT.alias,
    profileRevision: 1,
  });
  setCoordinatorProfileForm(true);
  vi.mocked(createProfile).mockResolvedValueOnce({ name: PROFILE_DRAFT.alias });
  await saveCoordinatorProfile();
  expect(railDialogStore.state.coordinator?.profileRevision).toBe(2);
  setAssistantActAsCoordinator(true);
  await createAssistantWithProfile();
  expect(addCoordinator).toHaveBeenLastCalledWith(undefined, 'first-host', PROFILE_DRAFT.alias, true);
  expect(railDialogStore.state.coordinator).toBeNull();
});

it('locks the destination and draft during save, preserves a failure, and allows an explicit retry', async () => {
  const host = '11111111-1111-4111-8111-111111111111';
  let finish!: (value: Awaited<ReturnType<typeof createProfile>>) => void;
  vi.mocked(createProfile).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await addDashboardCoordinator(`${host}/workspace`);
  setCoordinatorProfileForm(true);
  updateCoordinatorProfileDraft(PROFILE_DRAFT);
  const pending = saveCoordinatorProfile();
  await saveCoordinatorProfile();
  closeCoordinatorProfile();
  setCoordinatorProfileForm(false);
  updateCoordinatorProfileDraft({ ...PROFILE_DRAFT, alias: 'other' });
  await addDashboardCoordinator('other-workspace');
  await createAssistantWithProfile();
  expect(createProfile).toHaveBeenCalledExactlyOnceWith(PROFILE_DRAFT, host);
  expect(addCoordinator).not.toHaveBeenCalled();
  expect(createWorkspaceSession).not.toHaveBeenCalled();
  expect(railDialogStore.state.coordinator).toMatchObject({
    pending: true,
    editingProfile: true,
    profileDraft: PROFILE_DRAFT,
    workspaceId: `${host}/workspace`,
  });
  finish({ error: 'Profile ID is taken.' });
  await pending;
  expect(railDialogStore.state.coordinator).toMatchObject({
    pending: false,
    editingProfile: true,
    profileDraft: PROFILE_DRAFT,
    error: 'Profile ID is taken.',
  });
  updateCoordinatorProfileDraft({ ...PROFILE_DRAFT, alias: 'rhea-two' });
  expect(railDialogStore.state.coordinator?.error).toBe('');
  vi.mocked(createProfile).mockResolvedValueOnce({ name: 'rhea-two' });
  await saveCoordinatorProfile();
  expect(railDialogStore.state.coordinator).toMatchObject({
    profile: 'rhea-two',
    editingProfile: false,
    pending: false,
  });
});

it('does not save or create an assistant while the profile form is closed or being edited', async () => {
  await saveCoordinatorProfile();
  setCoordinatorProfileForm(true);
  expect(railDialogStore.state.coordinator).toBeNull();
  await addDashboardCoordinator('workspace');
  setCoordinatorProfile('work');
  setCoordinatorProfileForm(true);
  updateCoordinatorProfileDraft(PROFILE_DRAFT);
  await createAssistantWithProfile();
  setCoordinatorProfileForm(false);
  await saveCoordinatorProfile();
  expect(createProfile).not.toHaveBeenCalled();
  expect(addCoordinator).not.toHaveBeenCalled();
  expect(createWorkspaceSession).not.toHaveBeenCalled();
});

it('keeps the move target during pending work and reloads only after success', async () => {
  const reload = vi.fn();
  vi.stubGlobal('location', { reload });
  let resolve!: (value: Awaited<ReturnType<typeof moveSession>>) => void;
  vi.mocked(moveSession).mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  openMoveSessionDialog('same-session');
  const pending = moveDashboardSession('destination');
  closeMoveSessionDialog();
  openMoveSessionDialog('other');
  await moveDashboardSession('other-destination');
  expect(railDialogStore.state.move).toMatchObject({ sessionId: 'same-session', pending: true });
  expect(moveSession).toHaveBeenCalledExactlyOnceWith('same-session', 'destination');
  resolve({ error: 'Session is busy.' });
  await pending;
  expect(reload).not.toHaveBeenCalled();
  expect(railDialogStore.state.move).toMatchObject({ pending: false, error: 'Session is busy.' });
  vi.mocked(moveSession).mockResolvedValueOnce({ ok: true });
  await moveDashboardSession('destination');
  expect(reload).toHaveBeenCalledOnce();
});
