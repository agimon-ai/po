import { ArtifactAccessError, moveArtifact } from '@agimon-ai/po-artifact/artifactFiles';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import { createSpaceService } from '../../src/services/space';

const testPath = createNodePlatform().path;

vi.mock('@agimon-ai/po-artifact/artifactFiles', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-artifact/artifactFiles')>()),
  moveArtifact: vi.fn(),
}));

describe('competing moves', () => {
  it('lets one of two moves to one name win and refuses the other, instead of overwriting', async () => {
    // The edge move checks for the name, then renames: two unserialised moves would both pass the check.
    const landed = new Map<string, string>();
    vi.mocked(moveArtifact).mockImplementation(async (_path, sourceRoot, targetRoot, requested) => {
      const destination = `${targetRoot}/${requested}`;
      if (landed.has(destination)) throw new ArtifactAccessError({ message: 'Taken.', status: 409 });
      await new Promise((resolve) => setTimeout(resolve, 5));
      landed.set(destination, sourceRoot);
      return {};
    });
    const space = createSpaceService({
      path: testPath,
      personal: { root: '/home/po-host-artifacts' },
      usersRoot: '/home/po-space/users',
    });
    const signal = new AbortController().signal;
    const results = await Promise.allSettled([
      space.moveIn({}, 'personal', { root: '/sessions/a', path: 'report.md' }, signal),
      space.moveIn({}, 'personal', { root: '/sessions/b', path: 'report.md' }, signal),
    ]);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
    expect((results[1] as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
    expect(landed.get('/home/po-host-artifacts/report.md')).toBe('/sessions/a');
  });
});
