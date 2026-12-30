import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const spawn = vi.fn((_command: string, _args: readonly string[], _options: object) =>
  Object.assign(new EventEmitter(), { unref: vi.fn() }),
);
let entry = '';

vi.mock('../../src/composition/layerPackageInstaller', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/composition/layerPackageInstaller')>()),
  missingLayerPackageSpecifiers: () => ['@scope/missing'],
}));
vi.mock('../../src/builders/server/backgroundSync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/builders/server/backgroundSync')>();
  return {
    ...actual,
    createBackgroundSync: (options: Parameters<typeof actual.createBackgroundSync>[0]) =>
      actual.createBackgroundSync({ ...options, spawn: spawn as never, cliEntry: entry }),
  };
});

const { requestUnsyncedPackages } = await import('../../src/cli/cliApp');

const temporaryRoots: string[] = [];
afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('terminal app background sync', () => {
  it('syncs its own repository without --global, so the repository is registered', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-terminal-sync-')));
    temporaryRoots.push(root);
    entry = path.join(root, 'cli.mjs');
    fs.writeFileSync(entry, '');
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    await requestUnsyncedPackages(root, {
      presetsConfig: { layers: {} } as never,
      selectedLayers: [],
      environment: { HOME: root },
    });

    expect(spawn).toHaveBeenCalledTimes(1);
    const [, args, options] = spawn.mock.calls[0]!;
    expect(args.slice(-5)).toEqual([entry, 'sync', '--json', '--defer-native', '--defer-mcp-app']);
    expect(args).not.toContain('--global');
    expect(options).toMatchObject({ cwd: root, detached: true });
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('arrive on the next launch'));
  });
});
