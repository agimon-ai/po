import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { exportApiContracts } from '../../src/builders/apiContractExport';
import { runApiExport } from '../../src/cli/commands/api-export';

const fixture = vi.hoisted(() => ({ root: '' }));
vi.mock('@agimon-ai/po-config/config', async (original) => ({
  ...(await original<object>()),
  globalPoConfigDirectory: () => path.join(fixture.root, 'global'),
}));
vi.mock('@agimon-ai/po-config/presets', async (original) => ({
  ...(await original<object>()),
  readPresetsConfig: async () => ({
    defaultPreset: 'default',
    preset: { default: { layers: [] }, alternate: { layers: ['optional'] } },
  }),
}));
vi.mock('../../src/composition/repository', () => ({
  resolvePoConfigurationRoot: () => path.join(fixture.root, 'workspace'),
}));
// Each root composes one server package named after the root.
vi.mock('../../src/builders/cli/sessionComposition', () => ({
  rootCompositions: async ({ root }: { root: string }) => [{ root }],
}));
vi.mock('../../src/builders/server', () => ({
  serverPackageCandidates: ([composition]: { root: string }[]) => {
    const name = path.basename(composition!.root);
    return [
      {
        declaration: {
          packageName: name,
          packageDir: path.join(fixture.root, `${name}-package`),
          scopes: ['host', 'workspace', 'session'],
        },
        module: '',
        owners: [
          { preset: 'default', layer: 'default' },
          { preset: 'alternate', layer: 'optional' },
        ],
      },
    ];
  },
}));

/** One installed package whose built contract module is read straight from its dist. */
function installedPackage(name: string, contractModule: string | undefined) {
  const root = path.join(fixture.root, `${name}-package`);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      name,
      version: '1.2.3',
      ...(contractModule === undefined
        ? {}
        : { poServer: { contracts: { entry: './src/contract.ts', dist: './dist/contract.mjs' } } }),
    }),
  );
  if (contractModule !== undefined) fs.writeFileSync(path.join(root, 'dist', 'contract.mjs'), contractModule);
}

function contractModule(name: string): string {
  const contract = {
    version: 1,
    dynamic: [],
    sockets: [],
    http: (['host', 'workspace', 'session'] as const).map((scope) => ({
      id: 'read',
      scope,
      basePath: name,
      path: '/read',
      method: 'GET',
      authentication: 'owner',
      description: 'Read fixture.',
      responses: { '200': { description: 'Fixture.', schema: { type: 'string' } } },
    })),
  };
  return `export default ${JSON.stringify(contract)};\n`;
}

beforeEach(() => {
  fixture.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-api-export-')));
  installedPackage('global', contractModule('global'));
  installedPackage('workspace', contractModule('workspace'));
});
afterEach(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
const options = () => ({
  cwd: fixture.root,
  homeDirectory: fixture.root,
  outputDirectory: path.join(fixture.root, 'out'),
});

it('exports the host default, workspace default, and selected session preset with stable checksums', async () => {
  const manifest = await exportApiContracts({ ...options(), preset: 'alternate' });
  expect(manifest.complete).toBe(true);
  expect(manifest.selections).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ scope: 'host', preset: 'default' }),
      expect.objectContaining({ scope: 'workspace', preset: 'default' }),
      expect.objectContaining({ scope: 'session', preset: 'alternate' }),
    ]),
  );
  const read = (name: string) => fs.readFileSync(path.join(options().outputDirectory, name), 'utf8');
  const first = read('manifest.json');
  const saved = JSON.parse(first) as { artifacts: Record<string, { sha256: string }> };
  for (const [name, entry] of Object.entries(saved.artifacts))
    expect(crypto.createHash('sha256').update(read(name)).digest('hex')).toBe(entry.sha256);
  await exportApiContracts({ ...options(), preset: 'alternate' });
  expect(read('manifest.json')).toBe(first);
  const document = JSON.parse(read('openapi.json')) as { paths: Record<string, unknown> };
  expect(Object.keys(document.paths).sort()).toEqual([
    '/api/plugins/global/read',
    '/api/workspaces/{workspaceId}/plugins/workspace/read',
    '/api/workspaces/{workspaceId}/sessions/{sessionId}/plugins/workspace/read',
  ]);
});

it('writes a reviewable incomplete bundle and fails strict mode', async () => {
  installedPackage('workspace', undefined);
  const output = { write: vi.fn() };
  expect(
    await runApiExport(['api-export', '--out', 'out', '--strict'], { HOME: fixture.root }, fixture.root, output),
  ).toBe(1);
  expect(JSON.parse(fs.readFileSync(path.join(options().outputDirectory, 'manifest.json'), 'utf8'))).toMatchObject({
    complete: false,
    gaps: expect.arrayContaining([expect.objectContaining({ packageName: 'workspace' })]),
  });
  expect(await runApiExport(['api-export', '--out', 'out'], { HOME: fixture.root }, fixture.root, output)).toBe(0);
});

it('records a contract module that throws or escapes its package as a gap', async () => {
  installedPackage('global', 'throw new Error("contract exploded");\n');
  const manifest = await exportApiContracts(options());
  expect(manifest.complete).toBe(false);
  expect(manifest.gaps).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ packageName: 'global', reason: expect.stringContaining('contract exploded') }),
    ]),
  );

  const root = path.join(fixture.root, 'workspace-package');
  fs.rmSync(path.join(root, 'dist', 'contract.mjs'));
  fs.symlinkSync(
    path.join(fixture.root, 'global-package', 'dist', 'contract.mjs'),
    path.join(root, 'dist', 'contract.mjs'),
  );
  const escaped = await exportApiContracts(options());
  expect(escaped.gaps).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ packageName: 'workspace', reason: 'Contract entry escapes package' }),
    ]),
  );
});

it('reports a gap when contract output exceeds the byte limit', async () => {
  installedPackage('global', 'export default "é".repeat(8 * 1024 * 1024);');
  const manifest = await exportApiContracts(options());
  expect(manifest.gaps).toContainEqual(
    expect.objectContaining({ packageName: 'global', reason: 'stdout maxBuffer length exceeded' }),
  );
});

it('refuses an unknown preset without publishing files', async () => {
  await expect(exportApiContracts({ ...options(), preset: 'typo' })).rejects.toThrow('Unknown preset');
  expect(fs.existsSync(options().outputDirectory)).toBe(false);
});

it('validates CLI options and serves help', async () => {
  const output = { write: vi.fn() };
  expect(await runApiExport(['api-export', '--help'], {}, fixture.root, output)).toBe(0);
  await expect(runApiExport(['api-export'], {}, fixture.root, output)).rejects.toThrow('--out');
  await expect(runApiExport(['api-export', '--out'], {}, fixture.root, output)).rejects.toThrow('requires a value');
  await expect(runApiExport(['api-export', '--unknown'], {}, fixture.root, output)).rejects.toThrow('Unknown');
});
