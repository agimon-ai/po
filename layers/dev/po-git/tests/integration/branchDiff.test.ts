import fs from 'node:fs';
import path from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createBranchDiff, parseUnifiedDiff } from '../../src/services/branchDiff';
import * as gitCli from '../../src/services/gitCli/process';
import { createGitSandbox, createTestGitHost, type GitSandbox } from '../support/gitSandbox';

const testHost = createTestGitHost();
const createTestBranchDiff = (
  env?: Readonly<Record<string, string | undefined>>,
  invocation?: Parameters<typeof createBranchDiff>[1],
) => createBranchDiff(env, invocation, undefined, testHost);

let sandbox: GitSandbox;

beforeEach(() => {
  sandbox = createGitSandbox('po-git-diff-');
  // The service runs git with the hub's environment; point it at the sandbox's config.
  vi.stubEnv('GIT_CONFIG_GLOBAL', sandbox.env.GIT_CONFIG_GLOBAL!);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
});

afterEach(() => {
  vi.unstubAllEnvs();
  sandbox.dispose();
});

describe('parseUnifiedDiff', () => {
  it('numbers context and additions on the new side and removals on the old', () => {
    const diff = [
      'diff --git a/x b/x',
      '--- a/x',
      '+++ b/x',
      '@@ -10,3 +10,4 @@ fn',
      ' keep',
      '-old',
      '+new',
      '+added',
      ' tail',
      '\\ No newline at end of file',
      '@@ -40 +41 @@',
      '-gone',
      '+here',
      '',
    ].join('\n');
    const parsed = parseUnifiedDiff(diff);
    expect(parsed.binary).toBe(false);
    expect(parsed.rows).toBe(7);
    expect(parsed.hunks).toEqual([
      {
        start: 10,
        rows: [
          { marker: ' ', line: 10, content: 'keep' },
          { marker: '-', line: 11, content: 'old' },
          { marker: '+', line: 11, content: 'new' },
          { marker: '+', line: 12, content: 'added' },
          { marker: ' ', line: 13, content: 'tail' },
        ],
      },
      {
        start: 41,
        rows: [
          { marker: '-', line: 40, content: 'gone' },
          { marker: '+', line: 41, content: 'here' },
        ],
      },
    ]);
  });

  it('notices a binary diff', () => {
    expect(parseUnifiedDiff('diff --git a/p b/p\nBinary files a/p and b/p differ\n').binary).toBe(true);
  });
});

describe('branch review', () => {
  it('counts commits since the base plus staged, unstaged and untracked work', async () => {
    const repo = sandbox.repository('repo');
    sandbox.remote(repo, 'origin');
    sandbox.git(repo, 'checkout', '-q', '-b', 'feat/x');
    sandbox.commit(repo, 'src/a.ts', 'one\ntwo\n', 'branch work');
    fs.writeFileSync(path.join(repo, 'README.md'), '# repo\nstaged\n');
    sandbox.git(repo, 'add', 'README.md');
    fs.writeFileSync(path.join(repo, 'src/a.ts'), 'one\nTWO\n');
    fs.writeFileSync(path.join(repo, 'notes.md'), 'a\nb\nc');
    fs.writeFileSync(path.join(repo, 'blob.bin'), Buffer.from([1, 0, 2]));

    const review = await createTestBranchDiff().review(repo);
    expect(review?.changes).toMatchObject({
      branch: 'feat/x',
      base: 'origin/main',
      files: 4,
      added: 1 + 2 + 3,
      removed: 0,
    });
    expect(review?.summary.files.map((file) => [file.path, file.status])).toEqual([
      ['blob.bin', 'untracked'],
      ['notes.md', 'untracked'],
      ['README.md', 'modified'],
      ['src/a.ts', 'added'],
    ]);
    expect(review?.summary.files.find((file) => file.path === 'blob.bin')?.binary).toBe(true);
    expect(review?.summary.mergeBase).toMatch(/^[0-9a-f]{7}$/u);
  });

  it('draws tracked hunks against the merge base and untracked files as all added', async () => {
    const repo = sandbox.repository('repo');
    sandbox.remote(repo, 'origin');
    fs.writeFileSync(path.join(repo, 'README.md'), '# changed\n');
    fs.writeFileSync(path.join(repo, 'new.txt'), 'x\ny\n');
    const diff = createTestBranchDiff();
    const review = (await diff.review(repo))!;

    const readme = await diff.fileDiff(review, 'README.md');
    expect(readme.hunks[0]?.rows).toEqual([
      { marker: '-', line: 1, content: '# repo' },
      { marker: '+', line: 1, content: '# changed' },
    ]);
    const created = await diff.fileDiff(review, 'new.txt');
    expect(created.hunks).toEqual([
      {
        start: 1,
        rows: [
          { marker: '+', line: 1, content: 'x' },
          { marker: '+', line: 2, content: 'y' },
        ],
      },
    ]);
    await expect(diff.fileDiff(review, '../outside')).rejects.toThrow(/not in this review/u);
  });

  it('shows a symlink by its link text and never follows it', async () => {
    const repo = sandbox.repository('repo');
    const secret = path.join(sandbox.root, 'secret.txt');
    fs.writeFileSync(secret, 'top secret\n');
    fs.symlinkSync(secret, path.join(repo, 'link'));
    const diff = createTestBranchDiff();
    const review = (await diff.review(repo))!;
    const link = await diff.fileDiff(review, 'link');
    expect(JSON.stringify(link)).not.toContain('top secret');
    expect(link.hunks[0]?.rows[0]?.content).toBe(secret);
  });

  it("uses a worktree's recorded base, but not when that base is the branch itself", async () => {
    const repo = sandbox.repository('repo');
    sandbox.git(repo, 'branch', 'develop');
    sandbox.git(repo, 'checkout', '-q', '-b', 'feat/y');
    sandbox.commit(repo, 'y.txt', 'y\n', 'y');
    const diff = createTestBranchDiff();
    expect((await diff.review(repo, { recordedBaseRef: 'develop' }))?.changes).toMatchObject({
      base: 'develop',
      files: 1,
    });
    // No remote at all and the recorded base is the branch: only uncommitted work counts.
    expect((await diff.review(repo, { recordedBaseRef: 'feat/y' }))?.changes).toMatchObject({ files: 0 });
    expect((await diff.review(repo, { recordedBaseRef: 'feat/y' }))?.changes.base).toBeUndefined();
  });

  it.each(['main', 'wt/fix-auth'])(
    'reviews a linked worktree against recorded base %s, not its parent checkout',
    async (recordedBaseRef) => {
      const repo = sandbox.repository('repo');
      sandbox.remote(repo, 'origin');
      const checkout = path.join(sandbox.root, 'worktree');
      sandbox.git(repo, 'worktree', 'add', '-q', '-b', 'wt/fix-auth', checkout, 'main');
      sandbox.commit(checkout, 'committed.txt', 'committed\n', 'branch work');
      fs.writeFileSync(path.join(checkout, 'README.md'), '# child edit\n');
      sandbox.git(checkout, 'add', 'README.md');
      fs.writeFileSync(path.join(checkout, 'notes.txt'), 'child note\n');
      fs.writeFileSync(path.join(repo, 'parent-only.txt'), 'not in the worktree\n');

      const diff = createTestBranchDiff();
      const review = (await diff.review(checkout, { recordedBaseRef }))!;
      expect(review.changes).toMatchObject({
        branch: 'wt/fix-auth',
        base: 'origin/main',
        added: 3,
        removed: 1,
        files: 3,
      });
      expect(review.summary.files.map((file) => file.path)).toEqual(['committed.txt', 'notes.txt', 'README.md']);
      expect((await diff.fileDiff(review, 'README.md')).hunks[0]?.rows).toEqual([
        { marker: '-', line: 1, content: '# repo' },
        { marker: '+', line: 1, content: '# child edit' },
      ]);
    },
  );

  it('reports the upstream gap, and nothing outside a repository', async () => {
    const repo = sandbox.repository('repo');
    const remote = sandbox.remote(repo, 'origin');
    sandbox.commit(repo, 'ahead.txt', 'a\n', 'ahead');
    const other = sandbox.clone(remote, 'other');
    sandbox.commit(other, 'behind.txt', 'b\n', 'behind');
    sandbox.git(other, 'push', '-q');
    sandbox.git(repo, 'fetch', '-q');
    expect((await createTestBranchDiff().review(repo))?.changes.upstream).toEqual({
      ref: 'origin/main',
      ahead: 1,
      behind: 1,
    });

    const plain = path.join(sandbox.root, 'plain');
    fs.mkdirSync(plain);
    expect(await createTestBranchDiff().review(plain)).toBeUndefined();
  });
});

it('measures branch review with 64 untracked files', async () => {
  const repo = sandbox.repository('repo');
  sandbox.remote(repo, 'origin');
  const names = Array.from({ length: 64 }, (_, i) => 'file-' + i + '.txt');
  for (const name of names) fs.writeFileSync(path.join(repo, name), 'one\ntwo\n');
  const diff = createTestBranchDiff();
  const report = process.env.PO_GIT_PERF === '1';
  const samples: number[] = [];
  const git = { calls: 0, active: 0, peak: 0 };
  const reads = { calls: 0, active: 0, peak: 0 };
  async function track<T>(counter: typeof git, work: () => Promise<T>) {
    counter.calls++;
    counter.peak = Math.max(counter.peak, ++counter.active);
    try {
      return await work();
    } finally {
      counter.active--;
    }
  }
  const { runGit } = gitCli;
  const readBinaryFile = testHost.fs.readBinaryFile.bind(testHost.fs);
  const commands = vi.spyOn(gitCli, 'runGit').mockImplementation((...args) => track(git, () => runGit(...args)));
  const files = vi
    .spyOn(testHost.fs, 'readBinaryFile')
    .mockImplementation(((...args: Parameters<typeof readBinaryFile>) =>
      track(reads, () => readBinaryFile(...args))) as typeof readBinaryFile);
  try {
    for (let i = 0; i < (report ? 21 : 1); i++) {
      const start = performance.now();
      const review = await diff.review(repo);
      const elapsed = performance.now() - start;
      expect(review?.changes).toMatchObject({ files: names.length, added: names.length * 2 });
      expect(git.peak).toBeGreaterThan(1);
      expect(git.peak).toBeLessThanOrEqual(4);
      expect(git.calls).toBeLessThanOrEqual(Math.max(i, 1) * 12);
      expect(reads.calls).toBe(Math.max(i, 1) * names.length);
      expect(reads.peak).toBeGreaterThan(1);
      expect(reads.peak).toBeLessThanOrEqual(8);
      expect(git.active).toBe(0);
      expect(reads.active).toBe(0);
      if (i === 0) {
        for (const counter of [git, reads]) counter.calls = counter.peak = 0;
      } else samples.push(elapsed);
    }
    if (report) {
      samples.sort((a, b) => a - b);
      console.info({ samples: samples.length, git, reads, p50Ms: samples[9], p95Ms: samples[18] });
    }
  } finally {
    files.mockRestore();
    commands.mockRestore();
  }
}, 30000);

it.skipIf(process.platform === 'win32')(
  'interrupts and joins an active git child through the caller invocation',
  async () => {
    const controller = new AbortController();
    const marker = path.join(sandbox.root, 'started');
    fs.writeFileSync(path.join(sandbox.root, 'git'), '#!/bin/sh\necho $$ > started\nexec /bin/sleep 30\n', {
      mode: 0o755,
    });
    const diff = createTestBranchDiff(
      { PATH: sandbox.root },
      {
        runExit(program, options) {
          expect(options?.signal).toBe(controller.signal);
          return Effect.runPromiseExit(program, options);
        },
      },
    );
    const pending = diff.review(sandbox.root, { signal: controller.signal });
    try {
      await vi.waitFor(() => expect(fs.existsSync(marker)).toBe(true));
    } finally {
      controller.abort();
      await expect(pending).rejects.toBe(controller.signal.reason);
    }
    const pid = Number(fs.readFileSync(marker, 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
  },
);

it('preserves sorting and both listing limits while counting in parallel', async () => {
  const repo = sandbox.repository('repo');
  for (let i = 500; i >= 0; i--) fs.writeFileSync(path.join(repo, String(i).padStart(3, '0') + '.txt'), 'one\n');
  const result = await createTestBranchDiff().review(repo);
  expect(result?.changes).toMatchObject({ files: 501, added: 200, truncated: true });
  expect(result?.summary.files).toHaveLength(500);
  expect(result?.summary.files[0]?.path).toBe('000.txt');
  expect(result?.summary.files.at(-1)?.path).toBe('499.txt');
});
