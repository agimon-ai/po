import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context, type FileSystem } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import {
  domainWatchTargets,
  listDomainNamesAsync,
  loadDomainsAsync,
  resolvePluginDirectoriesAsync,
  resolvePluginEntriesAsync,
  resolveSharedSkillsAsync,
} from '../src/exports/domains';
import { testFs, ioContext } from './testFs';

/** The FileSystem readers must agree with the workspace-independent readers on every fixture. */

const temporaries: string[] = [];
afterEach(() => {
  while (temporaries.length > 0) fs.rmSync(temporaries.pop()!, { recursive: true, force: true });
});

function workspace(): { root: string; home: string; fs: FileSystem } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-domains-async-')));
  temporaries.push(base);
  const root = path.join(base, 'repo');
  const home = path.join(base, 'home');
  fs.mkdirSync(path.join(root, 'plugins', 'one'), { recursive: true });
  fs.mkdirSync(path.join(root, 'plugins', 'two'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return { root, home, fs: createNodePlatform().env(base) };
}

function write(filePath: string, contents: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
}

const SUBSETS = `plugins:
  entries:
    one: plugins/one
    two:
      path: plugins/two
domains:
  development:
    plugins:
      - name: one
        skills: [typescript]
        hooks: false
  qa:
    plugins: [two]
    sharedSkills: false
aliases:
  default: [development, qa]
`;

describe('async domain readers', () => {
  it('does not open host settings for names or an explicitly scoped catalog', async () => {
    const { root, home, fs: files } = workspace();
    write(path.join(home, '.po/config.yaml'), 'invalid: [');
    write(path.join(root, '.po/domains.yaml'), SUBSETS);
    expect(await listDomainNamesAsync(testFs, root, ioContext, home, undefined, path)).toEqual([
      'default',
      'development',
      'qa',
    ]);
    expect(await listDomainNamesAsync(files, root, context, home, undefined, path)).toEqual(
      await listDomainNamesAsync(testFs, root, ioContext, home, undefined, path),
    );
    expect(await resolvePluginEntriesAsync(files, root, ['default'], [], context, home, {}, null, path)).toHaveLength(
      2,
    );
  });

  it('tracks roots and local entries, retaining repair paths for malformed config', async () => {
    const { root, home, fs: files } = workspace();
    const config = path.join(root, '.po/domains.yaml');
    const poHome = path.join(home, 'custom');
    const targets = () => domainWatchTargets(files, root, context, home, { PO_HOME: poHome }, path);
    write(config, SUBSETS.replace('plugins:', 'plugins:\n  roots: [other]'));
    expect(await targets()).toEqual(
      expect.arrayContaining([
        { path: path.join(root, 'other'), recursive: true },
        { path: path.join(root, 'plugins/one'), recursive: true },
      ]),
    );
    write(config, 'domains: [');
    expect(await targets()).toEqual(
      expect.arrayContaining([{ path: config }, { path: path.join(poHome, 'domains.yaml') }]),
    );
  });

  it('match the workspace-independent readers on an empty workspace', async () => {
    const { root, home, fs: files } = workspace();
    expect(await loadDomainsAsync(files, root, context, home, undefined, undefined, path)).toEqual(
      await loadDomainsAsync(testFs, root, ioContext, home, undefined, undefined, path),
    );
    expect(await listDomainNamesAsync(files, root, context, home, undefined, path)).toEqual(
      await listDomainNamesAsync(testFs, root, ioContext, home, undefined, path),
    );
  });

  it('match the workspace-independent readers on aliases, subsets, and explicit directories', async () => {
    const { root, home, fs: files } = workspace();
    write(path.join(root, '.po', 'domains.yaml'), SUBSETS);
    write(path.join(home, '.po', 'domains.yaml'), 'defaultDomains: [qa]\ndomains:\n  qa:\n    plugins: []\n');
    const explicit = [path.join(root, 'plugins', 'two'), path.join(root, 'plugins', 'one')];
    expect(await loadDomainsAsync(files, root, context, home, undefined, undefined, path)).toEqual(
      await loadDomainsAsync(testFs, root, ioContext, home, undefined, undefined, path),
    );
    expect(
      await resolvePluginEntriesAsync(files, root, ['default'], explicit, context, home, undefined, undefined, path),
    ).toEqual(
      await resolvePluginEntriesAsync(testFs, root, ['default'], explicit, ioContext, home, undefined, undefined, path),
    );
    expect(await resolvePluginDirectoriesAsync(files, root, ['qa'], [], context, home, path)).toEqual(
      await resolvePluginDirectoriesAsync(testFs, root, ['qa'], [], ioContext, home, path),
    );
    for (const names of [['qa'], ['development', 'qa'], []]) {
      expect(await resolveSharedSkillsAsync(files, root, names, context, home, undefined, path)).toBe(
        await resolveSharedSkillsAsync(testFs, root, names, ioContext, home, undefined, path, undefined),
      );
    }
  });

  it('follows a symlinked plugin directory like the workspace-independent reader', async () => {
    const { root, home, fs: files } = workspace();
    fs.symlinkSync(path.join(root, 'plugins', 'one'), path.join(root, 'linked'));
    write(
      path.join(root, '.po', 'domains.yaml'),
      'plugins:\n  entries:\n    one: linked\ndomains:\n  d:\n    plugins: [one]\n',
    );
    expect(await resolvePluginDirectoriesAsync(files, root, ['d'], [], context, home, path)).toEqual(
      await resolvePluginDirectoriesAsync(testFs, root, ['d'], [], ioContext, home, path),
    );
  });

  it.each([
    ['an unknown domain', 'domains: {}\n', ['missing'], [], 'Unknown domain: missing'],
    ['an unknown plugin', 'domains:\n  d:\n    plugins: [ghost]\n', ['d'], [], 'Unknown plugin "ghost"'],
    [
      'a missing plugin directory',
      'plugins:\n  entries:\n    gone: plugins/gone\ndomains:\n  d:\n    plugins: [gone]\n',
      ['d'],
      [],
      'Plugin directory does not exist',
    ],
    ['a missing explicit directory', 'domains: {}\n', [], ['nowhere'], 'Plugin directory does not exist'],
  ])('rejects %s with the sync error', async (_name, yaml, names, explicit, message) => {
    const { root, home, fs: files } = workspace();
    write(path.join(root, '.po', 'domains.yaml'), yaml);
    const resolvedExplicit = explicit.map((entry) => path.join(root, entry));
    await expect(
      resolvePluginEntriesAsync(testFs, root, names, resolvedExplicit, ioContext, home, undefined, undefined, path),
    ).rejects.toThrow(message);
    await expect(
      resolvePluginEntriesAsync(files, root, names, resolvedExplicit, context, home, undefined, undefined, path),
    ).rejects.toThrow(message);
  });
});
