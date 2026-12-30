import fs from 'node:fs';
import path from 'node:path';

import { expect, it } from 'vitest';

import { createGitDependencies } from '../../src/services/gitDependencies';
import { createGitSandbox, createTestGitHost } from '../support/gitSandbox';

it('reads bounded checkout evidence without refreshing the index, following parents or invoking filters', async () => {
  const sandbox = createGitSandbox();
  try {
    const cwd = sandbox.repository('workspace');
    const host = createTestGitHost();
    const { operations } = createGitDependencies({}, { host, environment: sandbox.env });
    const signal = new AbortController().signal;
    const head = sandbox.git(cwd, 'rev-parse', 'HEAD').trim();
    expect(await operations.workspaceHistory(cwd, signal)).toEqual([{ id: head, committedAt: expect.any(Number) }]);
    const index = path.join(cwd, '.git', 'index');
    const original = fs.readFileSync(index);
    fs.appendFileSync(path.join(cwd, 'README.md'), 'private content');
    for (let i = 0; i < 21; i++) fs.writeFileSync(path.join(cwd, String(i)), '');
    const status = await operations.workspaceStatus(cwd, signal);
    expect(status.dirtyCount).toBe(22);
    expect(status.changes).toHaveLength(20);
    expect(status.changes[0]).toBe(' M README.md');
    expect(fs.readFileSync(index)).toEqual(original);
    const subdir = path.join(cwd, 'nested');
    fs.mkdirSync(subdir);
    await expect(operations.workspaceHistory(subdir, signal)).rejects.toThrow('unavailable');
    await expect(operations.workspaceStatus(subdir, signal)).rejects.toThrow('unavailable');
    sandbox.git(cwd, 'config', 'filter.unsafe.clean', 'touch ran');
    fs.writeFileSync(path.join(cwd, '.gitattributes'), '*.md filter=unsafe');
    await expect(operations.workspaceStatus(cwd, signal)).rejects.toThrow('unavailable');
    expect(fs.existsSync(path.join(cwd, 'ran'))).toBe(false);
  } finally {
    sandbox.dispose();
  }
});
