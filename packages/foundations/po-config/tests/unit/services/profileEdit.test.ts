import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import {
  editDefaultProfileText,
  editProfileEntryText,
  editProfileExternalText,
  editProfileSidecarText,
} from '../../../src/services/profileEdit';
import { isProfileId, parseProfileLayer, parseProfileSidecar } from '../../../src/services/profiles/core';

const FILE = '/home/.po/profiles.yaml';
const BASE = '/home/.po';

const CATALOG = `# Personal profiles
profiles:
  roots: [agents]
  entries:
    rhea:
      persona: agents/rhea
      env:
        BRAND: agiflow # keep this
      preset: copilot # a preset name
      domains: [development]
      wake:
        period: 6h # check in
        prompt: Check in on open work
      integration:
        provider: unsendbox
        organizationId: org-a
        mailboxId: mailbox-a
        credentialRef: local-auth
        secrets:
          PASSWORD:
            credentialId: credential-a
            field: password
            allowedOrigins: [https://login.example.com]
    writer:
      persona: agents/writer
  defaultProfile: rhea
`;

const FLAT = `profiles:
  rhea:
    persona: agents/rhea
    preset: copilot
  writer:
    persona: agents/writer
`;

function entry(text: string, name: string): Record<string, unknown> {
  const profiles = (parseYaml(text) as { profiles: Record<string, unknown> }).profiles;
  const container = (profiles.entries ?? profiles) as Record<string, Record<string, unknown>>;
  return container[name]!;
}

function editEntry(text: string, name: string, edit: Parameters<typeof editProfileEntryText>[0]['edit']) {
  return editProfileEntryText({ text, filePath: FILE, baseDirectory: BASE, name, edit }, path);
}

describe('editProfileEntryText', () => {
  it('changes the named settings of a catalog entry and keeps everything else', () => {
    // Arrange / Act
    const output = editEntry(CATALOG, 'rhea', {
      preset: 'writer',
      domains: ['design', 'design', ' marketing '],
      wake: { period: '12h', prompt: ' Look at the inbox ' },
      timezone: 'Australia/Sydney',
    })!;

    // Assert
    expect(entry(output, 'rhea')).toMatchObject({
      preset: 'writer',
      domains: ['design', 'marketing'],
      wake: { period: '12h', prompt: 'Look at the inbox' },
      timezone: 'Australia/Sydney',
      env: { BRAND: 'agiflow' },
    });
    expect(entry(output, 'rhea').integration).toEqual(entry(CATALOG, 'rhea').integration);
    expect(entry(output, 'writer')).toEqual({ persona: 'agents/writer' });
    expect(output).toContain('# Personal profiles');
    expect(output).toContain('BRAND: agiflow # keep this');
    expect(
      parseProfileLayer(path, { filePath: FILE, baseDirectory: BASE, document: parseYaml(output) }).defaultProfile,
    ).toBe('rhea');
  });

  it('keeps the comment beside a scalar it replaces', () => {
    // Act
    const output = editEntry(CATALOG, 'rhea', {
      preset: 'writer',
      wake: { period: '1d', prompt: 'Check in on open work' },
    })!;

    // Assert
    expect(output).toContain('preset: writer # a preset name');
    expect(output).toContain('period: 1d # check in');
  });

  it('leaves the secrets and integration declaration untouched', () => {
    // Act
    const output = editEntry(CATALOG, 'rhea', { domains: ['design'] })!;

    // Assert
    const block = (text: string) => text.slice(text.indexOf('      integration:'), text.indexOf('    writer:'));
    expect(block(output)).toBe(block(CATALOG));
  });

  it('edits the entry of a flat-form file in place', () => {
    // Act
    const output = editEntry(FLAT, 'rhea', { domains: ['development'], timezone: 'Europe/London' })!;

    // Assert
    expect(entry(output, 'rhea')).toEqual({
      persona: 'agents/rhea',
      preset: 'copilot',
      domains: ['development'],
      timezone: 'Europe/London',
    });
    expect(entry(output, 'writer')).toEqual({ persona: 'agents/writer' });
    expect(Object.keys((parseYaml(output) as { profiles: object }).profiles)).toEqual(['rhea', 'writer']);
  });

  it('removes a setting with null and a prompt with a wake that has none', () => {
    // Act
    const output = editEntry(CATALOG, 'rhea', { preset: null, domains: null, wake: { period: '6h' } })!;

    // Assert
    const rhea = entry(output, 'rhea');
    expect(rhea).not.toHaveProperty('preset');
    expect(rhea).not.toHaveProperty('domains');
    expect(rhea.wake).toEqual({ period: '6h' });
  });

  it('removes the whole wake with null', () => {
    expect(entry(editEntry(CATALOG, 'rhea', { wake: null })!, 'rhea')).not.toHaveProperty('wake');
  });

  it('drops a retired wake fallback model when the wake block is written', () => {
    // Arrange
    const legacy = CATALOG.replace(
      'period: 6h # check in',
      'period: 6h # check in\n        fallbackModel: openai/gpt-5-mini',
    );

    // Act
    const output = editEntry(legacy, 'rhea', { wake: { period: '6h', prompt: 'Check in on open work' } })!;

    // Assert
    expect(entry(output, 'rhea').wake).toEqual({ period: '6h', prompt: 'Check in on open work' });
    expect(output).toContain('period: 6h # check in');
  });

  it('returns undefined when the entry already holds the requested values', () => {
    expect(editEntry(CATALOG, 'rhea', { preset: 'copilot', domains: ['development'] })).toBeUndefined();
    expect(editEntry(CATALOG, 'writer', { preset: null })).toBeUndefined();
    expect(editEntry(CATALOG, 'rhea', {})).toBeUndefined();
  });

  it('refuses an entry the file does not declare, including a discovered profile', () => {
    expect(() => editEntry(CATALOG, 'ghost', { preset: 'writer' })).toThrow('not an explicit entry');
    expect(() => editEntry('profiles:\n  roots: [agents]\n', 'rhea', { preset: 'writer' })).toThrow(
      'not an explicit entry',
    );
  });

  it('refuses values the loader would refuse and never echoes them', () => {
    const secret = 'sk-live-do-not-leak';
    for (const edit of [
      { preset: `bad ${secret}` },
      { domains: [`bad ${secret}`] },
      { domains: Array.from({ length: 33 }, (_, index) => `d${index}`) },
      { wake: { period: '10m' } },
      { wake: { period: '8d' } },
      { wake: { period: '6h', prompt: '' } },
      { wake: { period: '6h', extra: secret } as never },
      { timezone: `Not/${secret}` },
    ]) {
      let message = '';
      try {
        editEntry(CATALOG, 'rhea', edit);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, JSON.stringify(edit)).not.toBe('');
      expect(message).not.toContain(secret);
    }
  });

  it('refuses keys that are not settings, so role, persona and secrets cannot be reached', () => {
    for (const edit of [{ persona: 'agents/other' }, { env: { A: 'b' } }, { integration: null }, { role: 'x' }]) {
      expect(() => editEntry(CATALOG, 'rhea', edit as never)).toThrow('can only change');
    }
  });

  it('refuses a file that does not parse or already breaks the profile contract', () => {
    expect(() => editEntry('profiles: [', 'rhea', { preset: 'writer' })).toThrow('not valid YAML');
    expect(() =>
      editEntry('profiles:\n  entries:\n    rhea:\n      persona: agents/rhea\n  surprise: 1\n', 'rhea', {
        preset: 'writer',
      }),
    ).toThrow('unsupported');
    expect(() => editEntry('', 'rhea', { preset: 'writer' })).toThrow('profiles mapping');
  });

  it('refuses an entry written as an alias instead of guessing', () => {
    const text = 'profiles:\n  entries:\n    base: &base\n      persona: agents/rhea\n    rhea: *base\n';
    expect(() => editEntry(text, 'rhea', { preset: 'writer' })).toThrow('not an explicit entry');
  });
});

describe('editProfileSidecarText', () => {
  it('preserves legacy identity and unrelated fields for a repository routine review', () => {
    const text = 'version: 1\npreset: copilot # keep\n';
    const routines = [{ id: 'triage', objective: 'Check the board', checks: ['Cite ticket IDs'] }];
    const input = { name: 'rhea', text, preserveIdentity: true };
    const added = editProfileSidecarText({ ...input, edit: { routines } })!;
    expect(added.startsWith(text)).toBe(true);
    expect(parseProfileSidecar('rhea', added).id).toBeUndefined();
    expect(editProfileSidecarText({ ...input, text: added, edit: { routines: null } })).toBe(text);
    expect(() => editProfileSidecarText({ ...input, edit: { preset: 'other' } })).toThrow();
  });
  it('creates a version 2 sidecar with an immutable ULID id when the profile has none', () => {
    // Act
    const output = editProfileSidecarText({ name: 'rhea', edit: { preset: 'copilot', wake: { period: '6h' } } })!;

    // Assert
    expect(output.startsWith('version: 2\n')).toBe(true);
    const parsed = parseProfileSidecar('rhea', output);
    expect(isProfileId(parsed.id)).toBe(true);
    expect(parsed).toMatchObject({ preset: 'copilot', wake: { periodMs: 21_600_000 } });
  });

  it('upgrades a v1 sidecar to v2 with an id on first write and preserves id across subsequent edits and renames', () => {
    const fixedId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const v1 = 'version: 1\npreset: copilot\n';

    const first = editProfileSidecarText({
      text: v1,
      name: 'rhea',
      edit: { roles: ['writer', 'narrator'], content: { gender: 'female', channels: ['blog'], videoVoice: 'aria' } },
      generateId: () => fixedId,
    })!;
    expect(parseProfileSidecar('rhea', first)).toMatchObject({
      id: fixedId,
      preset: 'copilot',
      roles: ['writer', 'narrator'],
      content: { gender: 'female', channels: ['blog'], videoVoice: 'aria' },
    });

    // Rename profile to 'rhea-v2' and pass a different generator: id must remain immutable
    const renamed = editProfileSidecarText({
      text: first,
      name: 'rhea-v2',
      edit: { content: { videoVoice: 'nova', gender: null }, roles: ['publisher'] },
      generateId: () => '01ARZ3NDEKTSV4RRFFQ69G5FAW',
    })!;
    const parsedRenamed = parseProfileSidecar('rhea-v2', renamed);
    expect(parsedRenamed.id).toBe(fixedId);
    expect(parsedRenamed.roles).toEqual(['publisher']);
    expect(parsedRenamed.content).toEqual({ channels: ['blog'], videoVoice: 'nova' });
  });

  it('keeps env, integration, secrets and comments of an existing sidecar', () => {
    // Arrange
    const text = `# synced by unsendbox
version: 1
env:
  BRAND: receiptnote # brand
integration:
  provider: unsendbox
  organizationId: org-a
  mailboxId: mailbox-a
  credentialRef: local-auth
  secrets: {}
domains: [development]
`;

    // Act
    const output = editProfileSidecarText({
      text,
      name: 'ada',
      edit: { domains: ['design'], timezone: 'Asia/Tokyo' },
    })!;

    // Assert
    expect(output).toContain('# synced by unsendbox');
    expect(output).toContain('BRAND: receiptnote # brand');
    const parsed = parseProfileSidecar('ada', output);
    expect(isProfileId(parsed.id)).toBe(true);
    expect(parsed.domains).toEqual(['design']);
    expect(parsed.timezone).toBe('Asia/Tokyo');
    expect(parsed.env).toEqual({ BRAND: 'receiptnote' });
    expect(parsed.integration).toEqual(parseProfileSidecar('ada', text).integration);
  });

  it('does not create a file for an edit that changes nothing', () => {
    expect(editProfileSidecarText({ name: 'rhea', edit: {} })).toBeUndefined();
    expect(editProfileSidecarText({ name: 'rhea', edit: { preset: null, wake: null } })).toBeUndefined();
    expect(
      editProfileSidecarText({ text: 'version: 1\npreset: copilot\n', name: 'rhea', edit: { preset: 'copilot' } }),
    ).toBeUndefined();
  });

  it('never rewrites a sidecar that does not parse', () => {
    for (const text of ['', 'preset: copilot\n', 'version: 3\n', 'version: 1\nsurprise: true\n', 'version: [']) {
      expect(() => editProfileSidecarText({ text, name: 'rhea', edit: { preset: 'writer' } }), text).toThrow();
    }
  });

  it('refuses invalid values and non-settings keys including id and external', () => {
    expect(() => editProfileSidecarText({ name: 'rhea', edit: { wake: { period: '5m' } } })).toThrow('wake.period');
    expect(() => editProfileSidecarText({ name: 'rhea', edit: { env: {} } as never })).toThrow('can only change');
    expect(() => editProfileSidecarText({ name: 'rhea', edit: { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV' } as never })).toThrow(
      'can only change',
    );
    expect(() => editProfileSidecarText({ name: 'rhea', edit: { external: {} } as never })).toThrow('can only change');
  });
});

describe('editProfileExternalText', () => {
  it('writes and removes external provider links while keeping id immutable and rejecting sync state keys', () => {
    const fixedId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const created = editProfileExternalText({
      name: 'rhea',
      generateId: () => fixedId,
      external: {
        agiflow: {
          externalId: 'mem_123',
          organizationId: 'org_456',
          url: 'https://app.agiflow.io/members/mem_123',
          linkedAt: '2026-04-01T00:00:00Z',
        },
      },
    })!;
    expect(parseProfileSidecar('rhea', created)).toMatchObject({
      id: fixedId,
      external: {
        agiflow: {
          externalId: 'mem_123',
          organizationId: 'org_456',
          url: 'https://app.agiflow.io/members/mem_123',
          linkedAt: '2026-04-01T00:00:00Z',
        },
      },
    });

    // No-op returns undefined
    expect(
      editProfileExternalText({
        text: created,
        name: 'rhea',
        external: {
          agiflow: {
            externalId: 'mem_123',
            organizationId: 'org_456',
            url: 'https://app.agiflow.io/members/mem_123',
            linkedAt: '2026-04-01T00:00:00Z',
          },
        },
      }),
    ).toBeUndefined();

    // Removing the only provider deletes external while preserving id
    const cleared = editProfileExternalText({
      text: created,
      name: 'rhea',
      external: { agiflow: null },
    })!;
    const parsedCleared = parseProfileSidecar('rhea', cleared);
    expect(parsedCleared.id).toBe(fixedId);
    expect(parsedCleared.external).toBeUndefined();

    // Rejects volatile sync state keys or credentialed URLs
    expect(() =>
      editProfileExternalText({
        name: 'rhea',
        external: {
          agiflow: {
            externalId: 'mem_123',
            linkedAt: '2026-04-01T00:00:00Z',
            remoteRevision: 'rev-1',
          } as never,
        },
      }),
    ).toThrow('may only set externalId, organizationId, url and linkedAt');

    expect(() =>
      editProfileExternalText({
        name: 'rhea',
        external: {
          agiflow: {
            externalId: 'mem_123',
            url: 'https://user:secret@app.agiflow.io/members/mem_123',
            linkedAt: '2026-04-01T00:00:00Z',
          },
        },
      }),
    ).toThrow('without credentials');
  });
});

describe('editDefaultProfileText', () => {
  const edit = (text: string | undefined, profile: string | null) =>
    editDefaultProfileText({ text, filePath: FILE, baseDirectory: BASE, profile }, path);
  const layer = (text: string) =>
    parseProfileLayer(path, { filePath: FILE, baseDirectory: BASE, document: parseYaml(text) });

  it('creates the catalog form for a missing file', () => {
    // Act
    const output = edit(undefined, 'rhea')!;

    // Assert
    expect(layer(output)).toMatchObject({ defaultProfile: 'rhea', roots: [], entries: {} });
  });

  it('keeps the comment of a file that only has comments', () => {
    expect(edit('# my profiles\n', 'rhea')).toContain('# my profiles');
  });

  it('replaces the default of a catalog and keeps the rest', () => {
    // Act
    const output = edit(CATALOG.replace('defaultProfile: rhea', 'defaultProfile: rhea # mine'), 'writer')!;

    // Assert
    expect(layer(output).defaultProfile).toBe('writer');
    expect(output).toContain('defaultProfile: writer # mine');
    expect(output).toContain('# Personal profiles');
    expect(entry(output, 'rhea')).toEqual(entry(CATALOG, 'rhea'));
  });

  it('adds a default to a catalog that has none', () => {
    // Arrange
    const text = 'profiles:\n  roots: [agents]\n';

    // Act / Assert
    expect(layer(edit(text, 'rhea')!)).toMatchObject({ defaultProfile: 'rhea' });
  });

  it('moves a flat-form file under entries so the default can be declared', () => {
    // Act
    const output = edit(FLAT, 'writer')!;

    // Assert
    const result = layer(output);
    expect(result.defaultProfile).toBe('writer');
    expect(Object.keys(result.entries)).toEqual(['rhea', 'writer']);
    expect(entry(output, 'rhea')).toEqual({ persona: 'agents/rhea', preset: 'copilot' });
  });

  it('declares a default in an empty profiles mapping', () => {
    expect(layer(edit('profiles: {}\n', 'rhea')!).defaultProfile).toBe('rhea');
  });

  it('clears the default and leaves the rest of the file', () => {
    // Act
    const output = edit(CATALOG, null)!;

    // Assert
    expect(layer(output).defaultProfile).toBeUndefined();
    expect(output).not.toContain('defaultProfile');
    expect(Object.keys(layer(output).entries)).toEqual(['rhea', 'writer']);
    expect(output).toContain('# Personal profiles');
  });

  it('has nothing to do when the file already says what was asked', () => {
    expect(edit(CATALOG, 'rhea')).toBeUndefined();
    expect(edit(undefined, null)).toBeUndefined();
    expect(edit('# only comments\n', null)).toBeUndefined();
    expect(edit('profiles:\n  roots: [agents]\n', null)).toBeUndefined();
    expect(edit(FLAT, null)).toBeUndefined();
  });

  it('writes a name that looks like another YAML type as a string', () => {
    expect(layer(edit(CATALOG, '123')!).defaultProfile).toBe('123');
    expect(layer(edit(CATALOG, 'true')!).defaultProfile).toBe('true');
  });

  it('accepts a name no file declares, since a plugin source may still deliver it', () => {
    expect(layer(edit(CATALOG, 'inbox-helper')!).defaultProfile).toBe('inbox-helper');
  });

  it('refuses a name that is not one short line, and a file that does not parse', () => {
    for (const bad of ['', '   ', 'a'.repeat(129), 'two\nlines', 'tab\there']) {
      expect(() => edit(CATALOG, bad), JSON.stringify(bad)).toThrow('default profile');
    }
    expect(() => edit('profiles: [', 'rhea')).toThrow('not valid YAML');
    expect(() => edit('profiles:\n  roots: 5\n', 'rhea')).toThrow('must be an array');
  });
});
