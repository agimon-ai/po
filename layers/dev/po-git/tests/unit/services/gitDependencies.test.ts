import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { expect, it, vi } from 'vitest';

import { GIT_ENGINE_CONTRACT } from '../../../src/schemas/gitEngine';
import { createGitOperationDependencies } from '../../../src/services/gitDependencies';

it.each([
  ['host', false],
  ['workspace', true],
  ['session', true],
] as const)('reads the workspace git engine only outside host scope (%s)', (scope, reads) => {
  const engine = { profiles: vi.fn() };
  const resolve = vi.fn((contract: unknown) => (contract === GIT_ENGINE_CONTRACT ? engine : undefined));
  const deps = createGitOperationDependencies({
    scope: { resolve } as unknown as Pick<PoServerScopeService, 'resolve'>,
    host: { scope, context: { homeDirectory: '/home/po' } as never },
    signal: new AbortController().signal,
  });
  expect(deps.gitEngine?.()).toBe(reads ? engine : undefined);
  expect(resolve.mock.calls.some(([contract]) => contract === GIT_ENGINE_CONTRACT)).toBe(reads);
});

it('sees nothing once its generation has ended', async () => {
  const lifetime = new AbortController();
  const resolve = vi.fn(() => ({}));
  const deps = createGitOperationDependencies({
    scope: { resolve } as unknown as Pick<PoServerScopeService, 'resolve'>,
    host: { scope: 'workspace', context: {} as never },
    signal: lifetime.signal,
  });
  lifetime.abort();
  expect(deps.gitEngine?.()).toBeUndefined();
  await expect(deps.worktreeConfig!('/after-disposal')).rejects.toThrow('filesystem is unavailable');
  expect(resolve).not.toHaveBeenCalled();
});
