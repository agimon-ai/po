import { beforeEach, describe, expect, it, vi } from 'vitest';

import { admitWorkspace } from '../../src/web/lib/hubApi';
import {
  admitDashboardWorkspace,
  admitDeclaredDashboardWorkspaces,
  discoverWorkspaceAdmission,
  resetWorkspaceAdmission,
  updateWorkspaceAdmission,
  workspaceAdmissionStore,
} from '../../src/web/stores/workspaceAdmissionStore';
import {
  applyWorkspaceRemoved,
  applyWorkspacesSnapshot,
  applyWorkspaceUpsert,
  resetWorkspaces,
  selectWorkspace,
  workspacesStore,
} from '../../src/web/stores/workspacesStore';

vi.mock('../../src/web/lib/hubApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/web/lib/hubApi')>()),
  admitWorkspace: vi.fn(),
}));
beforeEach(() => {
  resetWorkspaces();
  resetWorkspaceAdmission();
  vi.mocked(admitWorkspace).mockReset();
});

describe('workspacesStore', () => {
  it('keeps empty and unavailable workspaces from snapshots', () => {
    applyWorkspacesSnapshot({
      workspaces: [
        { id: 'one', root: '/one', available: true },
        { id: 'missing', root: '/missing', available: false },
      ],
    });

    expect(workspacesStore.state.order).toEqual(['one', 'missing']);
    expect(workspacesStore.state.byId.missing).toEqual({ id: 'missing', root: '/missing', available: false });
    expect(workspacesStore.state.hydrated).toBe(true);
  });

  it('retains backing workspace classification in state and drops unrecognized kinds', () => {
    applyWorkspacesSnapshot({ workspaces: [{ id: 'internal', root: '/server/general', kind: 'session' }] });
    expect(workspacesStore.state.byId.internal?.kind).toBe('session');
    applyWorkspaceUpsert({ workspace: { id: 'internal', root: '/server/general', kind: 'session', available: false } });
    expect(workspacesStore.state.byId.internal).toMatchObject({ kind: 'session', available: false });
    applyWorkspaceUpsert({ workspace: { id: 'unknown', root: '/unknown', kind: 'custom' } });
    expect(workspacesStore.state.byId.unknown).not.toHaveProperty('kind');
    expect(workspacesStore.state.order).toEqual(['internal', 'unknown']);
  });

  it('upserts, selects, and removes workspace membership independently', () => {
    applyWorkspaceUpsert({ workspace: { id: 'one', root: '/one', available: true } });
    selectWorkspace('one');
    applyWorkspaceUpsert({ workspace: { id: 'one', root: '/moved', available: false } });

    expect(workspacesStore.state.order).toEqual(['one']);
    expect(workspacesStore.state.selectedId).toBe('one');
    expect(workspacesStore.state.byId.one?.root).toBe('/moved');

    applyWorkspaceRemoved({ workspaceId: 'one' });
    expect(workspacesStore.state.order).toEqual([]);
    expect(workspacesStore.state.selectedId).toBeNull();
  });

  it('carries the container fields through the live feed and drops unknown states', () => {
    applyWorkspacesSnapshot({
      workspaces: [{ id: 'one', root: '/one', sandboxState: 'unavailable', sandboxReason: 'Docker is not running.' }],
    });
    applyWorkspaceUpsert({ workspace: { id: 'two', root: '/two', sandbox: 'container', sandboxState: 'booting' } });

    expect(workspacesStore.state.byId.one).toEqual({
      id: 'one',
      root: '/one',
      sandboxState: 'unavailable',
      sandboxReason: 'Docker is not running.',
    });
    expect(workspacesStore.state.byId.two).toEqual({ id: 'two', root: '/two', sandbox: 'container' });
  });
});

describe('workspace admission across app replacement', () => {
  it('retains the draft and refuses duplicate admission or closing while pending', async () => {
    let resolve!: (value: Awaited<ReturnType<typeof admitWorkspace>>) => void;
    vi.mocked(admitWorkspace).mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    updateWorkspaceAdmission({ name: 'Po', nameEdited: true, path: '/po' });
    const pending = admitDashboardWorkspace({ name: ' Po ', path: ' /po ' });
    resetWorkspaceAdmission();
    expect(workspaceAdmissionStore.state).toMatchObject({ name: 'Po', path: '/po', pending: true });
    expect(await admitDashboardWorkspace({ name: 'duplicate' })).toHaveProperty('error');
    expect(admitWorkspace).toHaveBeenCalledExactlyOnceWith({ name: 'Po', root: '/po' });
    resolve({ workspace: { id: 'po', root: '/po', name: 'Po' } });
    expect(await pending).toBeUndefined();
    expect(workspacesStore.state.selectedId).toBe('po');
    expect(workspacesStore.state.byId.po?.root).toBe('/po');
    expect(workspaceAdmissionStore.state).toEqual({
      name: '',
      nameEdited: false,
      instructions: '',
      discovering: false,
      checked: [],
      results: [],
      pending: false,
      error: '',
    });
  });

  it('validates empty input without admission', async () => {
    expect(await admitDashboardWorkspace({ name: ' ', path: ' ' })).toHaveProperty('error');
    expect(admitWorkspace).not.toHaveBeenCalled();
  });

  it.each([{ name: 'named' }, { name: '', path: '/folder' }])('admits a name or path independently', async (input) => {
    vi.mocked(admitWorkspace).mockResolvedValue({ workspace: { id: 'one', root: '/one' } });
    expect(await admitDashboardWorkspace(input)).toBeUndefined();
    expect(admitWorkspace).toHaveBeenCalledWith(input.path ? { root: '/folder' } : { name: 'named' });
  });

  it('keeps failed drafts for retry and supports explicit discard', async () => {
    updateWorkspaceAdmission({ name: 'Po' });
    vi.mocked(admitWorkspace)
      .mockResolvedValueOnce({ error: 'unavailable' })
      .mockRejectedValueOnce(new Error('offline'));
    expect(await admitDashboardWorkspace({ name: 'Po' })).toEqual({ error: 'unavailable' });
    expect(workspaceAdmissionStore.state).toMatchObject({ name: 'Po', pending: false, error: 'unavailable' });
    expect(await admitDashboardWorkspace({ name: 'Po' })).toEqual({ error: 'offline' });
    resetWorkspaceAdmission();
    expect(workspaceAdmissionStore.state.name).toBe('');
  });
});

it('retains other hosts when replacing a host workspace snapshot', () => {
  applyWorkspacesSnapshot({ workspaces: [{ id: 'same', root: '/a' }] }, '11111111-1111-1111-1111-111111111111');
  applyWorkspacesSnapshot({ workspaces: [{ id: 'same', root: '/b' }] }, '22222222-2222-2222-2222-222222222222');
  expect(workspacesStore.state.order).toEqual([
    '11111111-1111-1111-1111-111111111111/same',
    '22222222-2222-2222-2222-222222222222/same',
  ]);
  applyWorkspacesSnapshot(
    { workspaces: [{ id: '22222222-2222-2222-2222-222222222222/same', root: '/updated' }] },
    '22222222-2222-2222-2222-222222222222',
  );
  expect(workspacesStore.state.byId['11111111-1111-1111-1111-111111111111/same'].root).toBe('/a');
  expect(workspacesStore.state.byId['22222222-2222-2222-2222-222222222222/same'].root).toBe('/updated');
  applyWorkspacesSnapshot({ workspaces: [] }, '11111111-1111-1111-1111-111111111111');
  expect(workspacesStore.state.order).toEqual(['22222222-2222-2222-2222-222222222222/same']);
});

describe('workspace discovery and selected admission', () => {
  it('fences old folder responses and debounces before fetching', async () => {
    vi.useFakeTimers();
    try {
      let finish!: (value: { root: string; declarations: { name: string }[] }) => void;
      const discover = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        )
        .mockResolvedValueOnce({ root: '/b', declarations: [{ name: 'B' }] });
      const cancelA = discoverWorkspaceAdmission('/a', discover);
      expect(discover).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(120);
      cancelA();
      const cancelB = discoverWorkspaceAdmission('/b', discover);
      await vi.advanceTimersByTimeAsync(120);
      finish({ root: '/a', declarations: [{ name: 'A' }] });
      await Promise.resolve();
      expect(workspaceAdmissionStore.state.discovery).toEqual({ root: '/b', declarations: [{ name: 'B' }] });
      expect(workspaceAdmissionStore.state.checked).toEqual(['B']);
      cancelB();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps unsupported manual, errors blocking, and instructions across discovery remounts', async () => {
    vi.useFakeTimers();
    try {
      updateWorkspaceAdmission({ instructions: 'Keep this draft' });
      const cancel = discoverWorkspaceAdmission('/old', async () => ({ unsupported: true }));
      await vi.advanceTimersByTimeAsync(120);
      expect(workspaceAdmissionStore.state.discovery).toEqual({ unsupported: true });
      cancel();
      const cancelNext = discoverWorkspaceAdmission('/bad', async () => {
        throw new Error('bad config');
      });
      await vi.advanceTimersByTimeAsync(120);
      expect(workspaceAdmissionStore.state.discovery).toEqual({ error: 'bad config' });
      expect(workspaceAdmissionStore.state.instructions).toBe('Keep this draft');
      cancelNext();
    } finally {
      vi.useRealTimers();
    }
  });

  it('admits only selected names sequentially, retains failures, and retries without duplicating successes', async () => {
    let finish!: (value: { workspace: { id: string; root: string } }) => void;
    vi.mocked(admitWorkspace)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValueOnce({ error: 'Try again' });
    updateWorkspaceAdmission({ checked: ['Build', 'Plan'] });
    const batch = admitDeclaredDashboardWorkspaces({ path: '/root', names: ['Build', 'Plan'] });
    expect(admitWorkspace).toHaveBeenCalledTimes(1);
    finish({ workspace: { id: 'build', root: '/root' } });
    expect(await batch).toEqual({
      results: [
        { name: 'Build', workspaceId: 'build' },
        { name: 'Plan', error: 'Try again' },
      ],
    });
    expect(admitWorkspace).toHaveBeenNthCalledWith(2, { root: '/root', declaration: 'Plan' });
    expect(workspacesStore.state.selectedId).toBe('build');
    expect(workspaceAdmissionStore.state.checked).toEqual(['Build', 'Plan']);
    vi.mocked(admitWorkspace).mockResolvedValueOnce({ workspace: { id: 'plan', root: '/root' } });
    await admitDeclaredDashboardWorkspaces({ path: '/root', names: ['Build', 'Plan'] });
    expect(admitWorkspace).toHaveBeenCalledTimes(3);
    expect(workspaceAdmissionStore.state.results).toEqual([
      { name: 'Build', workspaceId: 'build' },
      { name: 'Plan', workspaceId: 'plan' },
    ]);
  });

  it('sends manual instructions and retains them after failure', async () => {
    updateWorkspaceAdmission({ instructions: 'Manual guidance' });
    vi.mocked(admitWorkspace).mockResolvedValue({ error: 'offline' });
    await admitDashboardWorkspace({ name: 'Notes', instructions: 'Manual guidance' });
    expect(admitWorkspace).toHaveBeenCalledWith({ name: 'Notes', instructions: 'Manual guidance' });
    expect(workspaceAdmissionStore.state.instructions).toBe('Manual guidance');
  });

  it('preserves HTTP instructions through hub upserts and snapshots while allowing explicit clearing', () => {
    applyWorkspaceUpsert({ workspace: { id: 'one', root: '/one', instructions: 'Keep me' } });
    applyWorkspaceUpsert({ workspace: { id: 'one', root: '/one', name: 'Renamed' } });
    applyWorkspacesSnapshot({ workspaces: [{ id: 'one', root: '/one' }] });
    expect(workspacesStore.state.byId.one.instructions).toBe('Keep me');
    applyWorkspaceUpsert({ workspace: { id: 'one', root: '/one', instructions: '' } });
    expect(workspacesStore.state.byId.one.instructions).toBe('');
  });
});
