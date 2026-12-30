import { resolve } from 'node:path';

import { expect, it } from 'vitest';
import { createTestHarness } from 'wrangler';

it('Computer Workspace store shares the session Durable Object SQLite with Po files', async () => {
  const server = createTestHarness({
    root: resolve(import.meta.dirname, '..'),
    workers: [{ configPath: 'wrangler.computer.jsonc' }],
  });
  try {
    await server.listen();
    const response = await server.fetch('/');
    const result = await response.json();
    expect(response.status, JSON.stringify(result)).toBe(200);
    expect(result).toEqual({
      text: 'hello',
      bigSize: 3 * 1024 * 1024,
      entries: ['big.bin', 'src'],
      poTable: true,
      vfsTable: true,
      hasContainerHost: true,
      callbackWithoutSecret: 401,
    });

    const scaffoldResponse = await server.fetch('/scaffold-routed');
    const scaffoldResult = await scaffoldResponse.json();
    expect(scaffoldResponse.status, JSON.stringify(scaffoldResult)).toBe(200);
    expect(scaffoldResult).toEqual({
      publicHas503Code: true,
      publicHasRecovery: true,
      workspaceAbsentAfterPublic: true,
      directStatus: 503,
      savedSetIds: ['documents', 'team-notes'],
    });
  } finally {
    await server.close();
  }
});
