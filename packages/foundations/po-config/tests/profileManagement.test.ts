import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context, type FileSystem } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import {
  parseProfileBinding,
  editProfileEntryText,
  editProfileSidecarText,
  inlineProfile,
  loadProfileCatalogAsync,
  loadProfileManagementCatalogAsync,
  loadProfilesAsync,
  readPersonaFilesAsync,
} from '../src/exports/profiles';

const temporaries: string[] = [];
afterEach(() => {
  while (temporaries.length > 0) fs.rmSync(temporaries.pop()!, { recursive: true, force: true });
});

function write(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function workspace(): { repo: string; home: string; fs: FileSystem } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-profile-management-')));
  temporaries.push(root);
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return { repo, home, fs: createNodePlatform().env(root) };
}

/** One name per precedence tier, plus one name declared by all four so only the last declaration wins. */
function fourTiers(repo: string, home: string): void {
  write(path.join(home, '.po', 'agents', 'pd', 'SOUL.md'), 'Personal discovered.');
  write(path.join(home, '.po', 'agents', 'pe', 'SOUL.md'), 'Personal explicit.');
  write(path.join(home, '.po', 'agents', 'all', 'SOUL.md'), 'Personal all.');
  write(path.join(repo, 'team', 'rd', 'SOUL.md'), 'Repository discovered.');
  write(path.join(repo, 'team', 'all', 'SOUL.md'), 'Repository all discovered.');
  write(path.join(repo, 'agents', 're', 'SOUL.md'), 'Repository explicit.');
  write(path.join(repo, 'agents', 'all-explicit', 'SOUL.md'), 'Repository all explicit.');
  write(
    path.join(home, '.po', 'profiles.yaml'),
    'profiles:\n  roots: [agents]\n  entries:\n    pe:\n      persona: agents/pe\n  defaultProfile: pd\n',
  );
  write(
    path.join(repo, '.po', 'profiles.yaml'),
    'profiles:\n  roots: [team]\n  entries:\n    re:\n      persona: agents/re\n    all:\n      persona: agents/all-explicit\n  defaultProfile: re\n',
  );
}

describe('profile management catalog', () => {
  it('reports the layer and kind of each winner without changing which profile wins', async () => {
    const { repo, home, fs: env } = workspace();
    fourTiers(repo, home);

    const managed = await loadProfileManagementCatalogAsync(env, repo, context, home, undefined, path);
    const catalog = await loadProfileCatalogAsync(env, repo, context, home, undefined, path);

    expect(managed.profiles.map(({ profile }) => profile)).toEqual(catalog.profiles);
    expect(managed.profiles.map(({ profile }) => profile.name)).toEqual(
      (await loadProfilesAsync(env, repo, context, home, undefined, path)).map(({ name }) => name),
    );
    const origins = Object.fromEntries(
      managed.profiles.map(({ profile, origin }) => [profile.name, `${origin.layer}:${origin.kind}`]),
    );
    expect(origins).toEqual({
      all: 'repository:explicit',
      pd: 'personal:discovered',
      pe: 'personal:explicit',
      rd: 'repository:discovered',
      re: 'repository:explicit',
    });
  });

  it('points each origin at the profiles.yaml that declared the winner', async () => {
    const { repo, home, fs: env } = workspace();
    fourTiers(repo, home);

    const managed = await loadProfileManagementCatalogAsync(env, repo, context, home, undefined, path);
    const file = (name: string) => managed.profiles.find(({ profile }) => profile.name === name)?.origin.declaringFile;

    expect(file('pd')).toBe(path.join(home, '.po', 'profiles.yaml'));
    expect(file('pe')).toBe(path.join(home, '.po', 'profiles.yaml'));
    expect(file('rd')).toBe(path.join(repo, '.po', 'profiles.yaml'));
    expect(file('all')).toBe(path.join(repo, '.po', 'profiles.yaml'));
  });

  it('keeps each layer default and the winning default, repository last', async () => {
    const { repo, home, fs: env } = workspace();
    fourTiers(repo, home);

    const managed = await loadProfileManagementCatalogAsync(env, repo, context, home, undefined, path);

    expect(managed.personalFile).toBe(path.join(home, '.po', 'profiles.yaml'));
    expect(managed.layerDefaults).toEqual({ personal: 'pd', repository: 're' });
    expect(managed.defaultProfile).toBe('re');
    expect(managed.defaultProfile).toBe(
      (await loadProfileCatalogAsync(env, repo, context, home, undefined, path)).defaultProfile,
    );
  });

  it('names a default that no file lists, since a source may still deliver it', async () => {
    const { repo, home, fs: env } = workspace();
    write(path.join(home, '.po', 'agents', 'pd', 'SOUL.md'), 'Personal.');
    write(path.join(home, '.po', 'profiles.yaml'), 'profiles:\n  roots: [agents]\n  defaultProfile: mailbox\n');

    const managed = await loadProfileManagementCatalogAsync(env, repo, context, home, undefined, path);

    expect(managed.layerDefaults).toEqual({ personal: 'mailbox' });
    expect(managed.defaultProfile).toBe('mailbox');
    expect(managed.profiles.map(({ profile }) => profile.name)).toEqual(['pd']);
  });

  it('treats a session rooted at Po home as the personal layer only', async () => {
    const { home, fs: env } = workspace();
    write(path.join(home, '.po', 'agents', 'pd', 'SOUL.md'), 'Personal.');
    write(path.join(home, '.po', 'profiles.yaml'), 'profiles:\n  roots: [agents]\n');

    const managed = await loadProfileManagementCatalogAsync(env, home, context, home, undefined, path);

    expect(managed.profiles.map(({ origin }) => origin.layer)).toEqual(['personal']);
  });

  it('reports a skipped discovered profile without dropping the rest', async () => {
    const { repo, home, fs: env } = workspace();
    write(path.join(home, '.po', 'agents', 'good', 'SOUL.md'), 'Good.');
    write(path.join(home, '.po', 'agents', 'bad', 'SOUL.md'), 'Bad.');
    write(path.join(home, '.po', 'agents', 'bad', 'profile.yaml'), 'version: 3\n');
    write(path.join(home, '.po', 'profiles.yaml'), 'profiles:\n  roots: [agents]\n');

    const managed = await loadProfileManagementCatalogAsync(env, repo, context, home, undefined, path);

    expect(managed.profiles.map(({ profile }) => profile.name)).toEqual(['good']);
    expect(managed.diagnostics?.map(({ profile }) => profile)).toEqual(['bad']);
  });

  it('refuses an invalid profiles.yaml like the other loaders', async () => {
    const { repo, home, fs: env } = workspace();
    write(path.join(home, '.po', 'profiles.yaml'), 'profiles: [broken');

    await expect(loadProfileManagementCatalogAsync(env, repo, context, home, undefined, path)).rejects.toThrow();
  });
});

describe('persona files', () => {
  it('returns each existing file raw and as prompt text, in prompt order', async () => {
    const { repo, fs: env } = workspace();
    write(path.join(repo, 'agents', 'ada', 'AGENTS.md'), 'Agents text.');
    write(path.join(repo, 'agents', 'ada', 'profile.md'), '---\nname: Ada\n---\nProfile body.');
    write(path.join(repo, 'agents', 'ada', 'SOUL.md'), 'Soul text.');

    expect(await readPersonaFilesAsync(env, repo, 'agents/ada', context, path)).toEqual([
      { file: 'profile.md', raw: '---\nname: Ada\n---\nProfile body.', text: 'Profile body.' },
      { file: 'SOUL.md', raw: 'Soul text.', text: 'Soul text.' },
      { file: 'AGENTS.md', raw: 'Agents text.', text: 'Agents text.' },
    ]);
  });

  it('keeps an identity-only profile.md so its revision can be read', async () => {
    const { repo, fs: env } = workspace();
    write(path.join(repo, 'agents', 'ada', 'profile.md'), '---\nname: Ada\n---\n');

    expect(await readPersonaFilesAsync(env, repo, 'agents/ada', context, path)).toEqual([
      { file: 'profile.md', raw: '---\nname: Ada\n---\n', text: '' },
    ]);
  });

  it('refuses a persona file that links outside the persona directory', async () => {
    const { repo, fs: env } = workspace();
    const outside = path.join(path.dirname(repo), 'secret.md');
    write(outside, 'Outside.');
    write(path.join(repo, 'agents', 'ada', 'AGENTS.md'), 'Inside.');
    fs.symlinkSync(outside, path.join(repo, 'agents', 'ada', 'SOUL.md'));

    await expect(readPersonaFilesAsync(env, repo, 'agents/ada', context, path)).rejects.toThrow('must stay inside');
  });
});

const resourceBinding = {
  provider: 'example',
  organizationId: 'org',
  mailboxId: 'mail',
  credentialRef: 'local',
  secrets: {},
  browserResources: ['search-console', 'unknown'],
};

it('requires both a personal winner and a matching host grant, even when the repository shadows both', async () => {
  const { repo, home, fs: env } = workspace();
  const catalog = (profiles: string[], mode = 'extension') =>
    JSON.stringify({
      profiles: {
        entries: { alice: { persona: 'agents/alice', integration: resourceBinding } },
        browserResources: { 'search-console': { mode, profiles }, unrequested: { mode, profiles } },
      },
    });
  const personal = path.join(home, '.po', 'profiles.yaml');
  write(path.join(home, '.po', 'agents', 'alice', 'SOUL.md'), 'Personal');
  const grants = async () =>
    (await loadProfileManagementCatalogAsync(env, repo, context, home, undefined, path)).profiles[0]?.browserGrants;
  write(personal, catalog(['alice'], 'playwright'));
  await expect(grants()).rejects.toThrow('extension mode');
  write(personal, catalog(['bob']));
  expect(await grants()).toBeUndefined();
  write(personal, catalog(['alice']));
  expect(await grants()).toEqual(['search-console']);
  write(path.join(repo, 'agents', 'alice', 'SOUL.md'), 'Repository');
  write(path.join(repo, '.po', 'profiles.yaml'), catalog(['alice']));
  expect(await grants()).toBeUndefined();
});

it('rejects raw managed identities, paths, duplicate references and resource overrides', () => {
  for (const profileName of ['PO-shared-search-console', '../shared']) {
    expect(() =>
      parseProfileBinding({ ...resourceBinding, browser: { profileName, allowedOrigins: ['https://example.test'] } }),
    ).toThrow('safe browser profile');
  }
  for (const browserResources of [['x', 'x'], ['../shared'], [{ name: 'shared', proxySecret: 'PROXY' }]]) {
    expect(() => parseProfileBinding({ ...resourceBinding, browserResources })).toThrow(/browser resource/);
  }
});

describe('profile objectives', () => {
  const criteria = {
    id: 'inbox',
    measure: 'Inbox checks',
    target: 2,
    unit: 'sweeps',
    doneCondition: 'Classify all new requests',
    requiredEvidence: 'Report URL',
  };
  const kpi = { id: 'x', action: 'Publish X', target: 2, window: 'daily' as const, timezone: 'Australia/Sydney' };
  const routine = { id: 'publish', objective: 'Publish updates', checks: ['Cite a URL'], kpis: [kpi] };
  it('rejects ambiguous or unusable routine definitions', () => {
    for (const routines of [
      [],
      [routine, routine],
      [{ ...routine, checks: [] }],
      [{ ...routine, objective: ' ' }],
      [{ ...routine, kpis: [kpi, kpi] }],
      ...[
        { target: 0 },
        { target: 25 },
        { metricRef: { sourceId: 'task_credits' } },
        { objectiveRef: { ownerType: 'invalid', ownerId: 'x', objectiveId: 'o' } },
        { target: 1.5 },
        { timezone: 'bad' },
        { window: 'weekly' },
        { action: '' },
        { extra: true },
      ].map((change) => [{ ...routine, kpis: [{ ...kpi, ...change }] }]),
    ])
      expect(() => inlineProfile({ ...profile, routines })).toThrow(/routines/);
  });
  const recurring = { ...criteria, window: { period: 'daily', timeZone: 'Australia/Sydney' } } as const;
  const once = { ...criteria, id: 'review', deadline: '2028-02-29T14:00:00+11:00' };
  const profile = { name: 'helper', source: 'test', files: { 'SOUL.md': 'Keep it simple.' } };

  it('loads canonical definitions from entries, sidecars and inline profiles without changing prose-only settings', async () => {
    const { repo, home, fs: env } = workspace();
    fourTiers(repo, home);
    const filePath = path.join(home, '.po', 'profiles.yaml');
    const edit = { objectives: [recurring, once], routines: [routine] };
    const entry = { filePath, baseDirectory: home, name: 'pe', text: fs.readFileSync(filePath, 'utf8'), edit };
    write(filePath, editProfileEntryText(entry, path)!);
    const sidecar = path.join(home, '.po', 'agents', 'pd', 'profile.yaml');
    const text = editProfileSidecarText({ name: 'pd', edit })!;
    write(sidecar, text);
    const loaded = await loadProfilesAsync(env, repo, context, home, undefined, path);
    for (const name of ['pd', 'pe']) expect(loaded.find((p) => p.name === name)).toMatchObject(edit);
    expect(inlineProfile({ ...profile, ...edit }).routines).toEqual([routine]);
    expect(inlineProfile({ ...profile, ...edit }).objectives).toEqual(edit.objectives);
    expect(inlineProfile(profile)).not.toHaveProperty('objectives');
    expect(editProfileSidecarText({ name: 'pd', text, edit: { objectives: null } })).not.toContain('objectives');
  });

  it('rejects ambiguous definitions without echoing evidence', () => {
    for (const objectives of [
      [],
      [once, once],
      [criteria],
      [{ ...once, deadline: '2028-02-29T15:00' }],
      [{ ...once, deadline: '2027-02-29T12:00Z' }],
      [{ ...recurring, deadline: once.deadline }],
      [{ ...recurring, window: { period: 'weekly', timeZone: 'Atlantis' } }],
      [{ ...once, target: Infinity }],
      [{ ...once, target: 0 }],
      [{ ...once, requiredEvidence: ' ' }],
      [{ ...once, id: 'bad id' }],
      [{ ...once, action: 'do work' }],
    ]) {
      expect(() => inlineProfile({ ...profile, objectives })).toThrow(/objectives/);
    }
  });
});
