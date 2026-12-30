import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { globalPoConfigDirectory } from '../src/exports/config';
import {
  PO_CONFIG_TEMPLATES,
  GLOBAL_PO_SEED_FILES,
  initializeGlobalPoConfigAsync,
  initializeRepositoryPoConfigAsync,
} from '../src/exports/init';
import { testFs, ioContext } from './testFs';

const temporaries: string[] = [];
afterEach(() => {
  while (temporaries.length > 0) fs.rmSync(temporaries.pop()!, { recursive: true, force: true });
});

function root(): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-init-async-')));
  temporaries.push(directory);
  return directory;
}

function snapshot(directory: string): Record<string, { content: string; mode: number }> {
  return Object.fromEntries(
    GLOBAL_PO_SEED_FILES.map((name) => {
      const filePath = path.join(directory, name);
      return [name, { content: fs.readFileSync(filePath, 'utf8'), mode: fs.statSync(filePath).mode & 0o777 }];
    }),
  );
}

describe('async Po config init', () => {
  it('seeds a fresh global directory exactly like the workspace-independent reader', async () => {
    const syncHome = path.join(root(), 'home');
    const asyncBase = root();
    const asyncHome = path.join(asyncBase, 'home');
    const syncResult = await initializeGlobalPoConfigAsync(testFs, ioContext, syncHome, {}, path);
    const asyncResult = await initializeGlobalPoConfigAsync(
      createNodePlatform().env(asyncBase),
      context,
      asyncHome,
      undefined,
      path,
    );
    expect({ ...asyncResult, directory: undefined }).toEqual({ ...syncResult, directory: undefined });
    expect(snapshot(globalPoConfigDirectory(asyncHome, undefined, path))).toEqual(
      snapshot(globalPoConfigDirectory(syncHome, undefined, path)),
    );
    expect(fs.statSync(globalPoConfigDirectory(asyncHome, undefined, path)).mode & 0o777).toBe(0o700);
  });

  it('preserves edited files and replaces them only under force', async () => {
    const base = root();
    const home = path.join(base, 'home');
    const files = createNodePlatform().env(base);
    await initializeGlobalPoConfigAsync(files, context, home, undefined, path);
    const configPath = path.join(globalPoConfigDirectory(home, undefined, path), 'config.yaml');
    fs.writeFileSync(configPath, 'projectTrust: always\n');

    const rerun = await initializeGlobalPoConfigAsync(files, context, home, undefined, path);
    expect(rerun.created).toEqual([]);
    expect(rerun.preserved).toEqual([...GLOBAL_PO_SEED_FILES]);
    expect(fs.readFileSync(configPath, 'utf8')).toBe('projectTrust: always\n');

    const forced = await initializeGlobalPoConfigAsync(files, context, home, { force: true }, path);
    expect(forced.replaced).toEqual([...GLOBAL_PO_SEED_FILES]);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(PO_CONFIG_TEMPLATES['config.yaml']);
  });

  it('seeds the admitted PO_HOME and leaves the stable home alone', async () => {
    const base = root();
    const home = path.join(base, 'home');
    const environment = { PO_HOME: path.join(base, 'checkout-po', 'test') };
    const stable = globalPoConfigDirectory(home, undefined, path);
    fs.mkdirSync(stable, { recursive: true });
    fs.writeFileSync(path.join(stable, 'config.yaml'), 'projectTrust: always\n');

    const seeded = await initializeGlobalPoConfigAsync(
      createNodePlatform().env(base),
      context,
      home,
      { environment },
      path,
    );
    expect(seeded).toMatchObject({ directory: environment.PO_HOME, created: [...GLOBAL_PO_SEED_FILES] });
    expect(fs.readFileSync(path.join(environment.PO_HOME, 'domains.yaml'), 'utf8')).toBe(
      PO_CONFIG_TEMPLATES['domains.yaml'],
    );
    expect(await initializeGlobalPoConfigAsync(testFs, ioContext, home, { environment }, path)).toMatchObject({
      directory: environment.PO_HOME,
      preserved: [...GLOBAL_PO_SEED_FILES],
    });
    expect(fs.readdirSync(stable)).toEqual(['config.yaml']);
    expect(fs.readFileSync(path.join(stable, 'config.yaml'), 'utf8')).toBe('projectTrust: always\n');
  });

  it('seeds a repository like the workspace-independent reader', async () => {
    const syncRepo = root();
    const asyncRepo = root();
    await initializeRepositoryPoConfigAsync(testFs, syncRepo, ioContext, {}, path);
    await initializeRepositoryPoConfigAsync(createNodePlatform().env(asyncRepo), asyncRepo, context, undefined, path);
    expect(snapshot(path.join(asyncRepo, '.po'))).toEqual(snapshot(path.join(syncRepo, '.po')));
  });

  it('refuses a symlinked config directory like the workspace-independent reader', async () => {
    const base = root();
    const home = path.join(base, 'home');
    fs.mkdirSync(path.join(base, 'elsewhere'), { recursive: true });
    fs.mkdirSync(home);
    fs.symlinkSync(path.join(base, 'elsewhere'), globalPoConfigDirectory(home, undefined, path));
    await expect(initializeGlobalPoConfigAsync(testFs, ioContext, home, {}, path)).rejects.toThrow(
      'Refusing to initialize through symlinked directory',
    );
    await expect(
      initializeGlobalPoConfigAsync(createNodePlatform().env(base), context, home, undefined, path),
    ).rejects.toThrow('Refusing to initialize through symlinked directory');
  });
});
