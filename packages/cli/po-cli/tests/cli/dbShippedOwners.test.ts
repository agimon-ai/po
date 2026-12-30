import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { rootCompositions } from '../../src/builders/cli/sessionComposition';
import { databaseSources } from '../../src/cli/commands/db/sources';

vi.mock('../../src/builders/cli/sessionComposition', () => ({ rootCompositions: vi.fn() }));

// The real built packages. A fixture that bundles its dependencies cannot show that a shipped model file is refused.
const root = path.resolve('../../..');
const owners = fs
  .globSync('{packages,layers}/*/*/drizzle/migrations.lock.json', { cwd: root })
  .map((file) => path.join(root, path.dirname(path.dirname(file))))
  .filter((directory) => directory !== path.resolve('.'));
const manifestOf = (directory: string) => JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));

let home: string;
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-db-owners-')));
  fs.writeFileSync(path.join(home, 'presets.yaml'), 'defaultPreset: minimal\nlayers: {}\npreset:\n  minimal: []\n');
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

it.each(['sqlite', 'postgres'])(
  'admits the models and history of every shipped owner on %s only',
  async (adapter) => {
    expect(owners).toHaveLength(19);
    fs.writeFileSync(path.join(home, 'config.yaml'), `database:\n  adapter: ${adapter}\n`);
    vi.mocked(rootCompositions).mockResolvedValue([
      {
        preset: { name: 'minimal' },
        selections: [],
        layers: [],
        fingerprint: 'owners',
        packageEntries: owners.map((directory) => path.join(directory, manifestOf(directory).poServer.dist)),
      } as never,
    ]);
    const sources = await databaseSources(home, { HOME: home, PO_HOME: home });
    expect(new Set(sources.map(({ ownerPackage }) => ownerPackage))).toEqual(
      new Set(['@agimon-ai/po-cli', ...owners.map((directory) => String(manifestOf(directory).name))]),
    );
    for (const { ownerPackage, contributions, models } of sources) {
      expect(Object.keys(contributions[0]!.migrations), ownerPackage).toEqual([adapter]);
      const dialects = Object.values(models ?? {}).map(({ dialect }) => dialect);
      expect(new Set(dialects), ownerPackage).toEqual(new Set([adapter]));
    }
  },
  120_000,
);
