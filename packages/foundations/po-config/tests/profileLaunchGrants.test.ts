import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { loadProfileManagementCatalogAsync, parseLaunchGrants } from '../src/exports/profiles';

const roots: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('profiles.yaml launchGrants parsing', () => {
  it('parses explicit profile lists and role rules on personal and repository layers', async () => {
    const home = tempDir('po-grants-home-');
    const repo = tempDir('po-grants-repo-');
    const env = createNodePlatform().env(repo);

    writeFile(path.join(home, '.po', 'agents', 'alice', 'profile.md'), '# Alice');
    writeFile(
      path.join(home, '.po', 'profiles.yaml'),
      [
        'profiles:',
        '  roots: [agents]',
        '  launchGrants:',
        "    '@agimon-ai/po-agiflow':",
        '      profiles: [alice]',
        "    '@agimon-ai/po-custom':",
        '      profiles: roles:writer',
      ].join('\n'),
    );

    writeFile(path.join(repo, '.po', 'agents', 'bob', 'profile.md'), '# Bob');
    writeFile(
      path.join(repo, '.po', 'profiles.yaml'),
      [
        'profiles:',
        '  roots: [agents]',
        '  launchGrants:',
        "    '@agimon-ai/po-agiflow':",
        '      profiles: [bob]',
      ].join('\n'),
    );

    const catalog = await loadProfileManagementCatalogAsync(env, repo, BACKGROUND_CONTEXT, home, {}, path);
    expect(catalog.launchGrants?.personal?.get('@agimon-ai/po-agiflow')).toEqual({ profiles: ['alice'] });
    expect(catalog.launchGrants?.personal?.get('@agimon-ai/po-custom')).toEqual({ profiles: 'roles:writer' });
    expect(catalog.launchGrants?.repository?.get('@agimon-ai/po-agiflow')).toEqual({ profiles: ['bob'] });
  });

  it('accepts a profiles.yaml containing only launchGrants', async () => {
    const home = tempDir('po-grants-only-home-');
    const repo = tempDir('po-grants-only-repo-');
    const env = createNodePlatform().env(repo);

    writeFile(
      path.join(home, '.po', 'profiles.yaml'),
      ['profiles:', '  launchGrants:', "    '@agimon-ai/po-agiflow':", '      profiles: roles:editor'].join('\n'),
    );

    const catalog = await loadProfileManagementCatalogAsync(env, repo, BACKGROUND_CONTEXT, home, {}, path);
    expect(catalog.launchGrants?.personal?.get('@agimon-ai/po-agiflow')).toEqual({ profiles: 'roles:editor' });
  });

  it('rejects invalid launchGrants shapes', () => {
    expect(() => parseLaunchGrants('bad', 'profiles.yaml')).toThrow(/must be a mapping/);
    expect(() => parseLaunchGrants({ '@agimon-ai/po-agiflow': { profiles: 'writer' } }, 'profiles.yaml')).toThrow(
      /roles:<role>/,
    );
    expect(() =>
      parseLaunchGrants({ '@agimon-ai/po-agiflow': { profiles: ['alice', 'alice'] } }, 'profiles.yaml'),
    ).toThrow(/duplicate/);
    expect(() =>
      parseLaunchGrants({ '@agimon-ai/po-agiflow': { profiles: ['alice'], extra: true } }, 'profiles.yaml'),
    ).toThrow(/may only set profiles/);
  });
});
