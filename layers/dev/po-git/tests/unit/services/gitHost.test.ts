import { expect, it, vi } from 'vitest';

import { createBranchDiff, parseUnifiedDiff } from '../../../src/services/branchDiff/index.edge';
import type { GitHost } from '../../../src/services/gitHost';
import { createGitSync } from '../../../src/services/gitSync/index.edge';
import { createWorktreeOperations } from '../../../src/services/worktreeOperations/index.edge';
import type { WorktreeGit } from '../../../src/types/worktreeRegistry';

const cwd = '/checkout';
const context = { cwd, auth: { method: 'https', host: 'example.org', username: 'reader', token: 'secret' } } as const;

it('denies unavailable host operations without touching local git or setup', async () => {
  const startSetup = vi.fn();
  const worktrees = createWorktreeOperations({ git: {} as WorktreeGit, startSetup });
  const signal = new AbortController().signal;
  await expect(worktrees.workspaceHistory(cwd, signal)).rejects.toMatchObject({ status: 403 });
  await expect(worktrees.workspaceStatus(cwd, signal)).rejects.toMatchObject({ status: 403 });
  await expect(worktrees.spawn({ cwd }, { branch: 'main' })).rejects.toMatchObject({ status: 403 });
  await expect(createGitSync({ homeDir: '' }).pull(context)).rejects.toMatchObject({ status: 403 });
  await expect(createBranchDiff().review(cwd)).rejects.toMatchObject({ status: 403 });
  expect(startSetup).not.toHaveBeenCalled();
});

it.each([
  ['trusted-session', 'pull'],
  ['untrusted-project', 'push'],
])('refuses %s / %s grants for push', async (trustClass, approvedOperation) => {
  const run = vi.fn();
  const gitHost = { push: async () => ({ trustClass, approvedOperation, run }) } as GitHost;
  await expect(createGitSync({ homeDir: '', gitHost }).push(context, true)).rejects.toMatchObject({ status: 403 });
  expect(run).not.toHaveBeenCalled();
});

it('verifies each force choice without forwarding credentials or the environment', async () => {
  const push = vi.fn<NonNullable<GitHost['push']>>().mockResolvedValueOnce({
    approvedOperation: 'push',
    trustClass: 'trusted-session',
    run: async () => ({ outcome: 'done' }),
  });
  const sync = createGitSync({ homeDir: '', baseEnv: { TOKEN: 'private' }, gitHost: { push } });
  await expect(sync.push(context, false)).resolves.toEqual({ outcome: 'done' });
  await expect(sync.push(context, true)).rejects.toMatchObject({ status: 403 });
  expect(push.mock.calls).toEqual([
    [{ cwd }, false],
    [{ cwd }, true],
  ]);
});

it('binds worktree and review requests to the host and honors revocation before execution', async () => {
  const controller = new AbortController();
  const run = vi.fn();
  const gitHost: GitHost = {
    list: async (ctx) => {
      expect(ctx).toEqual({ cwd, sessionId: 's' });
      return { approvedOperation: 'list', trustClass: 'trusted-session', run: async () => [] };
    },
    review: async (root, options) => {
      expect(root).toBe(cwd);
      expect(options?.recordedBaseRef).toBe('main');
      controller.abort(new Error('revoked'));
      return { approvedOperation: 'review', trustClass: 'trusted-session', run };
    },
  };
  const worktrees = createWorktreeOperations({ gitHost, git: {} as WorktreeGit });
  await expect(worktrees.list({ cwd, sessionId: 's' })).resolves.toEqual([]);
  const diff = createBranchDiff({}, undefined, gitHost);
  await expect(diff.review(cwd, { recordedBaseRef: 'main', signal: controller.signal })).rejects.toThrow('revoked');
  expect(run).not.toHaveBeenCalled();
  expect(parseUnifiedDiff('@@ -0,0 +1 @@\n+text').rows).toBe(1);
});
