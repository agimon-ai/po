import { POLICY } from '../policy.js';
const devProfilePath = (name: string) => profilePath(name, POLICY);
import { describe, expect, it } from 'vitest';

import { buildCone, profilePath, GitClient, ProfileService } from '../../src/services/index.js';
import type { CommandOptions, CommandResult, ICommandRunner } from '../../src/types/index.js';

/** Serves `git cat-file`/`git show`/`git ls-tree` from an in-memory tree. */
class TreeRunner implements ICommandRunner {
  constructor(private readonly files: Record<string, string>) {}

  async run(_command: string, args: readonly string[], _options: CommandOptions): Promise<CommandResult> {
    const [verb] = args;
    const file = String(args.at(-1)).replace(/^[^:]+:/, '');
    if (verb === 'cat-file') return { exitCode: file in this.files ? 0 : 128, stdout: '', stderr: '' };
    if (verb === 'show') return { exitCode: 0, stdout: this.files[file] ?? '', stderr: '' };
    if (verb === 'ls-tree') return { exitCode: 0, stdout: Object.keys(this.files).join('\n'), stderr: '' };
    return { exitCode: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
  }
}

const service = (files: Record<string, string>) => new ProfileService(new GitClient(new TreeRunner(files)), POLICY);

describe('buildCone', () => {
  it('sorts, de-duplicates and drops folders covered by a parent', () => {
    expect(buildCone(['products/demo/app', 'libs', 'products/demo', 'libs', 'libs/x', 'products/demo-two'])).toEqual([
      'libs',
      'products/demo',
      'products/demo-two',
    ]);
  });
});

describe('ProfileService', () => {
  it('lists full first, then products with a dev profile', async () => {
    const files = {
      [devProfilePath('zeta')]: '{}',
      [devProfilePath('alpha')]: '{}',
      '.release/alpha/sparse-profiles/alpha.json': '{}',
      '.release/beta/notes.md': '',
    };
    expect(await service(files).list('/repo', 'HEAD')).toEqual(['full', 'alpha', 'zeta']);
  });

  it('plans the base cone plus profile and extra folders', async () => {
    const plan = await service({
      [devProfilePath('demo')]: JSON.stringify({ includeFolders: ['products/demo', 'libs/x'] }),
    }).plan('/repo', 'HEAD', 'demo', ['products/extra']);
    expect(plan.full).toBe(false);
    expect(plan.coneFolders).toEqual(expect.arrayContaining(['libs', 'products/demo', 'products/extra']));
    expect(plan.coneFolders).not.toContain('libs/x');
  });

  it('drops packages folders from the profile and extra folders', async () => {
    const plan = await service({
      [devProfilePath('demo')]: JSON.stringify({ includeFolders: ['products/demo', 'packages/universal/x'] }),
    }).plan('/repo', 'HEAD', 'demo', ['packages', 'packages/po']);
    expect(plan.coneFolders).toContain('products/demo');
    expect(plan.coneFolders.filter((folder) => folder.split('/')[0] === 'packages')).toEqual([]);
  });

  it('returns an empty cone for the full profile without reading git', async () => {
    expect(await service({}).plan('/repo', 'HEAD', 'full')).toEqual({ profile: 'full', full: true, coneFolders: [] });
  });

  it('reports missing, non-JSON and invalid profiles', async () => {
    await expect(service({}).plan('/repo', 'HEAD', 'demo')).rejects.toMatchObject({ code: 'PROFILE_NOT_FOUND' });
    await expect(service({ [devProfilePath('demo')]: '{' }).plan('/repo', 'HEAD', 'demo')).rejects.toMatchObject({
      code: 'INVALID_PROFILE',
    });
    await expect(
      service({ [devProfilePath('demo')]: JSON.stringify({ includeFolders: ['/abs'] }) }).plan('/repo', 'HEAD', 'demo'),
    ).rejects.toMatchObject({ code: 'INVALID_PROFILE' });
  });
});

describe('generic profile policies', () => {
  it('lists a different pattern and requires repeated names to match', async () => {
    const policy = { profilePattern: '.config/{profile}/{profile}.json', baseFolders: [], excludeFolders: [] };
    const profiles = new ProfileService(
      new GitClient(
        new TreeRunner({
          '.config/alpha/alpha.json': '{}',
          '.config/beta/different.json': '{}',
          '.config/full/full.json': '{}',
          '.config/unsafe.name/unsafe.name.json': '{}',
        }),
      ),
      policy,
    );
    expect(await profiles.list('/repo', 'ref')).toEqual(['full', 'alpha']);
  });

  it('supports a root-level pattern and custom exclusions, including their ancestors', async () => {
    const policy = { profilePattern: '{profile}.json', baseFolders: ['docs'], excludeFolders: ['apps/private'] };
    const profiles = new ProfileService(
      new GitClient(
        new TreeRunner({
          'demo.json': JSON.stringify({
            includeFolders: ['apps', 'apps/private/secret', 'apps/public', 'packages/lib'],
          }),
        }),
      ),
      policy,
    );
    expect(await profiles.list('/repo', 'ref')).toEqual(['full', 'demo']);
    expect((await profiles.plan('/repo', 'ref', 'demo')).coneFolders).toEqual(['apps/public', 'docs', 'packages/lib']);
    await expect(profiles.plan('/repo', 'ref', '../demo')).rejects.toThrow();
  });
});
