import { t } from '@agimon-ai/po-core/web';
import { describe, expect, it } from 'vitest';

import {
  sparseOptions,
  baseOptions,
  branchOptions,
  busyNote,
  defaultSessionMode,
  createRequest,
  formProblem,
  launchSelection,
  type NewSessionFormState,
} from '../../../src/extensions/workspaces/(frontend)/_lib/newSessionForm';
import type { GitBranches } from '../../../src/types/gitSessions';

const branches: GitBranches = {
  current: 'main',
  defaultBase: 'origin/main',
  local: [{ name: 'main', checkedOutAt: '/repo' }, { name: 'feature/existing' }, { name: 'fix/login' }],
  remote: [{ remote: 'origin', name: 'remote-only' }],
};

const form = (patch: Partial<NewSessionFormState>): NewSessionFormState => ({
  mode: 'existing',
  newBranch: '',
  baseRef: '',
  name: '',
  ...patch,
});

describe('branchOptions', () => {
  it('lists free local branches, then checked-out ones, then remote-only branches', () => {
    expect(branchOptions(branches, '')).toEqual([
      { key: 'local:feature/existing', name: 'feature/existing', current: false },
      { key: 'local:fix/login', name: 'fix/login', current: false },
      { key: 'local:main', name: 'main', current: true, busyAt: '/repo' },
      { key: 'remote:origin/remote-only', name: 'remote-only', remote: 'origin', current: false },
    ]);
  });

  it('starts on a new branch only when no branch is free to check out', () => {
    expect(defaultSessionMode(null)).toBe('existing');
    expect(defaultSessionMode(branches)).toBe('existing');
    expect(defaultSessionMode({ ...branches, remote: [] })).toBe('existing');
    expect(defaultSessionMode({ ...branches, local: [{ name: 'main', checkedOutAt: '/repo' }] })).toBe('existing');
    expect(defaultSessionMode({ ...branches, local: [{ name: 'main', checkedOutAt: '/repo' }], remote: [] })).toBe(
      'new',
    );
  });

  it('uses the caller translator for branch and validation wording', () => {
    expect(busyNote((key) => key, '/repo', '/repo')).toBe('git.ui.checkedOutHere');
    expect(formProblem((key) => key, { mode: 'new', newBranch: '', baseRef: '', name: '' })).toBe(
      'git.ui.nameTheNewBranch',
    );
  });

  it('names where a busy branch is checked out in one short line', () => {
    expect(busyNote(t, '/repo', '/repo')).toBe('Checked out here');
    expect(busyNote(t, '/home/dev/.po/git/worktrees/po-fix-auth/', '/repo')).toBe('Checked out in po-fix-auth');
    expect(busyNote(t, 'C:\\work\\po-fix-auth', '/repo')).toBe('Checked out in po-fix-auth');
  });

  it('filters by a case-insensitive substring, including the remote name', () => {
    expect(branchOptions(branches, 'FIX').map((option) => option.name)).toEqual(['fix/login']);
    expect(branchOptions(branches, 'origin/').map((option) => option.key)).toEqual(['remote:origin/remote-only']);
  });
});

describe('baseOptions', () => {
  it('offers the default base first, then remote-tracking names, then local branches, without repeats', () => {
    expect(baseOptions(branches)).toEqual([
      'origin/main',
      'origin/remote-only',
      'main',
      'feature/existing',
      'fix/login',
    ]);
  });
});

describe('formProblem and createRequest', () => {
  it('requires a free branch in existing mode and a name in new mode', () => {
    expect(formProblem(t, form({}))).toBe('Pick a branch.');
    expect(formProblem(t, form({ selected: branchOptions(branches, 'main')[0] }))).toBe(
      'That branch is checked out at /repo.',
    );
    expect(formProblem(t, form({ mode: 'new' }))).toBe('Name the new branch.');
    expect(formProblem(t, form({ mode: 'plain' }))).toBeUndefined();
  });

  it('builds the worktree request for each mode and nothing for a plain session', () => {
    const [existing] = branchOptions(branches, '');
    const remote = branchOptions(branches, 'remote-only')[0];
    expect(createRequest(form({ selected: existing, name: '  ' }))).toEqual({
      mode: 'existing-branch',
      branch: 'feature/existing',
    });
    expect(createRequest(form({ selected: remote, name: 'Fix' }))).toEqual({
      mode: 'existing-branch',
      branch: 'remote-only',
      remote: 'origin',
      name: 'Fix',
    });
    expect(createRequest(form({ mode: 'new', newBranch: ' wt/new ', baseRef: 'origin/main' }))).toEqual({
      mode: 'new-branch',
      branch: 'wt/new',
      baseRef: 'origin/main',
    });
    expect(createRequest(form({ mode: 'plain', name: 'notes' }))).toBeUndefined();
  });
});

describe('new session mode changes', () => {
  it('ignores branch fields for a plain session and trims a custom worktree name', () => {
    const selected = branchOptions(branches, 'main')[0];
    expect(formProblem(t, form({ mode: 'plain', selected, newBranch: 'unused' }))).toBeUndefined();
    expect(createRequest(form({ mode: 'plain', selected, name: 'Notes' }))).toBeUndefined();
    expect(
      createRequest(form({ mode: 'new', newBranch: ' feature/new ', baseRef: ' origin/main ', name: ' My work ' })),
    ).toEqual({ mode: 'new-branch', branch: 'feature/new', baseRef: 'origin/main', name: 'My work' });
  });
});

describe('launch profile choice', () => {
  it('stays out of the request until a choice is made, then carries named and none', () => {
    const [existing] = branchOptions(branches, '');
    expect(createRequest(form({ selected: existing }))).not.toHaveProperty('selection');
    expect(createRequest(form({ selected: existing, profile: 'work' }))).toEqual({
      mode: 'existing-branch',
      branch: 'feature/existing',
      selection: { profile: 'work' },
    });
    expect(createRequest(form({ mode: 'new', newBranch: 'wt/new', profile: null }))).toEqual({
      mode: 'new-branch',
      branch: 'wt/new',
      selection: { profile: null },
    });
  });

  it('gives a plain session the same choice through launchSelection', () => {
    expect(launchSelection(form({ mode: 'plain' }))).toBeUndefined();
    expect(launchSelection(form({ mode: 'plain', profile: 'work' }))).toEqual({ profile: 'work' });
    expect(launchSelection(form({ mode: 'plain', profile: null }))).toEqual({ profile: null });
  });
});

describe('sparse checkout choice', () => {
  it('keeps checkout and launch profiles independent in both worktree modes', () => {
    for (const state of [
      form({ mode: 'new', newBranch: 'wt/new' }),
      form({ selected: branchOptions(branches, 'fix/login')[0] }),
    ]) {
      expect(createRequest({ ...state, profile: 'work', sparseProfile: 'native' })).toMatchObject({
        sparseProfile: 'native',
        selection: { profile: 'work' },
      });
      expect(createRequest({ ...state, profile: null, sparseProfile: 'full' })).toMatchObject({
        sparseProfile: 'full',
        selection: { profile: null },
      });
      expect(createRequest(state)).not.toHaveProperty('sparseProfile');
    }
  });
  it('honors a locked workspace default over a stale choice, including full', () => {
    const state = form({ mode: 'new', newBranch: 'wt/new', sparseProfile: 'native', profile: 'work' });
    expect(createRequest(state, { defaultSparseProfile: 'web' })).toMatchObject({
      sparseProfile: 'web',
      selection: { profile: 'work' },
    });
    expect(createRequest(state, { defaultSparseProfile: 'full' })).toMatchObject({ sparseProfile: 'full' });
  });
  it('never makes a worktree request for a plain session', () => {
    const state = form({ mode: 'plain', sparseProfile: 'native', profile: 'work' });
    expect(createRequest(state, { defaultSparseProfile: 'web' })).toBeUndefined();
    expect(launchSelection(state)).toEqual({ profile: 'work' });
  });
  it('offers full once and keeps an unlisted locked default visible', () => {
    expect(sparseOptions({ sparseProfiles: ['web', 'full', 'web'], defaultSparseProfile: 'native' })).toEqual([
      'full',
      'web',
      'native',
    ]);
    expect(sparseOptions({})).toEqual(['full']);
  });
});
