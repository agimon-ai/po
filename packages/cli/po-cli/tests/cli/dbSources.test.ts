import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';
import { defineEffectServerPlugin, defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { rootCompositions } from '../../src/builders/cli/sessionComposition';
import * as reload from '../../src/builders/server/packageReloadCheck';
import { runDb } from '../../src/cli/commands/db';
import { databaseSources } from '../../src/cli/commands/db/sources';

vi.mock('../../src/builders/cli/sessionComposition', () => ({ rootCompositions: vi.fn() }));

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-db-sources-'));
const environment = { PO_HOME: path.join(home, 'custom') };
beforeEach(() => {
  fs.mkdirSync(environment.PO_HOME, { recursive: true });
  fs.writeFileSync(
    path.join(environment.PO_HOME, 'presets.yaml'),
    'defaultPreset: minimal\nlayers: {}\npreset:\n  minimal: []\n',
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

it('returns the required host contribution without creating database files', async () => {
  vi.mocked(rootCompositions).mockResolvedValue([]);
  expect(await databaseSources(home, environment)).toMatchObject([
    { ownerPackage: '@agimon-ai/po-cli', required: true, contributions: [{ prefix: 'agimon_ai_po_cli_a387c28a' }] },
  ]);
  expect(rootCompositions).toHaveBeenCalledWith(
    expect.objectContaining({ root: environment.PO_HOME, homeDirectory: home, environment }),
  );
  expect(fs.readdirSync(environment.PO_HOME)).toEqual(['presets.yaml']);
});

it('imports migrations only after admission across scopes, without mounting roots or writing snapshots', async () => {
  const fixture = (name: string, scopes: string[], selected = 'minimal') => {
    const directory = path.join(home, name);
    fs.mkdirSync(directory, { recursive: true });
    const dist = './server.mjs';
    const migrations = {
      version: 1,
      dist: './migrations.mjs',
      namespaces: [{ prefix: sanitizePluginDbPrefix(name), dialects: ['sqlite', 'postgres'] }],
    };
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({ name, poServer: { entry: './server.ts', dist, scopes, migrations, required: true } }),
    );
    for (const file of [dist, migrations.dist]) fs.writeFileSync(path.join(directory, file), '');
    return {
      preset: { name: selected },
      selections: [],
      layers: [],
      fingerprint: name,
      packageEntries: [path.join(directory, dist)],
    };
  };
  vi.mocked(rootCompositions).mockResolvedValue([
    fixture('@agimon-ai/po-cli', ['host', 'workspace', 'session']),
    fixture('notes', ['host', 'session']),
    fixture('tasks', ['workspace']),
    fixture('chat', ['session']),
    fixture('disabled', ['host'], 'another'),
    fixture('invalid', ['host']),
    fixture('mismatch', ['host']),
  ]);
  const mounted = vi.fn();
  const migrations: string[] = [];
  const cache = reload.createLiveModuleCache(async (url) => {
    const name = url.includes('/@agimon-ai/po-cli/') ? '@agimon-ai/po-cli' : path.basename(path.dirname(url));
    if (url.endsWith('/migrations.mjs')) {
      migrations.push(name);
      return {
        default: [
          {
            ownerPackage: name,
            prefix: name === 'mismatch' ? 'other' : sanitizePluginDbPrefix(name),
            migrations: { sqlite: [], postgres: [] },
          },
        ],
      };
    }
    const host = { roots: [defineRoot(Effect.sync(mounted))], contributions: {} };
    return { default: name === 'invalid' ? null : defineEffectServerPlugin({ name, host }) };
  });
  vi.spyOn(reload, 'createLiveModuleCache').mockReturnValue(cache);
  const before = fs.readdirSync(home, { recursive: true });
  const sources = await databaseSources(home, environment);
  expect(sources.map(({ ownerPackage }) => ownerPackage)).toEqual(['@agimon-ai/po-cli', 'notes', 'tasks', 'chat']);
  expect(sources.slice(1).every(({ required }) => !required)).toBe(true);
  expect(migrations.sort()).toEqual(['chat', 'mismatch', 'notes', 'tasks']);
  expect(mounted).not.toHaveBeenCalled();
  expect(fs.readdirSync(home, { recursive: true })).toEqual(before);
});

it('plans in memory on a fresh home and only initializes storage on migrate --apply', async () => {
  vi.mocked(rootCompositions).mockResolvedValue([]);
  fs.unlinkSync(path.join(environment.PO_HOME, 'presets.yaml'));
  const run = async (...args: string[]) => {
    const chunks: string[] = [];
    const code = await runDb(
      ['db', ...args],
      { HOME: home, ...environment },
      {
        write: (chunk) => void chunks.push(chunk),
      },
    );
    return { code, text: chunks.join('') };
  };
  const plan = await run('migrate', '--dry-run');
  expect(plan).toMatchObject({ code: 0, text: expect.stringContaining('agimon_ai_po_cli_a387c28a') });
  expect(plan.text).toContain('pending 1');
  expect(await run('gc', '--orphans', '--apply')).toMatchObject({
    code: 1,
    text: expect.stringContaining('No Po database'),
  });
  expect(fs.readdirSync(environment.PO_HOME)).toEqual([]);
  expect(await run('migrate', '--apply')).toMatchObject({ code: 0, text: expect.stringContaining(' committed') });
  const status = await run('status', '--json');
  expect(status.code).toBe(0);
  expect(JSON.parse(status.text).namespaces).toMatchObject([
    { prefix: 'agimon_ai_po_cli_a387c28a', pending: [], committed: false },
  ]);
  expect(await run('gc', '--orphans')).toEqual({ code: 0, text: 'No orphaned session rows.\n' });
});
