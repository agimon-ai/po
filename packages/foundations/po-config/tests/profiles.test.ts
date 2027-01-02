import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ProfileCatalogChangedError,
  SIDECAR_VERSION,
  applyProfileEnvironment,
  generateProfileId,
  isProfileId,
  parseProfileSidecar,
  profileSyncStatePath,
  profileTextRevisionAsync,
  replaceProfileEnvironment,
  writeProfileExternalLinksAsync,
} from '../src/exports/profiles';
import { loadProfileCatalogAsync } from '../src/services/profiles';
import { loadProfilesAsync } from '../src/services/profiles';
import { listProfileNamesAsync } from '../src/services/profiles';
import { resolveProfileAsync } from '../src/services/profiles';
import { buildPersonaPromptAsync } from '../src/services/profiles';
import { testFs, ioContext } from './testFs';

describe('profile configuration', () => {
  let root: string;
  /** Isolated home, so a developer's own ~/.po never reaches these tests. */
  let home: string;
  let globalPo: string;

  const writeProfiles = (body: string): void => {
    fs.mkdirSync(path.join(root, '.po'), { recursive: true });
    fs.writeFileSync(path.join(root, '.po', 'profiles.yaml'), body);
  };

  const writeGlobalProfiles = (body: string): void => {
    fs.mkdirSync(globalPo, { recursive: true });
    fs.writeFileSync(path.join(globalPo, 'profiles.yaml'), body);
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-profiles-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-profiles-home-'));
    globalPo = path.join(home, '.po');
    fs.mkdirSync(path.join(root, 'agents', 'acme', 'ada'), { recursive: true });
    fs.writeFileSync(path.join(root, 'agents', 'acme', 'ada', 'profile.md'), 'Title: Editor');
    fs.writeFileSync(path.join(root, 'agents', 'acme', 'ada', 'SOUL.md'), 'Never invent metrics.');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('uses admitted home across sync profile catalog and selection wrappers', async () => {
    const selected = path.join(home, 'selected');
    fs.mkdirSync(selected);
    writeGlobalProfiles('invalid: [yaml');
    fs.mkdirSync(path.join(selected, 'agents/editor'), { recursive: true });
    fs.writeFileSync(path.join(selected, 'agents/editor/profile.md'), 'Selected editor');
    fs.writeFileSync(
      path.join(selected, 'profiles.yaml'),
      `profiles:
  defaultProfile: editor
  entries:
    editor:
      persona: agents/editor
`,
    );
    const environment = { PO_HOME: selected };
    expect((await loadProfileCatalogAsync(testFs, root, ioContext, home, environment, path)).defaultProfile).toBe(
      'editor',
    );
    expect((await loadProfilesAsync(testFs, root, ioContext, home, environment, path)).map((p) => p.name)).toEqual([
      'editor',
    ]);
    expect(await listProfileNamesAsync(testFs, root, ioContext, home, environment, path)).toEqual(['editor']);
    expect((await resolveProfileAsync(testFs, root, 'editor', ioContext, home, environment, path)).name).toBe('editor');
  });

  it('loads sorted profiles and resolves one by name', async () => {
    writeProfiles(`profiles:
  writer:
    persona: agents/acme/ada
    env: {}
  editor:
    persona: agents/acme/ada
    env:
      EDITOR_MODE: strict
`);
    expect(await loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).toEqual([
      { name: 'editor', persona: 'agents/acme/ada', personaRoot: root, env: { EDITOR_MODE: 'strict' } },
      { name: 'writer', persona: 'agents/acme/ada', personaRoot: root, env: {} },
    ]);
    expect(await listProfileNamesAsync(testFs, root, ioContext, home, undefined, path)).toEqual(['editor', 'writer']);
    expect((await resolveProfileAsync(testFs, root, 'editor', ioContext, home, undefined, path)).env).toEqual({
      EDITOR_MODE: 'strict',
    });
  });

  it('loads nonsecret integration bindings without changing persona or environment behavior', async () => {
    writeProfiles(`profiles:
  editor:
    persona: agents/acme/ada
    env:
      EDITOR_MODE: strict
    integration:
      provider: unsendbox
      organizationId: org-a
      mailboxId: mailbox-a
      credentialRef: local-auth
      secrets:
        PASSWORD:
          credentialId: credential-a
          field: password
          allowedOrigins: [https://example.test]
      browser:
        profileName: editor
        allowedOrigins: [https://example.test]
`);
    const profile = await resolveProfileAsync(testFs, root, 'editor', ioContext, home, undefined, path);
    expect(profile.env).toEqual({ EDITOR_MODE: 'strict' });
    expect(profile.integration?.mailboxId).toBe('mailbox-a');
    expect(profile.integration?.secrets.PASSWORD.credentialId).toBe('credential-a');
    expect(await buildPersonaPromptAsync(testFs, root, profile.persona, ioContext, path)).not.toContain('credential-a');
    const environment: Record<string, string | undefined> = {};
    expect(applyProfileEnvironment(environment, profile.env)).toEqual({ EDITOR_MODE: 'strict' });
    expect(JSON.stringify(environment)).not.toContain('credential-a');
  });

  it('does not permit secret aliases in persisted profile environment', async () => {
    writeProfiles(
      'profiles:\n  editor:\n    persona: agents/acme/ada\n    env:\n      PASSWORD: "${secrets.PASSWORD}"\n',
    );
    await expect(loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow(
      'env cannot contain secret aliases',
    );
  });

  it.each(['${secret.PASSWORD}', '${secrets.PASSWORD}'])('rejects the env secret template %s', async (template) => {
    writeProfiles(`profiles:\n  editor:\n    persona: agents/acme/ada\n    env:\n      PASSWORD: "${template}"\n`);

    await expect(loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow(
      'env cannot contain secret aliases',
    );
  });

  it('applies a discovered profile.yaml sidecar like an explicit entry', async () => {
    const profileRoot = path.join(root, 'personas', 'worker');
    fs.mkdirSync(profileRoot, { recursive: true });
    fs.writeFileSync(path.join(profileRoot, 'profile.md'), 'Work carefully.');
    fs.writeFileSync(
      path.join(profileRoot, 'profile.yaml'),
      `version: 1
env:
  QUERY: receipts
integration:
  provider: unsendbox
  organizationId: org-a
  mailboxId: mailbox-a
  credentialRef: worker
  secrets:
    API_KEY: { credentialId: credential-p, field: "profileSecret:API_KEY", purposes: [env] }
  browser: { profileName: worker, mode: stealth, allowedOrigins: ["https://example.test"] }
`,
    );
    writeProfiles('profiles:\n  roots: [personas]\n  entries: {}\n');

    const catalog = await loadProfileCatalogAsync(testFs, root, ioContext, home, undefined, path);

    expect(catalog.diagnostics).toBeUndefined();
    expect(catalog.profiles[0]).toMatchObject({
      name: 'worker',
      persona: 'personas/worker',
      env: { QUERY: 'receipts' },
      integration: { provider: 'unsendbox', browser: { mode: 'stealth' } },
    });
    expect(catalog.profiles[0]?.integration?.secrets.API_KEY?.purposes).toEqual(['env']);
  });

  it.each([
    ['version: 3\n', 'version: 1 or 2'],
    [
      'version: 1\npersona: elsewhere\n',
      'may only set version, id, env, integration, secrets, timezone, preset, domains, instructions, model, thinking, roles, content, external, wake, routines, objectives and peerCapabilities',
    ],
    ['version: 2\nremoteRevision: rev-1\n', 'may only set version'],
    ['version: 2\ncontentDigest: sha256-abc\n', 'may only set version'],
    ['version: 2\nsyncedAt: 2026-04-01T00:00:00Z\n', 'may only set version'],
    ['version: 1\nenv:\n  TOKEN: "${secret.X}"\n', 'env cannot contain secret aliases'],
    ['version: 1\nintegration:\n  provider: unsendbox\n  value: canary-value\n', 'unsupported metadata'],
    ['version: 1\nwake:\n  period: 5m\n', 'wake.period'],
    ['version: [1\n', 'not valid YAML'],
    ['- canary-value\n', 'must be a mapping'],
    [`version: 1\n# ${'canary-value'.repeat(6000)}\n`, 'too large'],
  ])('skips only the profile with an invalid sidecar %j and reports why', async (sidecar, message) => {
    const profilesRoot = path.join(root, 'personas');
    fs.mkdirSync(path.join(profilesRoot, 'bad'), { recursive: true });
    fs.mkdirSync(path.join(profilesRoot, 'good'), { recursive: true });
    fs.writeFileSync(path.join(profilesRoot, 'bad', 'profile.md'), 'Bad.');
    fs.writeFileSync(path.join(profilesRoot, 'bad', 'profile.yaml'), sidecar);
    fs.writeFileSync(path.join(profilesRoot, 'good', 'profile.md'), 'Good.');
    writeProfiles('profiles:\n  roots: [personas]\n  entries: {}\n');

    const catalog = await loadProfileCatalogAsync(testFs, root, ioContext, home, undefined, path);

    expect(catalog.profiles.map((profile) => profile.name)).toEqual(['good']);
    expect(catalog.diagnostics).toEqual([
      {
        filePath: path.join(profilesRoot, 'bad', 'profile.yaml'),
        profile: 'bad',
        message: expect.stringContaining(message),
      },
    ]);
    expect(JSON.stringify(catalog.diagnostics)).not.toContain('canary-value');
  });

  it('rejects a sidecar that links outside the persona directory', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-profile-sidecar-'));
    try {
      const profileRoot = path.join(root, 'personas', 'linked');
      fs.mkdirSync(profileRoot, { recursive: true });
      fs.writeFileSync(path.join(profileRoot, 'profile.md'), 'Linked.');
      fs.writeFileSync(path.join(outside, 'profile.yaml'), 'version: 1\n');
      fs.symlinkSync(path.join(outside, 'profile.yaml'), path.join(profileRoot, 'profile.yaml'));
      writeProfiles('profiles:\n  roots: [personas]\n  entries: {}\n');

      const catalog = await loadProfileCatalogAsync(testFs, root, ioContext, home, undefined, path);

      expect(catalog.profiles).toEqual([]);
      expect(catalog.diagnostics?.[0]?.message).toContain('must be a file inside the persona directory');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('discovers only profile roots and their direct-child persona folders', async () => {
    const profilesRoot = path.join(root, 'personas');
    fs.mkdirSync(path.join(profilesRoot, 'editor'), { recursive: true });
    fs.mkdirSync(path.join(profilesRoot, 'group', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(profilesRoot, 'editor', 'SOUL.md'), 'Edit precisely.');
    fs.writeFileSync(path.join(profilesRoot, 'group', 'nested', 'profile.md'), 'Too deep.');
    writeProfiles('profiles:\n  roots: [personas]\n  entries: {}\n');

    expect(await loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).toEqual([
      { name: 'editor', persona: 'personas/editor', personaRoot: root, env: {} },
    ]);
  });

  it('treats a configured root containing persona files as one profile', async () => {
    const profileRoot = path.join(root, 'personas', 'solo');
    fs.mkdirSync(path.join(profileRoot, 'ignored-child'), { recursive: true });
    fs.writeFileSync(path.join(profileRoot, 'AGENTS.md'), 'Work independently.');
    fs.writeFileSync(path.join(profileRoot, 'ignored-child', 'profile.md'), 'Do not discover this child.');
    writeProfiles('profiles:\n  roots: [personas/solo]\n  entries: {}\n');

    expect(await loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).toEqual([
      { name: 'solo', persona: 'personas/solo', personaRoot: root, env: {} },
    ]);
  });

  it('lets an explicit entry override an automatically discovered profile', async () => {
    const profileRoot = path.join(root, 'personas', 'writer');
    fs.mkdirSync(profileRoot, { recursive: true });
    fs.writeFileSync(path.join(profileRoot, 'profile.md'), 'Write clearly.');
    writeProfiles(`profiles:
  roots: [personas]
  entries:
    writer:
      persona: personas/writer
      env:
        TONE: concise
`);

    expect(await resolveProfileAsync(testFs, root, 'writer', ioContext, home, undefined, path)).toEqual({
      name: 'writer',
      persona: 'personas/writer',
      personaRoot: root,
      env: { TONE: 'concise' },
    });
  });

  it('layers home roots before repository roots and lets the repository discovery win', async () => {
    const globalProfilesRoot = path.join(globalPo, 'personas');
    const repositoryProfilesRoot = path.join(root, 'personas');
    fs.mkdirSync(path.join(globalProfilesRoot, 'home-only'), { recursive: true });
    fs.mkdirSync(path.join(globalProfilesRoot, 'shared'), { recursive: true });
    fs.mkdirSync(path.join(repositoryProfilesRoot, 'repo-only'), { recursive: true });
    fs.mkdirSync(path.join(repositoryProfilesRoot, 'shared'), { recursive: true });
    fs.writeFileSync(path.join(globalProfilesRoot, 'home-only', 'profile.md'), 'Home only.');
    fs.writeFileSync(path.join(globalProfilesRoot, 'shared', 'profile.md'), 'Home shared.');
    fs.writeFileSync(path.join(repositoryProfilesRoot, 'repo-only', 'profile.md'), 'Repository only.');
    fs.writeFileSync(path.join(repositoryProfilesRoot, 'shared', 'profile.md'), 'Repository shared.');
    writeGlobalProfiles('profiles:\n  roots: [personas]\n  entries: {}\n');
    writeProfiles('profiles:\n  roots: [personas]\n  entries: {}\n');

    const profiles = await loadProfilesAsync(testFs, root, ioContext, home, undefined, path);

    expect(profiles.map((profile) => profile.name)).toEqual(['home-only', 'repo-only', 'shared']);
    expect(profiles.find((profile) => profile.name === 'home-only')?.personaRoot).toBe(globalPo);
    expect(profiles.find((profile) => profile.name === 'shared')?.personaRoot).toBe(root);
  });

  it('ignores unsafe and unreadable automatic candidates', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-discovered-profile-'));
    try {
      const profilesRoot = path.join(root, 'personas');
      fs.mkdirSync(path.join(profilesRoot, 'safe'), { recursive: true });
      fs.mkdirSync(path.join(profilesRoot, 'unsafe-file'), { recursive: true });
      fs.writeFileSync(path.join(outside, 'profile.md'), 'Outside.');
      fs.writeFileSync(path.join(profilesRoot, 'safe', 'profile.md'), 'Inside.');
      fs.writeFileSync(path.join(profilesRoot, 'unsafe-file', 'profile.md'), 'Starts safe.');
      fs.symlinkSync(outside, path.join(profilesRoot, 'linked'), 'dir');
      fs.symlinkSync(path.join(outside, 'profile.md'), path.join(profilesRoot, 'unsafe-file', 'AGENTS.md'));
      writeProfiles('profiles:\n  roots: [personas]\n  entries: {}\n');

      expect(await listProfileNamesAsync(testFs, root, ioContext, home, undefined, path)).toEqual(['safe']);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('handles an absent file and unknown profile', async () => {
    expect(await loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).toEqual([]);
    await expect(resolveProfileAsync(testFs, root, 'missing', ioContext, home, undefined, path)).rejects.toThrow(
      'Unknown profile: missing',
    );
  });

  it('validates the root mapping, profile fields, and environment values', async () => {
    writeProfiles('profiles: []\n');
    await expect(loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow(
      'must contain a profiles mapping',
    );
    writeProfiles('profiles: {}\nunexpected: true\n');
    await expect(loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow(
      'may only contain profiles',
    );
    writeProfiles('profiles:\n  editor:\n    persona: agents/acme/ada\n    tools: [development]\n');
    await expect(loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow(
      'may only set id, persona, env, integration, secrets, timezone, preset, domains, instructions, model, thinking, roles, content, external, wake, routines, objectives or peerCapabilities',
    );
    writeProfiles('profiles:\n  editor:\n    persona: agents/acme/ada\n    wake:\n      period: 1m\n');
    await expect(loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow('wake.period');
    writeProfiles('profiles:\n  editor:\n    persona: agents/acme/ada\n    env: nope\n');
    await expect(loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow(
      'env must be a string mapping',
    );
    writeProfiles('profiles:\n  editor:\n    persona: agents/acme/ada\n    env:\n      RETRIES: 2\n');
    await expect(loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow(
      'env.RETRIES must be a string',
    );
    writeProfiles('profiles:\n  roots: nope\n  entries: {}\n');
    await expect(loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow('profiles.roots');
    writeProfiles('profiles:\n  roots: []\n  entries: []\n');
    await expect(loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow('profiles.entries');
    writeProfiles('profiles:\n  roots: []\n  entries: {}\n  unexpected: true\n');
    await expect(loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow(
      'may only contain roots, entries',
    );
    writeProfiles('profiles:\n  roots: [missing]\n  entries: {}\n');
    await expect(loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow(
      'Configured profile root is not a directory',
    );
  });

  it('requires a safe repository-local persona with readable files', async () => {
    writeProfiles('profiles:\n  editor:\n    env: {}\n');
    await expect(loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow(
      'must set a persona',
    );
    writeProfiles('profiles:\n  editor:\n    persona: /tmp/persona\n');
    await expect(loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow(
      'relative to the config that declares it',
    );
    writeProfiles('profiles:\n  editor:\n    persona: ../outside\n');
    await expect(loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow('inside agents/');
    writeProfiles('profiles:\n  editor:\n    persona: agents/acme/missing\n');
    await expect(loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow('missing persona');

    fs.mkdirSync(path.join(root, 'agents', 'acme', 'empty'));
    writeProfiles('profiles:\n  editor:\n    persona: agents/acme/empty\n');
    await expect(loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow(
      'no readable persona files',
    );
  });

  it('rejects persona directories and files that escape through symlinks', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-persona-'));
    try {
      fs.writeFileSync(path.join(outside, 'profile.md'), '# Outside');
      fs.symlinkSync(outside, path.join(root, 'agents', 'acme', 'linked'), 'dir');
      writeProfiles('profiles:\n  editor:\n    persona: agents/acme/linked\n');
      await expect(loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow('inside agents/');

      const linkedFilePersona = path.join(root, 'agents', 'acme', 'linked-file');
      fs.mkdirSync(linkedFilePersona);
      fs.symlinkSync(path.join(outside, 'profile.md'), path.join(linkedFilePersona, 'profile.md'));
      writeProfiles('profiles:\n  editor:\n    persona: agents/acme/linked-file\n');
      await expect(loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow(
        'Persona file must stay inside',
      );
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('reads a global profile against its own agents/ directory', async () => {
    const globalPersona = path.join(globalPo, 'agents', 'house');
    fs.mkdirSync(globalPersona, { recursive: true });
    fs.writeFileSync(path.join(globalPersona, 'profile.md'), 'Title: House');
    writeGlobalProfiles('profiles:\n  house:\n    persona: agents/house\n');
    writeProfiles('profiles:\n  editor:\n    persona: agents/acme/ada\n');

    const profiles = await loadProfilesAsync(testFs, root, ioContext, home, undefined, path);

    expect(profiles.map((profile) => profile.name)).toEqual(['editor', 'house']);
    // The global persona resolves beside the global config, not in the repo.
    expect(profiles.find((profile) => profile.name === 'house')?.personaRoot).toBe(globalPo);
    expect(profiles.find((profile) => profile.name === 'editor')?.personaRoot).toBe(root);
  });

  it('lets a repository profile replace the global one of the same name', async () => {
    const globalPersona = path.join(globalPo, 'agents', 'shared');
    fs.mkdirSync(globalPersona, { recursive: true });
    fs.writeFileSync(path.join(globalPersona, 'profile.md'), 'Title: Global');
    writeGlobalProfiles('profiles:\n  editor:\n    persona: agents/shared\n');
    writeProfiles('profiles:\n  editor:\n    persona: agents/acme/ada\n');

    expect((await resolveProfileAsync(testFs, root, 'editor', ioContext, home, undefined, path)).personaRoot).toBe(
      root,
    );
  });

  it('builds a prompt from present persona files', async () => {
    const prompt = await buildPersonaPromptAsync(testFs, root, 'agents/acme/ada', ioContext, path);
    expect(prompt).toContain('Title: Editor');
    expect(prompt).toContain('Never invent metrics.');
    expect(prompt).toContain('agents/acme/ada');
    fs.mkdirSync(path.join(root, 'agents', 'acme', 'empty'));
    expect(await buildPersonaPromptAsync(testFs, root, 'agents/acme/empty', ioContext, path)).toBeUndefined();
  });

  it('reads each referenced playbook into the prompt and notes one it cannot read', async () => {
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    };
    write('playbooks/roles/chief-of-staff.md', '---\ndomains: [chief-of-staff]\n---\nOwn the board for $& today.\n');
    write('playbooks/nested.md', '@playbook:roles/chief-of-staff');
    write('private.md', 'outside text');
    fs.symlinkSync(path.join(root, 'private.md'), path.join(root, 'playbooks', 'linked.md'));
    write(
      'agents/acme/ada/AGENTS.md',
      '@playbook:roles/chief-of-staff\n# Mine\n@playbook:nested\n@playbook:gone\n@playbook:linked\nSee @playbook:gone inline.',
    );

    const prompt = await buildPersonaPromptAsync(testFs, root, 'agents/acme/ada', ioContext, path);
    expect(prompt).toContain('Own the board for $& today.\n# Mine\n@playbook:roles/chief-of-staff\n> Playbook "gone"');
    expect(prompt).not.toContain('domains:');
    expect(prompt).toContain('> Playbook "linked" could not be read');
    expect(prompt).not.toContain('outside text');
    expect(prompt).toContain('See @playbook:gone inline.');

    write('playbooks/roles/chief-of-staff.md', 'Edited.');
    expect(await buildPersonaPromptAsync(testFs, root, 'agents/acme/ada', ioContext, path)).toContain('Edited.');
  });

  describe('instructions file', () => {
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    };
    const entry = (settings: string) =>
      writeProfiles(`profiles:\n  editor:\n    persona: agents/acme/ada\n${settings}`);
    const load = () => loadProfileCatalogAsync(testFs, root, ioContext, home, undefined, path);

    it('replaces AGENTS.md, in its place, with the playbooks it names', async () => {
      write('agents/acme/ada/AGENTS.md', 'Default instructions.');
      write('agents/acme/ada/guides/launch.md', '@playbook:common\nLaunch instructions.');
      write('playbooks/common.md', 'Shared playbook.');
      entry('    instructions: ./guides/launch.md\n    model: openai/gpt-test\n    thinking: high\n');

      const profile = await resolveProfileAsync(testFs, root, 'editor', ioContext, home, undefined, path);
      expect(profile).toMatchObject({ instructions: 'guides/launch.md', model: 'openai/gpt-test', thinking: 'high' });
      const prompt = await buildPersonaPromptAsync(
        testFs,
        root,
        profile.persona,
        ioContext,
        path,
        profile.instructions,
      );
      expect(prompt).toMatch(/Never invent metrics\.\n\nShared playbook\.\nLaunch instructions\.$/);
      expect(prompt).not.toContain('Default instructions.');
    });

    it.each(['../outside.md', '/tmp/outside.md', 'a//b.md', 'a\\\\b.md', 'notes.txt', ''])(
      'refuses %j',
      async (file) => {
        entry(`    instructions: "${file}"\n`);
        await expect(load()).rejects.toThrow('instructions must be a Markdown file inside the persona directory');
      },
    );

    it.each([
      ['model: "--yolo"', 'model must be a model id'],
      ['thinking: huge', 'thinking must be one of'],
    ])('refuses %s', async (setting, message) => {
      entry(`    ${setting}\n`);
      await expect(load()).rejects.toThrow(message);
    });

    it('fails an explicit entry whose file is missing or links outside the persona', async () => {
      entry('    instructions: gone.md\n');
      await expect(load()).rejects.toThrow('instructions file is missing');
      write('private.md', 'outside text');
      fs.symlinkSync(path.join(root, 'private.md'), path.join(root, 'agents/acme/ada/gone.md'));
      await expect(load()).rejects.toThrow('must stay inside');
    });

    it('discovers a persona held only by its instructions file and reports a missing one', async () => {
      write('.po/agents/solo/profile.yaml', 'version: 2\ninstructions: RULES.md\n');
      write('.po/agents/solo/RULES.md', 'Only these rules.');
      write('.po/agents/broken/profile.yaml', 'version: 2\ninstructions: RULES.md\n');
      write('.po/agents/broken/AGENTS.md', 'Not a fallback.');
      writeProfiles('profiles:\n  roots: [.po/agents]\n');

      const catalog = await load();
      expect(catalog.profiles.map(({ name }) => name)).toContain('solo');
      expect(catalog.profiles.map(({ name }) => name)).not.toContain('broken');
      expect(catalog.diagnostics).toEqual([
        expect.objectContaining({ profile: 'broken', message: expect.stringContaining('RULES.md') }),
      ]);
    });
  });

  it('applies defaults and replaces only prior profile contributions', () => {
    const initial = { EXISTING: 'caller' };
    expect(applyProfileEnvironment(initial, { EXISTING: 'profile', ADDED: 'profile' })).toEqual({ ADDED: 'profile' });
    expect(initial).toEqual({ EXISTING: 'caller', ADDED: 'profile' });

    const replacement = { OLD: 'old-profile', CALLER: 'caller' };
    expect(
      replaceProfileEnvironment(
        replacement,
        { OLD: 'old-profile' },
        { OLD: 'new-profile', CALLER: 'new-profile', ADDED: 'new-profile' },
      ),
    ).toEqual({ OLD: 'new-profile', ADDED: 'new-profile' });
    expect(replacement).toEqual({ OLD: 'new-profile', CALLER: 'caller', ADDED: 'new-profile' });
  });

  describe('persona identity front-matter', () => {
    const PNG = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001',
      'hex',
    );

    const writePersona = (name: string, body: string): string => {
      const directory = path.join(root, 'agents', 'acme', name);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'profile.md'), body);
      return directory;
    };

    it('reads name, icon, and voice, and keeps them out of the prompt', async () => {
      const directory = writePersona(
        'rhea',
        '---\nname: Rhea\nicon: avatar.png\nvoice:\n  voice: Karen\n  rate: 175\n---\nBe blunt.\n',
      );
      fs.writeFileSync(path.join(directory, 'avatar.png'), PNG);
      writeProfiles('profiles:\n  entries:\n    rhea:\n      persona: agents/acme/rhea\n');

      const [profile] = await loadProfilesAsync(testFs, root, ioContext, home, undefined, path);
      expect(profile?.identity?.name).toBe('Rhea');
      expect(profile?.identity?.icon).toMatch(/^data:image\/png;base64,/u);
      expect(profile?.voice).toEqual({ voice: 'Karen', rate: 175 });

      const prompt = await buildPersonaPromptAsync(testFs, root, 'agents/acme/rhea', ioContext, path);
      expect(prompt).toContain('Be blunt.');
      expect(prompt).not.toContain('Rhea');
      expect(prompt).not.toContain('avatar.png');
    });

    it('leaves a persona without front-matter byte-identical', async () => {
      writePersona('plain', 'Just prose.\n');
      writeProfiles('profiles:\n  entries:\n    plain:\n      persona: agents/acme/plain\n');

      const [profile] = await loadProfilesAsync(testFs, root, ioContext, home, undefined, path);
      expect(profile).toEqual({ name: 'plain', persona: 'agents/acme/plain', personaRoot: root, env: {} });
      expect(await buildPersonaPromptAsync(testFs, root, 'agents/acme/plain', ioContext, path)).toContain(
        'Just prose.',
      );
    });

    it('preserves a leading rule that is not an identity block', async () => {
      writePersona('ruled', '---\nsome: yaml\n---\nBody.\n');
      writePersona('prose', '---\nnot yaml at all\nBody.\n');
      writeProfiles(
        'profiles:\n  entries:\n    ruled:\n      persona: agents/acme/ruled\n    prose:\n      persona: agents/acme/prose\n',
      );

      const profiles = await loadProfilesAsync(testFs, root, ioContext, home, undefined, path);
      expect(profiles.every((profile) => profile.identity === undefined)).toBe(true);
      expect(await buildPersonaPromptAsync(testFs, root, 'agents/acme/ruled', ioContext, path)).toContain('some: yaml');
      expect(await buildPersonaPromptAsync(testFs, root, 'agents/acme/prose', ioContext, path)).toContain(
        'not yaml at all',
      );
    });

    it('never strips SOUL.md or AGENTS.md', async () => {
      const directory = writePersona('layered', 'Head.\n');
      fs.writeFileSync(path.join(directory, 'SOUL.md'), '---\nname: NotStripped\n---\nSoul body.\n');
      writeProfiles('profiles:\n  entries:\n    layered:\n      persona: agents/acme/layered\n');

      const prompt = await buildPersonaPromptAsync(testFs, root, 'agents/acme/layered', ioContext, path);
      expect(prompt).toContain('name: NotStripped');
      expect((await loadProfilesAsync(testFs, root, ioContext, home, undefined, path))[0]?.identity).toBeUndefined();
    });

    it('drops an icon that is missing, not an image, or escapes the persona directory', async () => {
      const outside = path.join(root, 'secret.png');
      fs.writeFileSync(outside, PNG);

      writePersona('gone', '---\nname: Gone\nicon: avatar.png\n---\nBody.\n');
      const fake = writePersona('fake', '---\nname: Fake\nicon: avatar.png\n---\nBody.\n');
      fs.writeFileSync(path.join(fake, 'avatar.png'), 'not an image');
      const escaped = writePersona('escaped', '---\nname: Escaped\nicon: avatar.png\n---\nBody.\n');
      fs.symlinkSync(outside, path.join(escaped, 'avatar.png'));

      writeProfiles(
        'profiles:\n  entries:\n    gone:\n      persona: agents/acme/gone\n    fake:\n      persona: agents/acme/fake\n    escaped:\n      persona: agents/acme/escaped\n',
      );

      for (const profile of await loadProfilesAsync(testFs, root, ioContext, home, undefined, path)) {
        expect(profile.identity?.icon, profile.name).toBeUndefined();
        expect(profile.identity?.name, profile.name).toBeDefined();
      }
    });

    it('carries identity onto profiles found by root discovery', async () => {
      const directory = path.join(root, 'personas', 'scout');
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'profile.md'), '---\nname: Scout\n---\nRecon.\n');
      writeProfiles('profiles:\n  roots: [personas]\n  entries: {}\n');

      expect((await loadProfilesAsync(testFs, root, ioContext, home, undefined, path))[0]?.identity).toEqual({
        name: 'Scout',
      });
    });

    it('says so when a persona declares identity but no persona text', async () => {
      writePersona('hollow', '---\nname: Hollow\n---\n');
      writeProfiles('profiles:\n  entries:\n    hollow:\n      persona: agents/acme/hollow\n');

      await expect(loadProfilesAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow(
        /declares identity front-matter but no persona text/u,
      );
    });

    it('keeps a front-matter-only profile.md valid when another persona file carries the text', async () => {
      const directory = writePersona('split', '---\nname: Split\n---\n');
      fs.writeFileSync(path.join(directory, 'SOUL.md'), 'All the prose lives here.');
      writeProfiles('profiles:\n  entries:\n    split:\n      persona: agents/acme/split\n');

      const [profile] = await loadProfilesAsync(testFs, root, ioContext, home, undefined, path);
      expect(profile?.identity).toEqual({ name: 'Split' });
      expect(await buildPersonaPromptAsync(testFs, root, 'agents/acme/split', ioContext, path)).toContain(
        'All the prose lives here.',
      );
    });
  });

  describe('defaultProfile', () => {
    const writePersona = (name: string, body = '# persona'): void => {
      const directory = path.join(root, 'agents', 'acme', name);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'profile.md'), body);
    };

    it('is absent when no catalog declares one', async () => {
      writePersona('writer');
      writeProfiles('profiles:\n  entries:\n    writer:\n      persona: agents/acme/writer\n');

      const catalog = await loadProfileCatalogAsync(testFs, root, ioContext, home, undefined, path);
      expect(catalog.defaultProfile).toBeUndefined();
      expect(catalog.profiles.map((profile) => profile.name)).toEqual(['writer']);
    });

    it('names the profile a run starts on', async () => {
      writePersona('writer');
      writePersona('rhea');
      writeProfiles(
        'profiles:\n  entries:\n    writer:\n      persona: agents/acme/writer\n    rhea:\n      persona: agents/acme/rhea\n  defaultProfile: rhea\n',
      );

      expect((await loadProfileCatalogAsync(testFs, root, ioContext, home, undefined, path)).defaultProfile).toBe(
        'rhea',
      );
    });

    it('lets the repository replace a personal default', async () => {
      writePersona('writer');
      writePersona('rhea');
      const globalPersona = path.join(globalPo, 'agents', 'writer');
      fs.mkdirSync(globalPersona, { recursive: true });
      fs.writeFileSync(path.join(globalPersona, 'profile.md'), '# global');
      writeGlobalProfiles(
        'profiles:\n  entries:\n    writer:\n      persona: agents/writer\n  defaultProfile: writer\n',
      );
      writeProfiles(
        'profiles:\n  entries:\n    writer:\n      persona: agents/acme/writer\n    rhea:\n      persona: agents/acme/rhea\n  defaultProfile: rhea\n',
      );

      expect((await loadProfileCatalogAsync(testFs, root, ioContext, home, undefined, path)).defaultProfile).toBe(
        'rhea',
      );
    });

    it('passes a name that is not a file profile through as a requested name', async () => {
      writePersona('writer');
      writeProfiles('profiles:\n  entries:\n    writer:\n      persona: agents/acme/writer\n  defaultProfile: ghost\n');

      // A contributed profile may satisfy it later, so the launch decides, not the loader.
      const catalog = await loadProfileCatalogAsync(testFs, root, ioContext, home, undefined, path);
      expect(catalog.defaultProfile).toBe('ghost');
      expect(catalog.profiles.map((profile) => profile.name)).toEqual(['writer']);
    });

    it('accepts a default when no file profile exists at all', async () => {
      writeProfiles('profiles:\n  entries: {}\n  defaultProfile: mailbox\n');

      const catalog = await loadProfileCatalogAsync(testFs, root, ioContext, home, undefined, path);
      expect(catalog.defaultProfile).toBe('mailbox');
      expect(catalog.profiles).toEqual([]);
    });

    it('lets the repository replace a personal default that names no file profile', async () => {
      writeGlobalProfiles('profiles:\n  entries: {}\n  defaultProfile: personal-mailbox\n');
      writeProfiles('profiles:\n  entries: {}\n  defaultProfile: team-mailbox\n');

      expect((await loadProfileCatalogAsync(testFs, root, ioContext, home, undefined, path)).defaultProfile).toBe(
        'team-mailbox',
      );
    });

    it.each([
      ['an empty string', "''"],
      ['blank text', "'   '"],
      ['a number', '3'],
      ['a list', '[a]'],
    ])('still refuses %s as a default', async (_label, value) => {
      writeProfiles(`profiles:\n  entries: {}\n  defaultProfile: ${value}\n`);

      await expect(loadProfileCatalogAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow(
        /defaultProfile.*must be a non-empty string/u,
      );
    });

    it('refuses a non-string default', async () => {
      writePersona('writer');
      writeProfiles('profiles:\n  roots: []\n  defaultProfile: 3\n');

      await expect(loadProfileCatalogAsync(testFs, root, ioContext, home, undefined, path)).rejects.toThrow(
        /defaultProfile.*must be a non-empty string/u,
      );
    });
  });

  describe('sidecar v2 schema, ULID id, roles, content, external and sync state path', () => {
    it('parses v1 and v2 sidecars without generating an id on read', async () => {
      const profilesRoot = path.join(root, 'personas');
      fs.mkdirSync(path.join(profilesRoot, 'v1-agent'), { recursive: true });
      fs.mkdirSync(path.join(profilesRoot, 'v2-agent'), { recursive: true });
      fs.writeFileSync(path.join(profilesRoot, 'v1-agent', 'profile.md'), 'Legacy agent.');
      fs.writeFileSync(path.join(profilesRoot, 'v1-agent', 'profile.yaml'), 'version: 1\npreset: copilot\n');

      const ulid = generateProfileId(1_744_000_000_000);
      expect(isProfileId(ulid)).toBe(true);
      fs.writeFileSync(path.join(profilesRoot, 'v2-agent', 'profile.md'), 'Canonical agent.');
      fs.writeFileSync(
        path.join(profilesRoot, 'v2-agent', 'profile.yaml'),
        [
          `version: ${SIDECAR_VERSION}`,
          `id: ${ulid}`,
          'roles: [writer, narrator, writer]',
          'content:',
          '  gender: female',
          '  channels: [blog, youtube]',
          '  videoVoice: aria',
          'external:',
          '  agiflow:',
          '    externalId: mem_123',
          '    organizationId: org_456',
          '    url: https://app.agiflow.io/members/mem_123',
          '    linkedAt: 2026-04-01T00:00:00Z',
          '',
        ].join('\n'),
      );
      writeProfiles('profiles:\n  roots: [personas]\n  entries: {}\n');

      const catalog = await loadProfileCatalogAsync(testFs, root, ioContext, home, undefined, path);

      expect(catalog.diagnostics).toBeUndefined();
      const v1 = catalog.profiles.find((profile) => profile.name === 'v1-agent');
      const v2 = catalog.profiles.find((profile) => profile.name === 'v2-agent');
      expect(v1?.id).toBeUndefined();
      expect(v1?.preset).toBe('copilot');
      expect(v2).toMatchObject({
        id: ulid,
        name: 'v2-agent',
        roles: ['writer', 'narrator'],
        content: { gender: 'female', channels: ['blog', 'youtube'], videoVoice: 'aria' },
        external: {
          agiflow: {
            externalId: 'mem_123',
            organizationId: 'org_456',
            url: 'https://app.agiflow.io/members/mem_123',
            linkedAt: '2026-04-01T00:00:00Z',
          },
        },
      });
    });

    it('resolves external sync state path under <po home>/profile-sync/<provider>.json', () => {
      expect(profileSyncStatePath('agiflow', home, {}, path)).toBe(
        path.join(home, '.po', 'profile-sync', 'agiflow.json'),
      );
      expect(profileSyncStatePath('unsendbox', home, { PO_HOME: path.join(root, 'custom-po') }, path)).toBe(
        path.join(root, 'custom-po', 'profile-sync', 'unsendbox.json'),
      );
      expect(() => profileSyncStatePath('../escape', home, {}, path)).toThrow('safe provider identifier');
      expect(() => profileSyncStatePath('__proto__', home, {}, path)).toThrow('safe provider identifier');
    });

    it('writes external links atomically with revision checking and immutable ULID id', async () => {
      const personaDir = path.join(root, 'agents', 'rhea');
      fs.mkdirSync(personaDir, { recursive: true });
      fs.writeFileSync(path.join(personaDir, 'profile.md'), 'Rhea.');
      const nodeFs = createNodePlatform().env(root);
      const fixedId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
      const initialRevision = await profileTextRevisionAsync(undefined);

      const first = await writeProfileExternalLinksAsync(
        nodeFs,
        {
          personaDirectory: personaDir,
          name: 'rhea',
          revision: initialRevision,
          generateId: () => fixedId,
          external: {
            unsendbox: {
              externalId: 'addr_1',
              organizationId: 'org_1',
              linkedAt: '2026-04-01T00:00:00Z',
            },
          },
        },
        context,
        path,
      );

      expect(first.changed).toBe(true);
      expect(first.id).toBe(fixedId);
      const written = fs.readFileSync(path.join(personaDir, 'profile.yaml'), 'utf8');
      expect(parseProfileSidecar('rhea', written)).toMatchObject({
        id: fixedId,
        external: {
          unsendbox: { externalId: 'addr_1', organizationId: 'org_1', linkedAt: '2026-04-01T00:00:00Z' },
        },
      });

      // Stale revision is refused with ProfileCatalogChangedError
      await expect(
        writeProfileExternalLinksAsync(
          nodeFs,
          {
            personaDirectory: personaDir,
            name: 'rhea',
            revision: initialRevision,
            external: { agiflow: { externalId: 'mem_1', linkedAt: '2026-04-01T00:00:00Z' } },
          },
          context,
          path,
        ),
      ).rejects.toThrow(ProfileCatalogChangedError);

      // Next write preserves the original immutable ULID id even if a different generator is passed
      const second = await writeProfileExternalLinksAsync(
        nodeFs,
        {
          personaDirectory: personaDir,
          name: 'rhea',
          revision: first.revision,
          generateId: () => '01ARZ3NDEKTSV4RRFFQ69G5FAW',
          external: { agiflow: { externalId: 'mem_1', linkedAt: '2026-04-02T00:00:00Z' } },
        },
        context,
        path,
      );
      expect(second.changed).toBe(true);
      expect(second.id).toBe(fixedId);
      const afterSecond = parseProfileSidecar('rhea', fs.readFileSync(path.join(personaDir, 'profile.yaml'), 'utf8'));
      expect(afterSecond.id).toBe(fixedId);
      expect(afterSecond.external?.unsendbox?.externalId).toBe('addr_1');
      expect(afterSecond.external?.agiflow?.externalId).toBe('mem_1');
    });
  });
});
