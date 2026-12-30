import { win32 } from 'node:path';

import { Effect, Path } from 'effect';
import { expect, it, vi } from 'vitest';

import { assertWorkspaceRecord, gitFileTarget, parseWorkspaceRecords } from '../src/services/workspaceRecords';

it('validates registry and approval roots and resolves gitdirs with Windows host semantics', () => {
  const root = 'C:\\repo';
  const share = '\\\\server\\share';
  const record = { id: 'local', root, coordination: { root: share, members: ['peer'] } };
  expect(parseWorkspaceRecords(JSON.stringify([record]), 'registry', vi.fn(), win32)).toEqual([record]);
  expect(() => assertWorkspaceRecord({ ...record, root: 'C:relative' }, win32)).toThrow('Invalid workspace');
  expect(gitFileTarget(root, 'gitdir: ../other', win32)).toBe('C:\\other');
  expect(gitFileTarget(`${share}\\repo`, 'gitdir: ../other', win32)).toBe(`${share}\\other`);
});

it('uses POSIX roots for Worker storage', () => {
  const path = Effect.runSync(Effect.provide(Path.Path, Path.layer));
  for (const root of ['C:\\repo', '\\\\server\\share']) {
    expect(() => assertWorkspaceRecord({ id: 'local', root }, path)).toThrow('Invalid workspace');
  }
  expect(gitFileTarget('/workspace/repo', 'gitdir: ../other', path)).toBe('/workspace/other');
});
