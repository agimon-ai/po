import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import {
  commitGlobalProfileRootAsync,
  planGlobalProfileRootAsync,
  ProfileCatalogChangedError,
} from '../src/exports/profiles';

const temporaries: string[] = [];
afterEach(() => {
  while (temporaries.length > 0) fs.rmSync(temporaries.pop()!, { recursive: true, force: true });
});

function home(profilesYaml?: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-profile-root-')));
  temporaries.push(root);
  const file = path.join(root, '.po', 'profiles.yaml');
  if (profilesYaml !== undefined) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, profilesYaml);
  }
  return { root, file, fs: createNodePlatform().env(root) };
}

async function addAgents(profilesYaml?: string) {
  const target = home(profilesYaml);
  const plan = await planGlobalProfileRootAsync(target.fs, target.root, 'agents', context, undefined, path);
  await commitGlobalProfileRootAsync(target.fs, plan, context, path);
  return { ...target, text: fs.readFileSync(target.file, 'utf8') };
}

describe('personal profile root', () => {
  it('creates profiles.yaml with the root when it is missing', async () => {
    expect(parse((await addAgents()).text)).toEqual({ profiles: { roots: ['agents'] } });
  });

  it('keeps other keys and comments and never sets defaultProfile', async () => {
    const { text } = await addAgents(
      '# mine\nprofiles:\n  roots: [team]\n  entries:\n    writer:\n      persona: agents/writer\n  defaultProfile: writer\n',
    );

    expect(text).toContain('# mine');
    expect(parse(text)).toEqual({
      profiles: {
        roots: ['team', 'agents'],
        entries: { writer: { persona: 'agents/writer' } },
        defaultProfile: 'writer',
      },
    });
  });

  it('moves a flat-form file under entries and leaves a listed root alone', async () => {
    expect(parse((await addAgents('profiles:\n  writer:\n    persona: agents/writer\n')).text)).toEqual({
      profiles: { roots: ['agents'], entries: { writer: { persona: 'agents/writer' } } },
    });
    const listed = 'profiles:\n  roots: [./agents]\n';
    expect((await addAgents(listed)).text).toBe(listed);
  });

  it('refuses when the file changed after it was read', async () => {
    const target = home('profiles:\n  roots: [team]\n');
    const plan = await planGlobalProfileRootAsync(target.fs, target.root, 'agents', context, undefined, path);
    fs.writeFileSync(target.file, 'profiles:\n  roots: [other]\n');

    await expect(commitGlobalProfileRootAsync(target.fs, plan, context, path)).rejects.toBeInstanceOf(
      ProfileCatalogChangedError,
    );
    expect(fs.readFileSync(target.file, 'utf8')).toBe('profiles:\n  roots: [other]\n');
  });

  it('refuses an invalid file before writing', async () => {
    const target = home('profiles: [1]\n');
    await expect(
      planGlobalProfileRootAsync(target.fs, target.root, 'agents', context, undefined, path),
    ).rejects.toThrow('must contain a profiles mapping');
  });
});
