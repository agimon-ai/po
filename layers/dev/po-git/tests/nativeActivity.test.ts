import { fileURLToPath } from 'node:url';

import { scanExtensions, resolveTarget, renderNativeEntry } from '@agimon-ai/po-build';
import { describe, expect, expectTypeOf, it } from 'vitest';

import type { api } from '../generated/client.native';
import type { GitChangesSession } from '../src/extensions/workspaces/sessions/(frontend)/_lib/gitChangesStore.native';
import type { WorktreesSession } from '../src/extensions/workspaces/sessions/(frontend)/_lib/worktreesActivityStore.native';
import type { GitReviewSummary, GitReviewFileDiff } from '../src/types/gitReview';

it('preserves the exact generated native review response contracts', () => {
  type SessionApi = ReturnType<typeof api.session>;
  expectTypeOf<
    Extract<Awaited<ReturnType<SessionApi['review']>>, { ok: true }>['data']
  >().toEqualTypeOf<GitReviewSummary>();
  expectTypeOf<
    Extract<Awaited<ReturnType<SessionApi['reviewFile']>>, { ok: true }>['data']
  >().toEqualTypeOf<GitReviewFileDiff>();
});

it('validates native change frames, paused rebases and refusal targets without marking standing worktrees busy', async () => {
  const { gitChanges, gitChangesChannel, gitChangesActivitySource } =
    await import('../src/extensions/workspaces/sessions/(frontend)/_lib/gitChangesStore.native');
  const { worktreeActivity, worktreesChannel, worktreeActivitySource } =
    await import('../src/extensions/workspaces/sessions/(frontend)/_lib/worktreesActivityStore.native');
  const parseChanges = (input: unknown) => gitChangesChannel.parse(input) as GitChangesSession | null;
  const parseTrees = (input: unknown) => worktreesChannel.parse(input) as WorktreesSession | null;
  gitChanges.reset();
  worktreeActivity.reset();
  for (const value of [null, [], 'bad']) expect(parseChanges(value)).toBeNull();
  for (const value of [
    undefined,
    {},
    { added: -1, removed: 0, files: 0 },
    { added: 0, removed: 0.5, files: 0 },
    { added: 0, removed: 0, files: '1' },
  ]) {
    expect(parseChanges({ changes: value })?.changes).toBeUndefined();
  }
  const payload = parseChanges({
    changes: {
      added: 1,
      removed: 2,
      files: 1,
      branch: 'topic',
      base: 'main',
      truncated: true,
      upstream: { ref: 'origin/topic', ahead: 1, behind: 0 },
      rebase: { conflicts: ['a', 4], branch: 'wip' },
    },
    pending: 'pulling',
    error: 'refused',
    errorTarget: { action: 'push', forceRequired: true },
  })!;
  gitChangesChannel.apply('s', payload);
  expect(gitChangesActivitySource.isActive('s')).toBe(true);
  expect(gitChanges.select(gitChanges.store.state, 's')).toMatchObject({
    errorTarget: { action: 'push', forceRequired: true },
    changes: { rebase: { conflicts: ['a'], branch: 'wip' } },
  });
  for (const action of ['pull', 'rebase', 'abort-rebase', 'push'])
    expect(parseChanges({ errorTarget: { action } })?.errorTarget).toEqual({ action });
  expect(parseChanges({ errorTarget: { action: 'bad' }, pending: '', error: 4 })?.errorTarget).toBeUndefined();
  expect(
    parseChanges({
      changes: { added: 0, removed: 0, files: 0, upstream: { ref: '', ahead: -1 }, rebase: { branch: 4 } },
    })?.changes,
  ).toEqual({ added: 0, removed: 0, files: 0 });
  for (const input of [null, [], { worktrees: 'bad' }]) expect(parseTrees(input)).toBeNull();
  worktreesChannel.apply(
    's',
    parseTrees({ worktrees: [{ id: 'tree' }, null], errorTarget: { action: 'close', id: 'tree' } })!,
  );
  expect(worktreeActivity.select(worktreeActivity.store.state, 's').worktrees).toEqual([{ id: 'tree' }]);
  expect(worktreeActivitySource.isActive('s')).toBe(false);
  for (const target of [null, { action: 'close', id: '' }, { action: 'unknown' }])
    expect(parseTrees({ worktrees: [], errorTarget: target })?.errorTarget).toBeUndefined();
  expect(parseTrees({ worktrees: [], errorTarget: { action: 'create' } })?.errorTarget).toEqual({
    action: 'create',
  });
  worktreesChannel.apply('s', parseTrees({ worktrees: [], pending: 'creating' })!);
  expect(worktreeActivitySource.isActive('s')).toBe(true);
  const stopChanges = gitChangesActivitySource.subscribe(() => {});
  const stopTrees = worktreeActivitySource.subscribe(() => {});
  stopChanges();
  stopTrees();
  gitChanges.reset();
  worktreeActivity.reset();
});

it('retains native review notes until explicitly removed or cleared', async () => {
  const { gitReview, addReviewComment, removeReviewComment, clearReviewComments } =
    await import('../src/extensions/workspaces/sessions/(frontend)/_lib/gitReviewStore.native');
  gitReview.reset();
  addReviewComment('s', { path: 'file.ts', relPath: 'file.ts', body: 'Check this', snippet: 'line' });
  const note = gitReview.select(gitReview.store.state, 's').comments[0]!;
  expect(note).toMatchObject({ path: 'file.ts', body: 'Check this' });
  removeReviewComment('s', 'other');
  expect(gitReview.select(gitReview.store.state, 's').comments).toHaveLength(1);
  removeReviewComment('s', note.id);
  expect(gitReview.select(gitReview.store.state, 's').comments).toEqual([]);
  addReviewComment('s', { path: 'file.ts', relPath: 'file.ts', body: 'Another', snippet: '' });
  clearReviewComments('s');
  expect(gitReview.select(gitReview.store.state, 's').comments).toEqual([]);
  gitReview.reset();
});

describe('native Activity contribution identity', () => {
  it('keeps its group, slot and package identity on the strict native target', async () => {
    const packageDir = fileURLToPath(new URL('../', import.meta.url));
    const graph = scanExtensions({ packageDir });
    const target = resolveTarget(graph, 'native');
    expect(target.contributions.every(({ entry }) => entry.platform === 'native')).toBe(true);
    const source = renderNativeEntry(target, {
      packageName: '@agimon-ai/po-git',
      pluginId: 'git',
      root: 'src/extensions',
      entryDir: 'generated',
    });
    expect(source).toContain('activity.git');
    expect(source).toContain("name: 'git'");
    expect(source).toContain("id: 'git'");
  });
});

it('binds native worktree and sync actions to their owning hub channels and disposes them', async () => {
  const { vi } = await import('vitest');
  const { startWorktreeRuntime, requestWorktreeCreate, requestWorktreeClose } =
    await import('../src/extensions/workspaces/sessions/(frontend)/_lib/worktreesActivityStore.native');
  const { startGitChangesRuntime, requestGitSync } =
    await import('../src/extensions/workspaces/sessions/(frontend)/_lib/gitChangesStore.native');
  const sendHubFrame = vi.fn();
  const runtime = { sendHubFrame, sendSessionFrame: vi.fn(), invokeServerMethod: vi.fn(), onHubConnected: vi.fn() };
  const stopWorktrees = startWorktreeRuntime(runtime);
  const stopChanges = startGitChangesRuntime(runtime);
  requestWorktreeCreate('s', ' wt/fix ', ' main ', 'reservation');
  requestWorktreeClose('s', 'tree-id');
  requestGitSync('s', 'push');
  requestGitSync('s', 'push', true);
  expect(sendHubFrame.mock.calls.map(([frame]) => frame)).toEqual([
    {
      type: 'git_worktrees',
      sessionId: 's',
      payload: { action: 'create', branch: 'wt/fix', baseRef: 'main', reservationId: 'reservation' },
    },
    { type: 'git_worktrees', sessionId: 's', payload: { action: 'close', id: 'tree-id' } },
    { type: 'git_changes', sessionId: 's', payload: { action: 'push' } },
    { type: 'git_changes', sessionId: 's', payload: { action: 'push', force: true } },
  ]);
  stopChanges();
  stopWorktrees();
  requestGitSync('s', 'pull');
  requestWorktreeClose('s', 'tree-id');
  expect(sendHubFrame).toHaveBeenCalledTimes(4);
});

it('groups worktrees by attention flags and keeps close failures attached to their checkout', async () => {
  const { worktreesPresentation } =
    await import('../src/extensions/workspaces/sessions/(frontend)/_lib/worktreesActivityStore.native');
  const working = {
    id: 'working',
    branch: 'wt/working',
    path: '/working',
    sessionId: 'child',
    orphaned: false,
    unowned: false,
  };
  const orphaned = { ...working, id: 'missing', orphaned: true };
  const unowned = { ...working, id: 'ended', unowned: true, sessionId: null };
  const state: WorktreesSession = {
    worktrees: [working, orphaned, unowned],
    pending: undefined,
    error: 'Dirty checkout',
    errorTarget: { action: 'close', id: 'working' },
  };
  expect(worktreesPresentation(state)).toEqual({
    working: [working],
    attention: [orphaned, unowned],
    starting: false,
    closeErrorId: 'working',
  });
  for (const pending of ['creating', 'creating branch wt/fix…', 'starting session…']) {
    expect(worktreesPresentation({ ...state, pending }).starting).toBe(true);
  }
  expect(worktreesPresentation({ ...state, pending: 'closing…' }).starting).toBe(false);
  expect(worktreesPresentation({ ...state, errorTarget: { action: 'create' } }).closeErrorId).toBeUndefined();
  expect(worktreesPresentation({ ...state, worktrees: [] }).working).toEqual([]);
});

it('keeps the requested branch while starting, then drops it on arrival or refusal', async () => {
  const { vi } = await import('vitest');
  const { startWorktreeRuntime, requestWorktreeCreate, worktreeActivity, worktreesChannel, worktreesPresentation } =
    await import('../src/extensions/workspaces/sessions/(frontend)/_lib/worktreesActivityStore.native');
  worktreeActivity.reset();
  const stop = startWorktreeRuntime({
    sendHubFrame: vi.fn(),
    sendSessionFrame: vi.fn(),
    invokeServerMethod: vi.fn(),
    onHubConnected: vi.fn(),
  });
  const state = () => worktreeActivity.select(worktreeActivity.store.state, 's');
  requestWorktreeCreate('s', ' wt/new ', '');
  expect(state()).toMatchObject({ requestedBranch: 'wt/new', pending: 'creating', worktrees: [] });
  worktreesChannel.apply('s', { worktrees: [], pending: 'starting session…', error: undefined });
  expect(state().requestedBranch).toBe('wt/new');
  worktreesChannel.apply('s', {
    worktrees: [{ id: 'new', branch: 'wt/new', path: '/new', sessionId: 'child', orphaned: false, unowned: false }],
    pending: undefined,
    error: undefined,
  });
  expect(state().requestedBranch).toBeUndefined();
  requestWorktreeCreate('s', 'wt/next', '');
  worktreesChannel.apply('s', {
    worktrees: [{ id: 'next', branch: 'wt/next', path: '/next', sessionId: 'child', orphaned: false, unowned: false }],
    pending: 'starting session…',
    error: undefined,
  });
  expect(worktreesPresentation(state()).starting).toBe(false);
  requestWorktreeCreate('s', 'wt/refused', '');
  worktreesChannel.apply('s', {
    worktrees: [],
    pending: undefined,
    error: 'Creation refused',
    errorTarget: { action: 'create' },
  });
  expect(state().requestedBranch).toBeUndefined();
  expect(state().error).toBe('Creation refused');
  stop();
  worktreeActivity.reset();
});
