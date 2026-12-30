import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context, type FileSystem } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildPersonaPromptAsync,
  discoverProfilesAsync,
  inspectProfilePresenceAsync,
  listProfileNamesAsync,
  loadProfileCatalogAsync,
  loadProfilesAsync,
  resolveProfileAsync,
} from '../src/exports/profiles';
import { testFs, ioContext } from './testFs';

/** The FileSystem readers must agree with the workspace-independent readers on every fixture. */

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const temporaries: string[] = [];
afterEach(() => {
  while (temporaries.length > 0) fs.rmSync(temporaries.pop()!, { recursive: true, force: true });
});

function write(filePath: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function workspace(): { repo: string; home: string; fs: FileSystem } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-profiles-async-')));
  temporaries.push(root);
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return { repo, home, fs: createNodePlatform().env(root) };
}

async function settle<T>(run: () => T | Promise<T>): Promise<{ value?: T; error?: string }> {
  try {
    return { value: await run() };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

describe('async profile readers', () => {
  it('projects management origins without rereading a discovery revision', async () => {
    const { repo, home, fs: env } = workspace();
    const catalog = path.join(repo, '.po/profiles.yaml');
    write(catalog, 'profiles:\n  worker:\n    persona: agents/worker');
    write(path.join(repo, 'agents/worker/profile.md'), '# Worker');
    const reads = vi.spyOn(env, 'readTextFile');
    const discovery = await discoverProfilesAsync(env, repo, context, home, undefined, path);
    write(catalog, 'profiles: [invalid');
    expect(discovery.management().profiles).toEqual([
      { profile: discovery.profiles[0], origin: { kind: 'explicit', layer: 'repository', declaringFile: catalog } },
    ]);
    expect(reads.mock.calls.filter(([file]) => file === catalog)).toHaveLength(1);
    await expect(discoverProfilesAsync(env, repo, context, home, undefined, path)).rejects.toThrow();
  });

  it('passes admitted home through every async catalog and selection wrapper', async () => {
    const { repo, home, fs: env } = workspace();
    const selected = path.join(home, 'selected');
    write(path.join(home, '.po/profiles.yaml'), 'invalid: [yaml');
    write(path.join(selected, 'agents/editor/profile.md'), 'Selected editor');
    write(
      path.join(selected, 'profiles.yaml'),
      'profiles:\n  entries:\n    editor:\n      persona: agents/editor\n  defaultProfile: editor\n',
    );
    const environment = { PO_HOME: selected };
    expect((await loadProfileCatalogAsync(env, repo, context, home, environment, path)).defaultProfile).toBe('editor');
    expect(await listProfileNamesAsync(env, repo, context, home, environment, path)).toEqual(['editor']);
    expect((await resolveProfileAsync(env, repo, 'editor', context, home, environment, path)).name).toBe('editor');
  });

  it('match the workspace-independent readers for discovery, explicit entries, layering, identity and defaults', async () => {
    const { repo, home, fs: env } = workspace();
    write(path.join(repo, 'agents', 'ada', 'profile.md'), '---\nname: Ada\nicon: ada.png\n---\nTitle: Editor');
    write(path.join(repo, 'agents', 'ada', 'ada.png'), PNG);
    write(path.join(repo, 'agents', 'ada', 'SOUL.md'), 'Never invent metrics.');
    write(path.join(repo, 'team', 'bea', 'AGENTS.md'), 'Bea reviews.');
    write(path.join(repo, 'team', 'cal', 'SOUL.md'), 'Cal ships.');
    write(path.join(repo, 'team', 'empty', 'notes.txt'), 'not a persona');
    write(path.join(home, '.po', 'agents', 'gil', 'SOUL.md'), 'Global Gil.');
    write(
      path.join(home, '.po', 'profiles.yaml'),
      'profiles:\n  entries:\n    gil:\n      persona: agents/gil\n  defaultProfile: gil\n',
    );
    write(
      path.join(repo, '.po', 'profiles.yaml'),
      'profiles:\n  roots: [team]\n  entries:\n    writer:\n      persona: agents/ada\n      env:\n        MODE: strict\n  defaultProfile: writer\n',
    );

    const profiles = await loadProfilesAsync(testFs, repo, ioContext, home, undefined, path);
    expect(profiles.map((profile) => profile.name)).toEqual(['bea', 'cal', 'gil', 'writer']);
    expect(profiles.find((profile) => profile.name === 'writer')?.identity).toMatchObject({
      name: 'Ada',
      icon: expect.stringMatching(/^data:image\/png;base64,/),
    });
    expect(await loadProfilesAsync(env, repo, context, home, undefined, path)).toEqual(profiles);
    expect(await loadProfileCatalogAsync(env, repo, context, home, undefined, path)).toEqual(
      await loadProfileCatalogAsync(testFs, repo, ioContext, home, undefined, path),
    );
    expect(await listProfileNamesAsync(env, repo, context, home, undefined, path)).toEqual(
      await listProfileNamesAsync(testFs, repo, ioContext, home, undefined, path),
    );
    expect(await resolveProfileAsync(env, repo, 'writer', context, home, undefined, path)).toEqual(
      await resolveProfileAsync(testFs, repo, 'writer', ioContext, home, undefined, path),
    );
    expect(await buildPersonaPromptAsync(env, repo, 'agents/ada', context, path)).toEqual(
      await buildPersonaPromptAsync(testFs, repo, 'agents/ada', ioContext, path),
    );
  });

  it('fail with the same messages as the workspace-independent readers', async () => {
    const fixtures: string[] = [
      'profiles:\n  writer:\n    persona: agents/missing\n',
      'profiles:\n  writer:\n    persona: ../outside\n',
      'profiles:\n  writer:\n    persona: agents/escape\n',
      'profiles:\n  writer:\n    persona: agents/bare\n',
      'profiles:\n  writer:\n    persona: agents/ada\n    env:\n      TOKEN: ${secrets.x}\n',
      'profiles:\n  roots: [missing-root]\n',
      'profiles:\n  entries: {}\n  defaultProfile: 3\n',
      'other: true\n',
    ];
    for (const yaml of fixtures) {
      const { repo, home, fs: env } = workspace();
      write(path.join(repo, 'agents', 'ada', 'SOUL.md'), 'Ada.');
      write(path.join(repo, 'agents', 'bare', 'profile.md'), '---\nname: Bare\n---\n');
      write(path.join(repo, '..', 'elsewhere', 'SOUL.md'), 'outside');
      fs.mkdirSync(path.join(repo, 'agents'), { recursive: true });
      fs.symlinkSync(path.join(repo, '..', 'elsewhere'), path.join(repo, 'agents', 'escape'));
      write(path.join(repo, '.po', 'profiles.yaml'), yaml);

      const expected = await settle(() => loadProfileCatalogAsync(testFs, repo, ioContext, home, undefined, path));
      expect(expected.error, yaml).toBeDefined();
      expect(await settle(() => loadProfileCatalogAsync(env, repo, context, home, undefined, path)), yaml).toEqual(
        expected,
      );
    }
  });

  it('accept a default that names no file profile, like the workspace-independent readers', async () => {
    const { repo, home, fs: env } = workspace();
    write(path.join(repo, 'agents', 'ada', 'SOUL.md'), 'Ada.');
    write(
      path.join(repo, '.po', 'profiles.yaml'),
      'profiles:\n  entries:\n    writer:\n      persona: agents/ada\n  defaultProfile: mailbox\n',
    );

    const expected = await loadProfileCatalogAsync(testFs, repo, ioContext, home, undefined, path);

    expect(expected.defaultProfile).toBe('mailbox');
    expect(expected.profiles.map((profile) => profile.name)).toEqual(['writer']);
    expect(await loadProfileCatalogAsync(env, repo, context, home, undefined, path)).toEqual(expected);
  });

  it('match the workspace-independent readers for profile.yaml sidecars and their diagnostics', async () => {
    const { repo, home, fs: env } = workspace();
    write(path.join(repo, 'personas', 'good', 'profile.md'), 'Good.');
    write(path.join(repo, 'personas', 'good', 'profile.yaml'), 'version: 1\nenv:\n  QUERY: receipts\n');
    write(path.join(repo, 'personas', 'bad', 'profile.md'), 'Bad.');
    write(path.join(repo, 'personas', 'bad', 'profile.yaml'), 'version: 1\nextra: true\n');
    write(path.join(repo, 'personas', 'dir', 'profile.md'), 'Dir.');
    fs.mkdirSync(path.join(repo, 'personas', 'dir', 'profile.yaml'));
    write(path.join(repo, '.po', 'profiles.yaml'), 'profiles:\n  roots: [personas]\n  entries: {}\n');

    const expected = await loadProfileCatalogAsync(testFs, repo, ioContext, home, undefined, path);

    expect(expected.profiles.map((profile) => profile.name)).toEqual(['good']);
    expect(expected.diagnostics?.map((diagnostic) => diagnostic.profile)).toEqual(['bad', 'dir']);
    expect(await loadProfileCatalogAsync(env, repo, context, home, undefined, path)).toEqual(expected);
  });

  it('treat a missing default agents root as empty in both sync and async loaders', async () => {
    const { repo, home, fs: env } = workspace();
    write(path.join(home, '.po', 'profiles.yaml'), 'profiles:\n  roots: [agents]\n  entries: {}\n');

    expect(await loadProfileCatalogAsync(testFs, repo, ioContext, home, undefined, path)).toEqual({ profiles: [] });
    expect(await loadProfileCatalogAsync(env, repo, context, home, undefined, path)).toEqual({ profiles: [] });

    write(path.join(home, '.po', 'agents'), 'not a directory');
    await expect(loadProfileCatalogAsync(testFs, repo, ioContext, home, undefined, path)).rejects.toThrow(
      'Configured profile root is not a directory',
    );
    await expect(loadProfileCatalogAsync(env, repo, context, home, undefined, path)).rejects.toThrow(
      'Configured profile root is not a directory',
    );
  });

  it('report an unknown profile name', async () => {
    const { repo, home, fs: env } = workspace();
    await expect(resolveProfileAsync(env, repo, 'nobody', context, home, undefined, path)).rejects.toThrow(
      'Unknown profile: nobody',
    );
    await expect(resolveProfileAsync(testFs, repo, 'nobody', ioContext, home, undefined, path)).rejects.toThrow(
      'Unknown profile: nobody',
    );
  });

  it('distinguishes present, absent, and error in inspectProfilePresenceAsync across layers and root shapes', async () => {
    const { repo, home, fs: env } = workspace();
    write(path.join(home, '.po', 'agents', 'gil', 'SOUL.md'), 'Global Gil.');
    write(path.join(home, '.po', 'profiles.yaml'), 'profiles:\n  entries:\n    gil:\n      persona: agents/gil\n');
    write(path.join(repo, 'single', 'profile.md'), 'Single root persona.');
    write(path.join(repo, 'team', 'bea', 'AGENTS.md'), 'Bea.');
    write(path.join(repo, '.po', 'profiles.yaml'), 'profiles:\n  roots: [single, team]\n  entries: {}\n');

    expect(await inspectProfilePresenceAsync(env, repo, 'gil', context, home, undefined, 'personal', path)).toBe(
      'present',
    );
    expect(await inspectProfilePresenceAsync(env, repo, 'gil', context, home, undefined, 'repository', path)).toBe(
      'absent',
    );
    expect(await inspectProfilePresenceAsync(env, repo, 'single', context, home, undefined, 'repository', path)).toBe(
      'present',
    );
    expect(await inspectProfilePresenceAsync(env, repo, 'bea', context, home, undefined, 'repository', path)).toBe(
      'present',
    );
    expect(await inspectProfilePresenceAsync(env, repo, 'missing', context, home, undefined, undefined, path)).toBe(
      'absent',
    );

    const failingFs: FileSystem = {
      ...env,
      exists: async () => {
        throw new Error('disk unavailable');
      },
    };
    expect(
      await inspectProfilePresenceAsync(failingFs, repo, 'bea', context, home, undefined, 'repository', path),
    ).toBe('error');
  });
});
