import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { globalPoConfigPath, repositoryPoConfigPath } from '../src/exports/config';
import { readPoConfig } from '../src/services/config';
import { testFs, ioContext } from './testFs';

const roots: string[] = [];
const SERVER_ENTRY_PATH = '../generated/server.ts';
import { readPiConfig } from '../src/exports/piConfig';
/** The layering lives in the pure core shared by the async reader and the workspace-independent reader. */
const PI_CONFIG_SERVICE_PATH = '../src/services/piConfig/core.ts';
const TYPES_PATH = '../src/types/piConfig.ts';
const TEST_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const MODULE_IMPORT_TIMEOUT_MS = 15_000;

async function importSourceModule(relativePath: string): Promise<Record<string, unknown>> {
  const absolutePath = path.resolve(TEST_DIRECTORY, relativePath);
  return (await import(pathToFileURL(absolutePath).href)) as Record<string, unknown>;
}

function temporaryRoot(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

function write(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('configuration host entries', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it(
    'exposes a server plugin while keeping the upstream settings loader host-neutral',
    async () => {
      const [serverModule, piConfigSource, schemaSource] = await Promise.all([
        importSourceModule(SERVER_ENTRY_PATH),
        fs.promises.readFile(path.resolve(TEST_DIRECTORY, PI_CONFIG_SERVICE_PATH), 'utf8'),
        fs.promises.readFile(path.resolve(TEST_DIRECTORY, TYPES_PATH), 'utf8'),
      ]);

      expect((serverModule.serverPlugin as { _tag: unknown })._tag).toBe('po/effect-server-plugin');
      expect(fs.existsSync(path.resolve(TEST_DIRECTORY, '../src/exports/extensions'))).toBe(false);
      expect(piConfigSource).toContain('programmatic');
      expect(piConfigSource).toContain('environment');
      expect(piConfigSource).toContain('trusted');
      expect(schemaSource).toContain('projectTrust');
      expect(piConfigSource).not.toMatch(/\.doom|loadDoomConfig/u);
      expect(piConfigSource).not.toContain("from '@earendil-works/pi-coding-agent'");
    },
    MODULE_IMPORT_TIMEOUT_MS,
  );

  it('ignores malformed Po YAML when loading upstream Pi settings', async () => {
    const repo = temporaryRoot('po-adapter-');
    const home = temporaryRoot('po-home-');
    write(repositoryPoConfigPath(repo, undefined, path), 'not: [valid\n');

    const result = await readPiConfig(
      testFs,
      {
        repoRoot: repo,
        homeDirectory: home,
        programmatic: {},
        environment: {},
        cli: {},
        isProjectTrusted: true,
      },
      ioContext,
      path,
    );
    expect(result).toBeDefined();
  });

  it('keeps Po YAML as an overlay before trusted Pi project settings', async () => {
    const repo = temporaryRoot('po-config-adapter-');
    const home = temporaryRoot('po-config-home-');
    write(globalPoConfigPath(home, undefined, path), 'projectTrust: always\neditor:\n  command: global\n');
    write(repositoryPoConfigPath(repo, undefined, path), 'editor:\n  command: repository\n');

    expect(
      await readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: undefined }),
    ).toMatchObject({
      projectTrust: 'ask',
      editor: { command: 'global' },
    });
  });

  it('loads Po YAML asynchronously with the same precedence', async () => {
    const repo = temporaryRoot('po-config-async-');
    const home = temporaryRoot('po-config-async-home-');
    write(globalPoConfigPath(home, undefined, path), 'projectTrust: always\neditor:\n  command: global\n');
    write(repositoryPoConfigPath(repo, undefined, path), 'projectTrust: never\n');

    await expect(
      readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: undefined }),
    ).resolves.toMatchObject({
      projectTrust: 'never',
      editor: { command: 'global' },
    });
  });

  it('loads Pi settings asynchronously in override order', async () => {
    const repo = temporaryRoot('pi-config-async-');
    const home = temporaryRoot('pi-config-async-home-');
    const first = path.join(home, 'first.json');
    const second = path.join(home, 'second.json');
    write(first, JSON.stringify({ theme: 'first', nested: { first: true } }));
    write(second, JSON.stringify({ theme: 'second', nested: { second: true } }));
    await expect(
      readPiConfig(
        testFs,
        {
          repoRoot: repo,
          homeDirectory: home,
          isProjectTrusted: true,
          userConfigPaths: [first, second],
        },
        ioContext,
        path,
      ),
    ).resolves.toMatchObject({ theme: 'second', nested: { first: true, second: true } });
  });
});
