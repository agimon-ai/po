import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { Check } from 'typebox/value';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PROFILE_ACTIVITY_SERVICE } from '../../src/constants/profileActivity';
import { PROFILE_ADMIN_SERVICE } from '../../src/constants/profileManagement';
import { PROFILE_MEMORY_STORE_SERVICE } from '../../src/constants/profileMemory';
import { PROFILE_SCRIPT_STORE_SERVICE } from '../../src/constants/profileScripts';
import { PROFILE_SOURCES_SERVICE } from '../../src/constants/profileSources';
import homeRoute from '../../src/extensions/(backend)/api/profile/route.server';
import workspaceRoute from '../../src/extensions/workspaces/(backend)/api/profile/route.server';
import { apiContracts } from '../../src/schemas/apiContracts';
import { createPersonProfile, PERSON_PROFILE_SERVICE } from '../../src/services/personProfile';
import type { PersonProfileService, PersonProfile } from '../../src/services/personProfile/type';
import { createProfileActivity } from '../../src/services/profileActivity';
import type { ProfileActivity } from '../../src/services/profileActivity/type';
import { createProfileAdmin } from '../../src/services/profileAdmin';
import type { ProfileMemoryStore } from '../../src/services/profileMemoryStore/type';
import { createProfileScriptStore } from '../../src/services/profileScriptStore';
import { createProfileSources } from '../../src/services/profileSources';
import type { ProfileSources } from '../../src/services/profileSources/type';
import { buildHostLevelRoute, testHost, TestScope } from '../support/routeHarness';
import { fixture as memoryFixture } from './services/profileMemoryTestSupport';

const testPath = createNodePlatform().path;
const testInvocation: typeof PoInvocation.Service = {
  runExit: (program, options) => Effect.runPromiseExit(program, options),
};

const SECRET = 'management-secret-SENTINEL';
const roots: string[] = [];

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

beforeEach(() => {
  // The loaders read Po's home from the process; an inherited PO_HOME would move every fixture.
  vi.stubEnv('PO_HOME', '');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function write(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

interface Layout {
  root: string;
  home: string;
  repo: string;
}

function layout(): Layout {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-profile-management-')));
  roots.push(root);
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  return { root, home, repo };
}

const PROFILE_YAML = `version: 1
timezone: Australia/Sydney
preset: copilot
domains: [development]
wake:
  period: 6h
  prompt: Check in on open work
env:
  ZED_KEY: ${SECRET}
  API_TOKEN: ${SECRET}
`;

const INTEGRATION = `      integration:
        provider: unsendbox
        organizationId: org-${SECRET}
        mailboxId: mailbox-${SECRET}
        credentialRef: ref-${SECRET}
        secrets:
          PASSWORD:
            credentialId: cred-${SECRET}
            field: password
            allowedOrigins: [https://login.example.com]
      secrets:
        VAULT_LOGIN:
          vault: { namespace: logins, key: example, field: password }
          purposes: [browser]
          allowedOrigins: [https://login.example.com]
`;

/** Personal: rhea (discovered, sidecar), ada (discovered, bare), explicit (listed with env and bindings). */
function personal({ home }: Layout): { profilesYaml: string } {
  const agents = path.join(home, '.po', 'agents');
  write(
    path.join(agents, 'rhea', 'profile.md'),
    '---\nname: Rhea\nrole: Systems architect\nvoice:\n  voice: Karen\n  rate: 175\n---\nRhea body.',
  );
  write(path.join(agents, 'rhea', 'SOUL.md'), 'Keep the work small and verified.');
  write(path.join(agents, 'rhea', 'profile.yaml'), PROFILE_YAML);
  write(path.join(agents, 'ada', 'SOUL.md'), 'Ada edits.');
  write(path.join(agents, 'listed', 'AGENTS.md'), 'Listed agents text.');
  const profilesYaml = `profiles:
  roots: [agents]
  entries:
    listed:
      persona: agents/listed
      preset: minimal
      env:
        LISTED_KEY: ${SECRET}
${INTEGRATION}  defaultProfile: rhea
`;
  write(path.join(home, '.po', 'profiles.yaml'), profilesYaml);
  return { profilesYaml };
}

function repository({ repo }: Layout): void {
  write(path.join(repo, 'agents', 'writer', 'SOUL.md'), 'Writer writes.');
  write(path.join(repo, 'agents', 'ada', 'SOUL.md'), 'Repository Ada.');
  write(
    path.join(repo, '.po', 'profiles.yaml'),
    'profiles:\n  entries:\n    writer:\n      persona: agents/writer\n    ada:\n      persona: agents/ada\n  defaultProfile: writer\n',
  );
}

async function start(
  where: Layout,
  scope: 'host' | 'workspace',
  configure?: (sources: ProfileSources) => void,
  overrides: Partial<PoApiContext> = {},
  persons?: PersonProfileService,
  memory?: ProfileMemoryStore,
  activity?: ProfileActivity,
  files: FileSystem = createNodePlatform().env(where.root),
) {
  const context = new TestScope(scope);
  if (persons) context.provide(PERSON_PROFILE_SERVICE, persons);
  if (memory) context.provide(PROFILE_MEMORY_STORE_SERVICE, memory);
  if (activity) context.provide(PROFILE_ACTIVITY_SERVICE, activity);
  const sources = createProfileSources(testInvocation);
  context.provide(PROFILE_SOURCES_SERVICE, sources);
  configure?.(sources);
  const scripts = createProfileScriptStore({
    path: testPath,
    fs: files,
    directory: path.join(where.home, 'profile-scripts'),
    context: BACKGROUND_CONTEXT,
  });
  context.provide(PROFILE_SCRIPT_STORE_SERVICE, scripts);
  const homeDirectory = 'homeDirectory' in overrides ? overrides.homeDirectory : where.home;
  if (homeDirectory)
    context.provide(
      PROFILE_ADMIN_SERVICE,
      createProfileAdmin({
        path: testPath,
        fs: files,
        homeDirectory,
        environment: overrides.environment ?? {},
        context: BACKGROUND_CONTEXT,
        signal: new AbortController().signal,
        invocation: testInvocation,
        sources: () => sources,
        activity: () => activity,
        calendar: () => undefined,
        memory: () => memory,
        scripts: () => scripts,
      }),
    );
  const selected = scope === 'host' ? homeRoute : workspaceRoute;
  const api = await buildHostLevelRoute(selected, {
    scope: context,
    fs: files,
    host: testHost(scope, { environment: overrides.environment ?? {} }),
  });
  return api.start({
    scope,
    workspaceId: 'ws-1',
    workspaceRoot: where.repo,
    homeDirectory: where.home,
    ...overrides,
  } as PoApiContext);
}

interface Summary {
  name: string;
  isDefault: boolean;
  editableSections: string[];
}
interface CatalogBody {
  profiles: Summary[];
  default: { name: string; from: string; available: boolean } | null;
  readiness: string;
}
interface DetailBody extends Summary {
  persona: { file: string; text: string; truncated: boolean }[];
  revisions: Record<string, string>;
  preset?: string;
  envKeys: string[];
}
const readCatalog = async (response: Response) => (await response.json()) as CatalogBody;
const readDetail = async (response: Response) => (await response.json()) as DetailBody;

const get = (pathname: string, method = 'GET') => new Request(`http://localhost${pathname}`, { method });
const contract = (id: string) => apiContracts.http.find((operation) => operation.id === id)!;
const check = (id: string, body: unknown, status = '200') => Check(contract(id).responses[status]!.schema!, body);

const inbox = (extra: Record<string, unknown> = {}) => ({
  name: 'inbox',
  source: 'test:inbox',
  contact: 'inbox@example.com',
  files: { 'SOUL.md': 'Inbox helper persona.' },
  env: { INBOX_KEY: SECRET },
  ...extra,
});

describe('management catalog', () => {
  it.each(['host', 'workspace'] as const)('uses only the %s mount’s admitted Po home', async (scope) => {
    const where = layout();
    const admitted = path.join(where.root, 'admitted-po');
    const ambient = path.join(where.root, 'other-po');
    write(path.join(admitted, 'profiles.yaml'), 'profiles:\n  roots: [agents]\n');
    write(path.join(admitted, 'agents/ada/SOUL.md'), 'Admitted persona.');
    write(path.join(ambient, 'profiles.yaml'), 'profiles:\n  roots: [agents]\n');
    write(path.join(ambient, 'agents/other/SOUL.md'), 'Other persona.');
    vi.stubEnv('PO_HOME', ambient);
    const handler = await start(where, scope, undefined, { environment: { PO_HOME: admitted } });
    expect((await readCatalog(await handler.fetch(get('/management')))).profiles.map(({ name }) => name)).toEqual([
      'ada',
    ]);
    handler.close();
  });

  it('lists host profiles with origin, kind, default and editable sections, and matches its contract', async () => {
    const where = layout();
    const { profilesYaml } = personal(where);
    const handler = await start(where, 'host', (sources) =>
      sources.register('mail', { list: () => [inbox()], ready: async () => undefined }),
    );

    const response = await handler.fetch(get('/management'));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({
      profiles: [
        {
          name: 'ada',
          origin: 'personal',
          sourceId: 'files',
          kind: 'discovered',
          isDefault: false,
          editableSections: ['identity', 'persona', 'playbook', 'settings'],
        },
        {
          name: 'inbox',
          identity: { contact: 'inbox@example.com' },
          origin: 'plugin',
          sourceId: 'mail',
          kind: 'contributed',
          isDefault: false,
          editableSections: [],
          readOnlyReason: 'plugin',
        },
        {
          name: 'listed',
          origin: 'personal',
          sourceId: 'files',
          kind: 'explicit',
          isDefault: false,
          editableSections: ['identity', 'playbook', 'settings'],
        },
        {
          name: 'rhea',
          identity: { name: 'Rhea', role: 'Systems architect' },
          origin: 'personal',
          sourceId: 'files',
          kind: 'discovered',
          isDefault: true,
          editableSections: ['identity', 'persona', 'playbook', 'settings'],
        },
      ],
      default: { name: 'rhea', from: 'personal', available: true },
      defaultRevision: sha256(profilesYaml),
      readiness: 'ready',
    });
    expect(check('profile.homeManagement', body)).toBe(true);
    handler.close();
  });

  it('answers the absent sentinel for the default revision before any profiles.yaml exists', async () => {
    const where = layout();
    const handler = await start(where, 'host');

    const body = await readCatalog(await handler.fetch(get('/management')));

    expect(body).toEqual({ profiles: [], default: null, defaultRevision: 'absent', readiness: 'ready' });
    handler.close();
  });

  it('never carries environment values, bindings, secrets, paths or persona text in a catalog', async () => {
    const where = layout();
    personal(where);
    const handler = await start(where, 'host', (sources) =>
      sources.register('mail', { list: () => [inbox()], ready: async () => undefined }),
    );

    const text = await (await handler.fetch(get('/management'))).text();

    for (const leaked of [
      SECRET,
      'ZED_KEY',
      'API_TOKEN',
      'PASSWORD',
      'VAULT_LOGIN',
      'unsendbox',
      'login.example.com',
      'credentialRef',
      'Keep the work small',
      'Inbox helper persona',
      where.root,
      'profiles.yaml',
    ]) {
      expect(text).not.toContain(leaked);
    }
    handler.close();
  });

  it('marks repository profiles read-only and keeps personal ones editable in a workspace catalog', async () => {
    const where = layout();
    personal(where);
    repository(where);
    const handler = await start(where, 'workspace');

    const response = await handler.fetch(get('/management'));
    const body = await readCatalog(response);

    expect(response.status).toBe(200);
    const byName = Object.fromEntries(body.profiles.map((profile) => [profile.name, profile]));
    // A repository definition replaces a personal one of the same name entirely.
    expect(byName.ada).toMatchObject({
      origin: 'repository',
      kind: 'explicit',
      editableSections: [],
      readOnlyReason: 'repository',
    });
    expect(byName.writer).toMatchObject({ origin: 'repository', isDefault: true, readOnlyReason: 'repository' });
    expect(byName.rhea).toMatchObject({
      origin: 'personal',
      editableSections: ['identity', 'persona', 'playbook', 'settings'],
    });
    expect(body.default).toEqual({ name: 'writer', from: 'repository', available: true });
    expect(body).not.toHaveProperty('defaultRevision');
    expect(check('profile.workspaceManagement', body)).toBe(true);
    handler.close();
  });

  it('applies a source default in a workspace only when no file declares one', async () => {
    const where = layout();
    write(path.join(where.home, '.po', 'agents', 'rhea', 'SOUL.md'), 'Rhea.');
    write(path.join(where.home, '.po', 'profiles.yaml'), 'profiles:\n  roots: [agents]\n');
    const defaultProfile = vi.fn(() => 'inbox');
    const handler = await start(where, 'workspace', (sources) =>
      sources.register('mail', { list: () => [inbox()], ready: async () => undefined, defaultProfile }),
    );

    const body = await readCatalog(await handler.fetch(get('/management')));

    expect(body.default).toEqual({ name: 'inbox', from: 'plugin', available: true });
    expect(body.profiles.find(({ name }) => name === 'inbox')?.isDefault).toBe(true);
    expect(defaultProfile).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'ws-1' }, expect.any(AbortSignal));
    handler.close();
  });

  it('asks for the source default in startup order and waits once for that profile to appear', async () => {
    const where = layout();
    let issued = false;
    let published = false;
    const ready = vi.fn(async () => {
      published = issued;
    });
    const handler = await start(where, 'workspace', (sources) =>
      sources.register('mail', {
        list: () => (published ? [inbox()] : []),
        ready,
        defaultProfile: () => {
          issued = true;
          return 'inbox';
        },
      }),
    );

    const body = await readCatalog(await handler.fetch(get('/management')));
    expect(body.default).toEqual({ name: 'inbox', from: 'plugin', available: true });
    expect(body.profiles).toMatchObject([{ name: 'inbox', isDefault: true }]);
    expect(ready).toHaveBeenCalledTimes(1);
    handler.close();
  });

  it('retains an unavailable plugin default and the profiles that loaded', async () => {
    const where = layout();
    write(path.join(where.home, '.po', 'agents', 'rhea', 'SOUL.md'), 'Rhea.');
    write(path.join(where.home, '.po', 'profiles.yaml'), 'profiles:\n  roots: [agents]\n');
    const handler = await start(where, 'workspace', (sources) =>
      sources.register('mail', {
        list: () => [],
        ready: async () => {
          throw new Error(SECRET);
        },
        defaultProfile: () => 'inbox',
      }),
    );

    const body = await readCatalog(await handler.fetch(get('/management')));
    expect(body.readiness).toBe('unavailable');
    expect(body.default).toEqual({ name: 'inbox', from: 'plugin', available: false });
    expect(body.profiles).toMatchObject([{ name: 'rhea', isDefault: false }]);
    handler.close();
  });
  it('lets a file default win and never asks a source for a default of its own', async () => {
    const where = layout();
    personal(where);
    const defaultProfile = vi.fn(() => 'inbox');
    const handler = await start(where, 'workspace', (sources) =>
      sources.register('mail', { list: () => [inbox()], ready: async () => undefined, defaultProfile }),
    );

    const body = await readCatalog(await handler.fetch(get('/management')));

    expect(body.default).toEqual({ name: 'rhea', from: 'personal', available: true });
    expect(defaultProfile).not.toHaveBeenCalled();
    handler.close();
  });

  it('does not ask sources for a default on the host, which has no workspace', async () => {
    const where = layout();
    const defaultProfile = vi.fn(() => 'inbox');
    const handler = await start(where, 'host', (sources) =>
      sources.register('mail', { list: () => [inbox()], ready: async () => undefined, defaultProfile }),
    );

    const body = await readCatalog(await handler.fetch(get('/management')));

    expect(body.default).toBeNull();
    expect(defaultProfile).not.toHaveBeenCalled();
    handler.close();
  });

  it('keeps a declared default that nothing lists, with no fallback to another profile', async () => {
    const where = layout();
    write(path.join(where.home, '.po', 'agents', 'rhea', 'SOUL.md'), 'Rhea.');
    write(path.join(where.home, '.po', 'profiles.yaml'), 'profiles:\n  roots: [agents]\n  defaultProfile: mailbox\n');
    const handler = await start(where, 'workspace', (sources) =>
      sources.register('mail', { list: () => [], ready: async () => undefined, defaultProfile: () => 'rhea' }),
    );

    const body = await readCatalog(await handler.fetch(get('/management')));

    expect(body.default).toEqual({ name: 'mailbox', from: 'personal', available: false });
    expect(body.profiles.every(({ isDefault }: { isDefault: boolean }) => !isDefault)).toBe(true);
    handler.close();
  });

  it('answers unavailable with the profiles that exist when a source fails, never leaking its error', async () => {
    const where = layout();
    personal(where);
    const handler = await start(where, 'host', (sources) =>
      sources.register('mail', {
        list: () => [inbox()],
        ready: async () => {
          throw new Error(SECRET);
        },
      }),
    );

    const text = await (await handler.fetch(get('/management'))).text();

    expect(JSON.parse(text).readiness).toBe('unavailable');
    expect(JSON.parse(text).profiles.map(({ name }: { name: string }) => name)).toContain('rhea');
    expect(text).not.toContain(SECRET);
    handler.close();
  });

  it('does not offer persona editing for a SOUL.md longer than the size cap', async () => {
    const where = layout();
    write(path.join(where.home, '.po', 'agents', 'long', 'SOUL.md'), 'x'.repeat(16 * 1024 + 1));
    write(path.join(where.home, '.po', 'profiles.yaml'), 'profiles:\n  roots: [agents]\n');
    const handler = await start(where, 'host');

    const catalog = await readCatalog(await handler.fetch(get('/management')));
    const detail = await readDetail(await handler.fetch(get('/management/profile?name=long')));

    expect(catalog.profiles[0].editableSections).toEqual(['identity', 'playbook', 'settings']);
    expect(detail.revisions).not.toHaveProperty('persona');
    expect(detail.persona).toEqual([{ file: 'SOUL.md', text: 'x'.repeat(16 * 1024), truncated: true }]);
    handler.close();
  });

  it('is host and workspace owner contracts', () => {
    expect(contract('profile.homeManagement')).toMatchObject({
      scope: 'host',
      basePath: 'profile',
      path: '/management',
      method: 'GET',
      authentication: 'owner',
    });
    expect(contract('profile.workspaceManagement')).toMatchObject({ scope: 'workspace', path: '/management' });
    for (const id of ['profile.homeManagementProfile', 'profile.workspaceManagementProfile']) {
      expect(contract(id)).toMatchObject({
        path: '/management/profile',
        method: 'GET',
        authentication: 'owner',
        parameters: [{ name: 'name', in: 'query', required: true }],
      });
    }
  });
});

describe('management profile detail', () => {
  it('reads one personal profile with normalized settings and a revision per editable section', async () => {
    const where = layout();
    const { profilesYaml } = personal(where);
    const handler = await start(where, 'host');

    const response = await handler.fetch(get('/management/profile?name=rhea'));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({
      name: 'rhea',
      identity: { name: 'Rhea', role: 'Systems architect' },
      origin: 'personal',
      sourceId: 'files',
      kind: 'discovered',
      isDefault: true,
      editableSections: ['identity', 'persona', 'playbook', 'settings'],
      voice: { voice: 'Karen', rate: 175 },
      timezone: 'Australia/Sydney',
      preset: 'copilot',
      domains: ['development'],
      wake: { periodMs: 21_600_000, period: '6h', prompt: 'Check in on open work' },
      envKeys: ['API_TOKEN', 'ZED_KEY'],
      persona: [
        { file: 'profile.md', text: 'Rhea body.', truncated: false },
        { file: 'SOUL.md', text: 'Keep the work small and verified.', truncated: false },
      ],
      revisions: {
        identity: sha256(
          '---\nname: Rhea\nrole: Systems architect\nvoice:\n  voice: Karen\n  rate: 175\n---\nRhea body.',
        ),
        persona: sha256('Keep the work small and verified.'),
        playbook: 'absent',
        settings: sha256(PROFILE_YAML),
      },
    });
    expect(check('profile.homeManagementProfile', body)).toBe(true);
    expect(profilesYaml).toContain('defaultProfile: rhea');
    handler.close();
  });

  it('revises an explicit profile by the profiles.yaml that declares it, and a bare one by the absent sidecar', async () => {
    const where = layout();
    const { profilesYaml } = personal(where);
    const handler = await start(where, 'host');

    const listed = await readDetail(await handler.fetch(get('/management/profile?name=listed')));
    const ada = await readDetail(await handler.fetch(get('/management/profile?name=ada')));

    expect(listed.editableSections).toEqual(['identity', 'playbook', 'settings']);
    expect(listed.revisions).toEqual({
      identity: 'absent',
      playbook: sha256('Listed agents text.'),
      settings: sha256(profilesYaml),
    });
    expect(listed.preset).toBe('minimal');
    expect(listed.envKeys).toEqual(['LISTED_KEY']);
    expect(ada.revisions).toEqual({
      identity: 'absent',
      persona: sha256('Ada edits.'),
      playbook: 'absent',
      settings: 'absent',
    });
    handler.close();
  });

  it('never carries environment values, bindings, secrets or paths in a detail', async () => {
    const where = layout();
    personal(where);
    const handler = await start(where, 'host', (sources) =>
      sources.register('mail', { list: () => [inbox()], ready: async () => undefined }),
    );

    for (const name of ['rhea', 'listed', 'inbox']) {
      const text = await (await handler.fetch(get(`/management/profile?name=${name}`))).text();
      for (const leaked of [
        SECRET,
        'PASSWORD',
        'VAULT_LOGIN',
        'unsendbox',
        'login.example.com',
        'credentialRef',
        'integration',
        '[PERSONA]',
        where.root,
        'declaringFile',
        'personaRoot',
      ]) {
        expect(text, `${name} leaked ${leaked}`).not.toContain(leaked);
      }
    }
    handler.close();
  });

  it('shows a repository profile read-only and without revisions, but with its persona text', async () => {
    const where = layout();
    repository(where);
    const handler = await start(where, 'workspace');

    const body = await readDetail(await handler.fetch(get('/management/profile?name=writer')));

    expect(body).toMatchObject({
      origin: 'repository',
      kind: 'explicit',
      editableSections: [],
      readOnlyReason: 'repository',
      persona: [{ file: 'SOUL.md', text: 'Writer writes.', truncated: false }],
      revisions: {},
    });
    expect(check('profile.workspaceManagementProfile', body)).toBe(true);
    handler.close();
  });

  it('shows a plugin persona under a fixed label without the line that names its source', async () => {
    const where = layout();
    const handler = await start(where, 'workspace', (sources) =>
      sources.register('mail', { list: () => [inbox()], ready: async () => undefined }),
    );

    const body = await readDetail(await handler.fetch(get('/management/profile?name=inbox')));

    expect(body).toMatchObject({
      origin: 'plugin',
      sourceId: 'mail',
      kind: 'contributed',
      identity: { contact: 'inbox@example.com' },
      editableSections: [],
      readOnlyReason: 'plugin',
      envKeys: ['INBOX_KEY'],
      persona: [{ file: 'Plugin persona', text: 'Inbox helper persona.', truncated: false }],
      revisions: {},
    });
    expect(JSON.stringify(body)).not.toContain('test:inbox');
    handler.close();
  });

  it('cuts a plugin persona at the size cap', async () => {
    const where = layout();
    const handler = await start(where, 'workspace', (sources) =>
      sources.register('mail', {
        list: () => [inbox({ files: { 'SOUL.md': 'p'.repeat(16 * 1024 + 50) } })],
        ready: async () => undefined,
      }),
    );

    const body = await readDetail(await handler.fetch(get('/management/profile?name=inbox')));

    expect(body.persona).toEqual([{ file: 'Plugin persona', text: 'p'.repeat(16 * 1024), truncated: true }]);
    handler.close();
  });

  it('rejects a missing, empty, repeated or oversized name without echoing it, and answers 404 for an unknown one', async () => {
    const where = layout();
    personal(where);
    const handler = await start(where, 'host');

    for (const query of ['', '?name=', '?name=a&name=b', `?name=${'a'.repeat(201)}`]) {
      const response = await handler.fetch(get(`/management/profile${query}`));
      expect(response.status, query).toBe(400);
      expect(await response.json()).toEqual({ error: 'Invalid profile name' });
    }
    const unknown = await handler.fetch(get(`/management/profile?name=ghost-${SECRET}`));
    expect(unknown.status).toBe(404);
    const text = await unknown.text();
    expect(JSON.parse(text)).toEqual({ error: 'Unknown profile' });
    expect(text).not.toContain(SECRET);
    handler.close();
  });

  it('rejects other methods, answers a mount without a workspace, and sanitizes configuration failures', async () => {
    const where = layout();
    const handler = await start(where, 'host');
    const post = await handler.fetch(get('/management', 'POST'));
    expect(post.status).toBe(405);
    expect(post.headers.get('Allow')).toBe('GET');
    expect((await handler.fetch(get('/management/profile?name=x', 'PATCH'))).status).toBe(405);
    handler.close();

    const unmounted = await start(where, 'workspace', undefined, { workspaceRoot: undefined });
    expect((await unmounted.fetch(get('/management'))).status).toBe(404);
    unmounted.close();

    const missingHome = await start(where, 'host', undefined, { homeDirectory: undefined });
    expect((await missingHome.fetch(get('/management'))).status).toBe(503);
    missingHome.close();

    write(path.join(where.home, '.po', 'profiles.yaml'), `profiles: [${SECRET}`);
    const broken = await start(where, 'host');
    const response = await broken.fetch(get('/management'));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Profile configuration is unavailable' });
    broken.close();
  });

  it('stops waiting for sources when the request is cancelled', async () => {
    const where = layout();
    const handler = await start(where, 'host', (sources) =>
      sources.register('mail', { list: () => [], ready: () => new Promise<void>(() => undefined) }),
    );
    const controller = new AbortController();
    const pending = handler.fetch(new Request('http://localhost/management', { signal: controller.signal }));
    const assertion = expect(pending).rejects.toThrow();

    controller.abort(new Error('cancelled'));

    await assertion;
    handler.close();
  });
});

describe('host management memory', () => {
  it('creates, lists, searches, reads, fences stale edits and forgets entries of a catalog profile only', async () => {
    const { store } = await memoryFixture();
    try {
      const where = layout();
      personal(where);
      const handler = await start(where, 'host', undefined, {}, undefined, store);
      const url = '/management/memory?name=rhea';
      const post = (body: unknown) =>
        handler.fetch(new Request(`http://localhost${url}`, { method: 'POST', body: JSON.stringify(body) }));

      const created = (await (await post({ title: 'PRs', body: 'Concise PR summaries.' })).json()) as {
        id: string;
        revision: number;
      };
      const page = (await (await handler.fetch(get(url))).json()) as { entries: { id: string }[] };
      expect(page.entries.map(({ id }) => id)).toEqual([created.id]);
      const hits = (await (await handler.fetch(get(`${url}&query=concise`))).json()) as { entries: unknown[] };
      expect(hits.entries).toHaveLength(1);
      const entry = (await (await handler.fetch(get(`${url}&id=${created.id}`))).json()) as { body: string };
      expect(entry.body).toBe('Concise PR summaries.');

      const edited = (await (
        await post({ id: created.id, title: 'PRs', body: 'Short PRs.', expectedRevision: created.revision })
      ).json()) as { revision: number };
      expect(
        (await post({ id: created.id, title: 'PRs', body: 'Stale.', expectedRevision: created.revision })).status,
      ).toBe(409);
      expect((await post({ title: '', body: 'x' })).status).toBe(400);
      expect((await handler.fetch(get(`${url}&id=${created.id}`, 'DELETE'))).status).toBe(400);
      expect((await handler.fetch(get(`${url}&id=${created.id}&revision=${created.revision}`, 'DELETE'))).status).toBe(
        409,
      );
      expect((await handler.fetch(get(`${url}&id=${created.id}&revision=${edited.revision}`, 'DELETE'))).status).toBe(
        204,
      );
      expect((await handler.fetch(get(`${url}&id=${created.id}`))).status).toBe(404);

      expect((await handler.fetch(get('/management/memory?name=nobody'))).status).toBe(404);
      expect((await handler.fetch(get(url, 'PUT'))).status).toBe(405);
      handler.close();
    } finally {
      await store.close();
    }
  });
});

describe('host management delete', () => {
  it('deletes a discovered personal profile and its memory, refusing the default, open chats and other kinds', async () => {
    const { store } = await memoryFixture();
    try {
      const where = layout();
      personal(where);
      const activity = createProfileActivity();
      const handler = await start(
        where,
        'host',
        (sources) => sources.register('mail', { list: () => [inbox()], ready: async () => undefined }),
        {},
        undefined,
        store,
        activity,
      );
      const remove = (name: string) => handler.fetch(get(`/management/profile?name=${name}`, 'DELETE'));
      const ada = path.join(where.home, '.po/agents/ada');
      await store.write('ada', { title: 'Note', body: 'Ada remembers.' });
      await store.write('rhea', { title: 'Note', body: 'Rhea remembers.' });

      expect((await remove('rhea')).status).toBe(409); // default
      expect((await remove('listed')).status).toBe(403); // named in profiles.yaml
      expect((await remove('inbox')).status).toBe(403); // plugin
      expect((await remove('ghost')).status).toBe(404);
      activity.set({ sessionId: 'session-1', workspaceId: 'ws-1' }, 'ada');
      expect((await remove('ada')).status).toBe(409);
      expect(fs.existsSync(ada)).toBe(true);
      activity.remove('session-1');

      expect((await remove('ada')).status).toBe(204);
      expect(fs.existsSync(ada)).toBe(false);
      expect(fs.existsSync(path.join(where.home, '.po/agents/rhea'))).toBe(true);
      expect((await store.list('ada')).entries).toEqual([]);
      expect((await store.list('rhea')).entries).toHaveLength(1);
      const names = (await readCatalog(await handler.fetch(get('/management')))).profiles.map(({ name }) => name);
      expect(names).not.toContain('ada');
      handler.close();
    } finally {
      await store.close();
    }
  });
});

describe('host management status', () => {
  it('lists the open chats of one catalog profile, read-only, and refuses bad names', async () => {
    const where = layout();
    personal(where);
    const activity = createProfileActivity();
    const handler = await start(where, 'host', undefined, {}, undefined, undefined, activity);
    const status = (name: string, method = 'GET') => handler.fetch(get(`/management/status?name=${name}`, method));

    expect(await (await status('ada')).json()).toEqual({ sessions: [] });
    activity.set({ sessionId: 'session-1', workspaceId: 'ws-1' }, 'ada');
    activity.set({ sessionId: 'session-2' }, 'rhea');
    // Without Calendar every open chat is a plain chat with no next check-in.
    expect(await (await status('ada')).json()).toEqual({
      sessions: [{ sessionId: 'session-1', workspaceId: 'ws-1', bot: false }],
    });
    expect((await status('ghost')).status).toBe(404);
    expect((await handler.fetch(get('/management/status'))).status).toBe(400);
    expect((await status('ada', 'PUT')).status).toBe(405);
    handler.close();

    const unbound = await start(where, 'host');
    expect((await unbound.fetch(get('/management/status?name=ada'))).status).toBe(503);
    unbound.close();
  });
});

describe('workspace management memory and status', () => {
  it('keeps memory for a repository profile the host catalog does not hold', async () => {
    const { store } = await memoryFixture();
    try {
      const where = layout();
      personal(where);
      repository(where);
      const handler = await start(where, 'workspace', undefined, {}, undefined, store);
      const url = '/management/memory?name=writer';
      const post = (body: unknown) =>
        handler.fetch(new Request(`http://localhost${url}`, { method: 'POST', body: JSON.stringify(body) }));

      const created = (await (await post({ title: 'Tone', body: 'Plain words.' })).json()) as {
        id: string;
        revision: number;
      };
      const page = (await (await handler.fetch(get(url))).json()) as { entries: { id: string }[] };
      expect(page.entries.map(({ id }) => id)).toEqual([created.id]);
      const edited = (await (
        await post({ id: created.id, title: 'Tone', body: 'Short words.', expectedRevision: created.revision })
      ).json()) as { revision: number };
      expect(
        (await post({ id: created.id, title: 'Tone', body: 'Stale.', expectedRevision: created.revision })).status,
      ).toBe(409);
      expect((await handler.fetch(get(`${url}&id=${created.id}&revision=${edited.revision}`, 'DELETE'))).status).toBe(
        204,
      );
      expect((await handler.fetch(get('/management/memory?name=nobody'))).status).toBe(404);
      const refused = await handler.fetch(get(url, 'PUT'));
      expect(refused.status).toBe(405);
      expect(refused.headers.get('Allow')).toBe('GET, POST, DELETE');
      handler.close();

      const host = await start(where, 'host', undefined, {}, undefined, store);
      expect((await host.fetch(get(url))).status).toBe(404);
      host.close();

      const unbound = await start(where, 'workspace');
      expect((await unbound.fetch(get(url))).status).toBe(503);
      unbound.close();
    } finally {
      await store.close();
    }
  });

  it('lists only this workspace’s open chats of a repository profile', async () => {
    const where = layout();
    repository(where);
    const activity = createProfileActivity();
    activity.set({ sessionId: 's1', workspaceId: 'ws-1' }, 'writer');
    activity.set({ sessionId: 's2', workspaceId: 'ws-2' }, 'writer');
    const handler = await start(where, 'workspace', undefined, {}, undefined, undefined, activity);
    const status = (method = 'GET') => handler.fetch(get('/management/status?name=writer', method));

    expect(await (await status()).json()).toEqual({ sessions: [{ sessionId: 's1', workspaceId: 'ws-1', bot: false }] });
    expect((await status('POST')).status).toBe(405);
    handler.close();
  });
});

function put(route: string, body: unknown) {
  return new Request(`http://localhost${route}`, { method: 'PUT', body: JSON.stringify(body) });
}

describe('host management writes', () => {
  it('refuses oversized and unsafe playbooks without writing', async () => {
    const where = layout();
    personal(where);
    const handler = await start(where, 'host');
    const url = '/management/profile?name=rhea';
    const target = path.join(where.home, '.po/agents/rhea/AGENTS.md');
    expect(
      (
        await handler.fetch(
          put(url, { section: 'playbook', revision: 'absent', values: { text: 'x'.repeat(16 * 1024 + 1) } }),
        )
      ).status,
    ).toBe(400);
    write(target, 'x'.repeat(16 * 1024 + 1));
    const detail = await readDetail(await handler.fetch(get(url)));
    expect(detail.editableSections).not.toContain('playbook');
    expect(detail.revisions).not.toHaveProperty('playbook');
    expect(detail.persona.find(({ file }) => file === 'AGENTS.md')?.truncated).toBe(true);
    fs.unlinkSync(target);
    const outside = path.join(where.home, 'outside.md');
    write(outside, 'Do not overwrite.');
    fs.symlinkSync(outside, target);
    expect(
      (await handler.fetch(put(url, { section: 'playbook', revision: 'absent', values: { text: 'Unsafe' } }))).status,
    ).toBe(404);
    expect(fs.readFileSync(outside, 'utf8')).toBe('Do not overwrite.');
    handler.close();
  });

  it('reads and edits the configured instructions file and the launch model', async () => {
    const where = layout();
    personal(where);
    const directory = path.join(where.home, '.po/agents/rhea');
    write(path.join(directory, 'profile.yaml'), 'version: 2\ninstructions: guides/rules.md\n');
    write(path.join(directory, 'guides/rules.md'), 'Custom rules.');
    write(path.join(directory, 'AGENTS.md'), 'Unused.');
    const handler = await start(where, 'host');
    const url = '/management/profile?name=rhea';
    const detail = await readDetail(await handler.fetch(get(url)));
    expect(detail).toMatchObject({ instructions: 'guides/rules.md' });
    expect(detail.persona).toContainEqual({ file: 'AGENTS.md', text: 'Custom rules.', truncated: false });

    const edit = { section: 'playbook', revision: detail.revisions.playbook, values: { text: 'New rules.' } };
    expect((await handler.fetch(put(url, edit))).status).toBe(200);
    expect(fs.readFileSync(path.join(directory, 'guides/rules.md'), 'utf8')).toBe('New rules.');
    expect(fs.readFileSync(path.join(directory, 'AGENTS.md'), 'utf8')).toBe('Unused.');

    const values = { model: 'openai/gpt-test', thinking: 'high' };
    const settings = { section: 'settings', revision: detail.revisions.settings, values };
    expect((await handler.fetch(put(url, settings))).status).toBe(200);
    expect(await readDetail(await handler.fetch(get(url)))).toMatchObject(values);
    handler.close();
  });

  it('creates and clears a plain-text playbook, fences concurrent edits, and preserves other files', async () => {
    const where = layout();
    personal(where);
    const handler = await start(where, 'host');
    const url = '/management/profile?name=rhea';
    const directory = path.join(where.home, '.po/agents/rhea');
    const soul = fs.readFileSync(path.join(directory, 'SOUL.md'), 'utf8');
    const detail = await readDetail(await handler.fetch(get(url)));
    expect(detail.revisions.playbook).toBe('absent');
    const text = '# Workflow\n\n  Keep whitespace. <b>Plain text</b>\n';
    expect((await handler.fetch(put(url, { section: 'playbook', revision: 'absent', values: { text } }))).status).toBe(
      200,
    );
    expect(fs.readFileSync(path.join(directory, 'AGENTS.md'), 'utf8')).toBe(text);
    const saved = await readDetail(await handler.fetch(get(url)));
    expect(saved.persona).toContainEqual({ file: 'AGENTS.md', text: text.trim(), truncated: false });
    fs.writeFileSync(path.join(directory, 'AGENTS.md'), 'Concurrent edit.');
    expect(
      (
        await handler.fetch(
          put(url, { section: 'playbook', revision: saved.revisions.playbook, values: { text: 'Stale' } }),
        )
      ).status,
    ).toBe(409);
    expect(fs.readFileSync(path.join(directory, 'AGENTS.md'), 'utf8')).toBe('Concurrent edit.');
    expect(
      (
        await handler.fetch(
          put(url, { section: 'playbook', revision: sha256('Concurrent edit.'), values: { text: '' } }),
        )
      ).status,
    ).toBe(200);
    expect(fs.readFileSync(path.join(directory, 'SOUL.md'), 'utf8')).toBe(soul);
    handler.close();
  });

  it('updates the avatar by revision without replacing profile text', async () => {
    const where = layout();
    personal(where);
    const handler = await start(where, 'host');
    const profile = '/management/profile?name=rhea';
    const directory = path.join(where.home, '.po/agents/rhea');
    const read = () => fs.readFileSync(path.join(directory, 'profile.md'), 'utf8');
    const before = read();
    const revision = ((await (await handler.fetch(get(profile))).json()) as DetailBody).revisions.identity;
    const update = (avatarPngBase64: string) =>
      handler.fetch(put(profile, { edits: [{ section: 'identity', revision, values: { avatarPngBase64 } }] }));
    expect((await update('not an image')).status).toBe(400);
    expect(read()).toBe(before);
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII=';
    expect((await update(png)).status).toBe(200);
    const file = read().match(/icon: (avatar-[a-f0-9]{64}\.png)/u)?.[1];
    expect(fs.readFileSync(path.join(directory, file ?? 'missing')).toString('base64')).toBe(png);
    expect(read()).toContain('Rhea body.');
    expect((await update(png)).status).toBe(409);
    handler.close();
  });

  it('saves one file at a time, preserves read-only data, and reads back the changes', async () => {
    const where = layout();
    const { profilesYaml } = personal(where);
    const poHome = path.join(where.home, '.po');
    const handler = await start(where, 'host');
    const profile = '/management/profile?name=rhea';
    const detail = (await (await handler.fetch(get(profile))).json()) as DetailBody;
    const removeRoutines = { section: 'settings', revision: detail.revisions.settings, values: { routines: null } };
    for (const body of [removeRoutines, { edits: [removeRoutines] }])
      expect((await handler.fetch(put(profile, body))).status).toBe(403);
    expect(
      (
        await handler.fetch(
          put(profile, {
            section: 'identity',
            revision: detail.revisions.identity,
            values: { name: 'New Rhea', voice: { rate: 180 } },
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await handler.fetch(
          put(profile, {
            section: 'persona',
            revision: detail.revisions.persona,
            values: { text: 'New instructions.' },
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await handler.fetch(
          put(profile, { section: 'settings', revision: detail.revisions.settings, values: { timezone: 'UTC' } }),
        )
      ).status,
    ).toBe(200);
    expect(await (await handler.fetch(get(profile))).json()).toMatchObject({
      identity: { name: 'New Rhea', role: 'Systems architect' },
      voice: { rate: 180 },
      timezone: 'UTC',
      persona: expect.arrayContaining([{ file: 'SOUL.md', text: 'New instructions.', truncated: false }]),
    });
    expect(fs.readFileSync(path.join(poHome, 'agents/rhea/profile.md'), 'utf8')).toContain('Rhea body.');
    const identityRevision = ((await (await handler.fetch(get(profile))).json()) as DetailBody).revisions.identity;
    expect(
      (
        await handler.fetch(
          put(profile, { section: 'identity', revision: identityRevision, values: { bio: 'Keeps work small.' } }),
        )
      ).status,
    ).toBe(200);
    const withBio = fs.readFileSync(path.join(poHome, 'agents/rhea/profile.md'), 'utf8');
    expect(withBio).toMatch(
      /^---\n[\s\S]*name: New Rhea[\s\S]*role: Systems architect[\s\S]*\n---\nKeeps work small\.\n$/u,
    );
    expect(
      ((await (await handler.fetch(get(profile))).json()) as DetailBody).persona.find(
        ({ file }) => file === 'profile.md',
      )?.text,
    ).toBe('Keeps work small.');
    expect(fs.readFileSync(path.join(poHome, 'agents/rhea/profile.yaml'), 'utf8')).toContain(`API_TOKEN: ${SECRET}`);
    expect(fs.readFileSync(path.join(poHome, 'profiles.yaml'), 'utf8')).toBe(profilesYaml);
    const listed = '/management/profile?name=listed';
    expect(
      (
        await handler.fetch(
          put(listed, {
            section: 'settings',
            revision: sha256(profilesYaml),
            values: { domains: [], preset: 'copilot' },
          }),
        )
      ).status,
    ).toBe(200);
    expect(await (await handler.fetch(get(listed))).json()).toMatchObject({ preset: 'copilot', domains: [] });
    expect(fs.existsSync(path.join(poHome, 'agents/listed/profile.yaml'))).toBe(false);
    const catalogPath = path.join(poHome, 'profiles.yaml');
    const nextCatalog = fs.readFileSync(catalogPath, 'utf8');
    expect(nextCatalog).toContain(`credentialRef: ref-${SECRET}`);
    expect(
      (await handler.fetch(put('/management/default', { revision: sha256(nextCatalog), profile: 'ada' }))).status,
    ).toBe(200);
    expect((await readCatalog(await handler.fetch(get('/management')))).default).toMatchObject({
      name: 'ada',
      from: 'personal',
    });
    const revision = sha256(fs.readFileSync(catalogPath, 'utf8'));
    expect((await handler.fetch(put('/management/default', { revision, profile: null }))).status).toBe(200);
    expect((await readCatalog(await handler.fetch(get('/management')))).default).toBeNull();
    handler.close();
  });

  it('rejects stale, invalid, read-only and symlink targets without changing bytes', async () => {
    const where = layout();
    personal(where);
    const handler = await start(where, 'host', (sources) => sources.register('mail', { list: () => [inbox()] }));
    const soul = path.join(where.home, '.po/agents/rhea/SOUL.md');
    const profile = '/management/profile?name=rhea';
    const original = fs.readFileSync(soul, 'utf8');
    const request = { section: 'persona', revision: sha256(original), values: { text: 'Edited.' } };
    write(soul, 'External edit.');
    expect((await handler.fetch(put(profile, request))).status).toBe(409);
    expect(fs.readFileSync(soul, 'utf8')).toBe('External edit.');
    expect(
      (await handler.fetch(put(profile, { section: 'identity', revision: 'absent', values: { role: 'coordinator' } })))
        .status,
    ).toBe(400);
    expect((await handler.fetch(put('/management/profile?name=ghost', request))).status).toBe(404);
    expect((await handler.fetch(put(`/management/profile?name=${inbox().name}`, request))).status).toBe(403);
    const outside = path.join(where.root, 'outside.yaml');
    write(outside, PROFILE_YAML);
    const sidecar = path.join(where.home, '.po/agents/rhea/profile.yaml');
    fs.unlinkSync(sidecar);
    fs.symlinkSync(outside, sidecar);
    expect(
      (
        await handler.fetch(
          put(profile, { section: 'settings', revision: sha256(PROFILE_YAML), values: { timezone: 'UTC' } }),
        )
      ).status,
    ).toBe(404); // The loader excludes a discovered profile with an escaped sidecar.
    expect(fs.readFileSync(outside, 'utf8')).toBe(PROFILE_YAML);
    const workspace = await start(where, 'workspace');
    expect((await workspace.fetch(put(profile, request))).status).toBe(405);
    workspace.close();
    handler.close();
  });

  it('serializes two saves sharing one catalog revision', async () => {
    const where = layout();
    const { profilesYaml } = personal(where);
    const handler = await start(where, 'host');
    const revision = sha256(profilesYaml);
    const results = await Promise.all([
      handler.fetch(put('/management/default', { revision, profile: 'ada' })),
      handler.fetch(
        put('/management/profile?name=listed', { section: 'settings', revision, values: { timezone: 'UTC' } }),
      ),
    ]);
    expect(results.map(({ status }) => status).sort((left, right) => left - right)).toEqual([200, 409]);
    handler.close();
  });

  it('saves several sections together, or none of them', async () => {
    const where = layout();
    personal(where);
    const directory = path.join(where.home, '.po/agents/rhea');
    const soulPath = path.join(directory, 'SOUL.md');
    const sidecarPath = path.join(directory, 'profile.yaml');
    const soul = fs.readFileSync(soulPath, 'utf8');
    const sidecar = fs.readFileSync(sidecarPath, 'utf8');
    const real = createNodePlatform().env(where.root);
    let failSidecar = false;
    const files = new Proxy(real, {
      get(target, key, receiver) {
        if (key !== 'writeFile') return Reflect.get(target, key, receiver);
        return (filePath: string, ...rest: unknown[]) => {
          if (failSidecar && path.basename(filePath).startsWith('profile.yaml')) throw new Error('disk full');
          return (target.writeFile as (...args: unknown[]) => unknown)(filePath, ...rest);
        };
      },
    });
    const handler = await start(where, 'host', undefined, {}, undefined, undefined, undefined, files);
    const url = '/management/profile?name=rhea';
    const edits = (detail: DetailBody, text: string, timezone: string) => ({
      edits: [
        { section: 'persona', revision: detail.revisions.persona, values: { text } },
        { section: 'settings', revision: detail.revisions.settings, values: { timezone } },
      ],
    });

    failSidecar = true;
    const failed = await handler.fetch(
      put(url, edits(await readDetail(await handler.fetch(get(url))), 'Lost.', 'UTC')),
    );
    expect(failed.status).toBe(503);
    expect(fs.readFileSync(soulPath, 'utf8')).toBe(soul);
    expect(fs.readFileSync(sidecarPath, 'utf8')).toBe(sidecar);

    failSidecar = false;
    const stale = edits(await readDetail(await handler.fetch(get(url))), 'Kept.', 'UTC');
    stale.edits[1]!.revision = sha256('elsewhere');
    expect((await handler.fetch(put(url, stale))).status).toBe(409);
    expect(fs.readFileSync(soulPath, 'utf8')).toBe(soul);

    const duplicate = edits(await readDetail(await handler.fetch(get(url))), 'Twice.', 'UTC');
    expect((await handler.fetch(put(url, { edits: [duplicate.edits[0], duplicate.edits[0]] }))).status).toBe(400);

    const saved = await handler.fetch(put(url, edits(await readDetail(await handler.fetch(get(url))), 'Both.', 'UTC')));
    expect(saved.status).toBe(200);
    const { revisions } = (await saved.json()) as { revisions: Record<string, string> };
    expect(fs.readFileSync(soulPath, 'utf8')).toBe('Both.');
    expect(revisions).toEqual({
      persona: sha256('Both.'),
      settings: sha256(fs.readFileSync(sidecarPath, 'utf8')),
    });
    expect(await (await handler.fetch(get(url))).json()).toMatchObject({ timezone: 'UTC' });
    handler.close();
  });
});

describe('self-only person profile API', () => {
  const fields = { name: 'Alice', role: 'Engineer', objective: 'Build', aboutMe: 'Hello' };
  const local = { 'x-po-api-caller-locality': 'local', 'x-po-api-caller-step-up': 'not-required' };
  function stamps(subject: string, access = 'member'): Record<string, string> {
    return {
      'x-po-api-caller-locality': 'remote',
      'x-po-api-caller-device-id': 'device',
      'x-po-api-caller-step-up': 'not-required',
      'x-po-api-caller-access': access,
      'x-po-api-caller-federation': JSON.stringify({
        principal: { issuer: 'issuer', subject },
        org: 'team',
        device: { keyId: 'key' },
      }),
    };
  }
  it('isolates owner and two members, refuses identity injection, conflicts and unsafe avatars', async () => {
    const { store } = await memoryFixture();
    try {
      const persons = createPersonProfile({ store });
      persons.setOwner(() => ({ issuer: 'issuer', subject: 'owner' }));
      const api = await start(layout(), 'host', undefined, {}, persons);
      const call = (path: string, headers: Record<string, string>, body?: unknown) =>
        api.fetch(
          new Request(`http://po.local${path}`, {
            method: body === undefined ? 'GET' : 'PUT',
            headers,
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        );
      const read = async (headers: Record<string, string>) =>
        (await (await call('/me', headers)).json()) as PersonProfile;
      const owner = await read(local);
      expect(await read(stamps('owner', 'owner'))).toEqual(owner);
      const alice = await read(stamps('alice'));
      const bob = await read(stamps('bob'));
      expect(new Set([owner.id, alice.id, bob.id]).size).toBe(3);
      // A write must resolve its bucket once in the service, not read and copy another bucket's fields
      // if the host owner changes between two independently resolved operations.
      const readDuringWrite = vi.spyOn(persons, 'read');
      const expectedProfileId = alice.id;
      const saved = await call('/me', stamps('alice'), {
        ...fields,
        expectedProfileId,
        expectedRevision: alice.revision,
      });
      expect(saved.status).toBe(200);
      expect(readDuringWrite).not.toHaveBeenCalled();
      readDuringWrite.mockRestore();
      expect(await read(stamps('bob'))).toEqual(bob);
      expect(await read(local)).toEqual(owner);
      expect(
        (await call('/me', stamps('alice'), { ...fields, expectedProfileId, expectedRevision: alice.revision })).status,
      ).toBe(409);
      // A draft from Alice cannot be saved after switching to Bob, even when revisions match.
      expect(
        (await call('/me', stamps('bob'), { ...fields, expectedProfileId, expectedRevision: bob.revision })).status,
      ).toBe(409);
      expect(
        (await call('/me/avatar', stamps('bob'), { avatar: null, expectedProfileId, expectedRevision: bob.revision }))
          .status,
      ).toBe(409);
      expect(await read(stamps('bob'))).toEqual(bob);
      for (const extra of [
        { principal: { issuer: 'issuer', subject: 'bob' } },
        { id: bob.id },
        { avatar: 'https://evil' },
      ])
        expect(
          (await call('/me', stamps('alice'), { ...fields, expectedProfileId, expectedRevision: 2, ...extra })).status,
        ).toBe(400);
      for (const [field, length] of [
        ['name', 81],
        ['role', 121],
        ['objective', 241],
        ['aboutMe', 401],
      ] as const)
        expect(
          (
            await call('/me', stamps('alice'), {
              ...fields,
              [field]: 'x'.repeat(length),
              expectedProfileId,
              expectedRevision: 2,
            })
          ).status,
        ).toBe(400);
      for (const avatar of [
        'https://evil/avatar.png',
        btoa('<svg onload="alert(1)"/>'),
        'data:image/png;base64,' + btoa('<svg/>'),
        'A'.repeat(262145),
      ])
        expect([400, 422]).toContain(
          (await call('/me/avatar', stamps('alice'), { avatar, expectedProfileId, expectedRevision: 2 })).status,
        );
      const png = 'iVBORw0KGgo=';
      expect(
        (await call('/me/avatar', stamps('alice'), { avatar: png, expectedProfileId, expectedRevision: 2 })).status,
      ).toBe(200);
      expect(await (await call('/me/avatar', stamps('alice'))).json()).toEqual({
        avatar: `data:image/png;base64,${png}`,
        revision: 3,
      });
      expect(
        (await call('/me', stamps('alice'), { ...fields, name: 'Changed', expectedProfileId, expectedRevision: 3 }))
          .status,
      ).toBe(200);
      expect((await read(stamps('alice'))).avatar).toBe(`data:image/png;base64,${png}`);
      expect(
        (await call('/me/avatar', stamps('alice'), { avatar: null, expectedProfileId, expectedRevision: 3 })).status,
      ).toBe(409);
      expect(
        (await call('/me/avatar', stamps('alice'), { avatar: null, expectedProfileId, expectedRevision: 4 })).status,
      ).toBe(200);
      expect((await read(stamps('alice'))).avatar).toBeUndefined();
      expect((await call('/me', {})).status).toBe(403);
      expect((await call('/me', { ...local, 'x-po-api-caller-access': 'member' })).status).toBe(403);
      expect((await call('/me', { 'x-po-api-caller-locality': 'remote' })).status).toBe(403);
      expect((await call(`/me/${bob.id}`, stamps('alice'))).status).toBe(404);
    } finally {
      await store.close();
    }
  });
});

describe('owner script management', () => {
  it.each(['host', 'workspace'] as const)(
    'lists, reviews and revision-fences scripts on the %s mount',
    async (scope) => {
      const where = layout();
      personal(where);
      repository(where);
      const profile = scope === 'workspace' ? 'writer' : 'rhea';
      const files = createNodePlatform().env(where.root);
      const scripts = createProfileScriptStore({
        path: testPath,
        fs: files,
        directory: path.join(where.home, 'profile-scripts'),
        context: BACKGROUND_CONTEXT,
      });
      const place = { profile, session: 'closed-session' };
      const permanent = await scripts.write({ profile }, 'routine', 'export const n = 1;');
      const code = 'throw new Error("Review must not execute source");';
      const pending = await scripts.write(place, 'routine', code);
      const handler = await start(where, scope);
      const url = `/management/scripts?name=${profile}`;
      const headers = { 'x-po-api-caller-locality': 'local', 'x-po-api-caller-step-up': 'not-required' };
      const call = (suffix = '', method = 'GET', body?: unknown, stamps = headers) =>
        handler.fetch(
          new Request(`http://localhost${url}${suffix}`, {
            method,
            headers: stamps,
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        );
      expect(await (await call()).json()).toEqual({
        permanent: [permanent],
        pending: [{ ...pending, session: place.session }],
      });
      expect(await (await call('&script=routine&session=closed-session')).json()).toEqual({
        ...pending,
        session: place.session,
        code,
      });
      expect(await (await call('&script=routine')).json()).toEqual({ ...permanent, code: 'export const n = 1;' });
      const promotion = {
        script: 'routine',
        session: place.session,
        pendingRevision: pending.revision,
        permanentRevision: permanent.revision,
      };
      for (const body of [
        { script: 'routine', session: place.session },
        { ...promotion, permanentRevision: undefined },
        { ...promotion, pendingRevision: undefined },
      ])
        expect((await call('', 'POST', body)).status).toBe(400);
      for (const body of [
        { ...promotion, permanentRevision: null },
        { ...promotion, pendingRevision: '0'.repeat(64) },
      ])
        expect((await call('', 'POST', body)).status).toBe(409);
      expect(await scripts.read({ profile }, 'routine')).toBe('export const n = 1;');
      const promoted = await call('', 'POST', promotion);
      expect(promoted.status).toBe(200);
      expect(await promoted.json()).toEqual({ ...pending, pendingRemoved: true });
      expect((await call('&script=routine&session=closed-session')).status).toBe(404);
      expect((await call('&script=routine', 'DELETE')).status).toBe(400);
      expect((await call(`&script=routine&revision=${permanent.revision}`, 'DELETE')).status).toBe(409);
      expect((await call(`&script=routine&revision=${pending.revision}`, 'DELETE')).status).toBe(204);
      const discard = await scripts.write(place, 'routine', code);
      expect((await call(`&script=routine&session=closed-session&revision=${discard.revision}`, 'DELETE')).status).toBe(
        204,
      );
      expect(await scripts.read(place, 'routine')).toBeUndefined();
      expect((await call('', 'PUT', {})).status).toBe(405);
      handler.close();
      if (scope === 'workspace') {
        expect(fs.readFileSync(path.join(where.repo, 'agents/writer/SOUL.md'), 'utf8')).toBe('Writer writes.');
        const host = await start(where, 'host');
        expect((await host.fetch(new Request(`http://localhost${url}`, { headers }))).status).toBe(404);
        host.close();
      }
    },
  );

  it.each(['host', 'workspace'] as const)(
    'requires trusted owner stamps for %s script reads and writes',
    async (scope) => {
      const where = layout();
      personal(where);
      const handler = await start(where, scope);
      for (const method of ['GET', 'POST', 'DELETE']) {
        for (const headers of [
          {},
          { 'x-po-api-caller-locality': 'remote' },
          {
            'x-po-api-caller-locality': 'remote',
            'x-po-api-caller-access': 'member',
            'x-po-api-caller-step-up': 'verified',
          },
        ]) {
          expect(
            (await handler.fetch(new Request('http://localhost/management/scripts?name=rhea', { method, headers })))
              .status,
          ).toBe(403);
        }
      }
      const remote = {
        'x-po-api-caller-locality': 'remote',
        'x-po-api-caller-access': 'owner',
        'x-po-api-caller-device-id': 'device',
        'x-po-api-caller-step-up': 'not-required',
      };
      const url = 'http://localhost/management/scripts?name=rhea';
      expect((await handler.fetch(new Request(url, { headers: remote }))).status).toBe(200);
      for (const method of ['POST', 'DELETE']) {
        expect((await handler.fetch(new Request(url, { method, headers: remote }))).status).toBe(403);
        // With fresh step-up the request reaches input validation, rather than the owner gate.
        expect(
          (
            await handler.fetch(
              new Request(url, { method, headers: { ...remote, 'x-po-api-caller-step-up': 'verified' } }),
            )
          ).status,
        ).toBe(400);
      }
      handler.close();
    },
  );

  it('declares only owner-authenticated GET, POST and DELETE script routes on both mounts', () => {
    for (const [scope, prefix] of [
      ['host', 'profile.'],
      ['workspace', 'profile.workspace'],
    ] as const) {
      for (const [suffix, method] of [
        ['ListManagementScripts', 'GET'],
        ['PromoteManagementScript', 'POST'],
        ['RemoveManagementScript', 'DELETE'],
      ]) {
        const id = prefix + (scope === 'host' ? suffix[0]!.toLowerCase() + suffix.slice(1) : suffix);
        expect(contract(id)).toMatchObject({
          scope,
          basePath: 'profile',
          path: '/management/scripts',
          authentication: 'owner',
          method,
        });
      }
    }
  });
});

describe('shared playbooks a repository profile names', () => {
  const headers = { 'x-po-api-caller-locality': 'local', 'x-po-api-caller-step-up': 'not-required' };
  const setup = async () => {
    const where = layout();
    repository(where);
    write(
      path.join(where.repo, 'agents', 'writer', 'AGENTS.md'),
      '@playbook:roles/social\n# Mine\n@playbook:roles/gone\n@playbook:linked',
    );
    const file = path.join(where.repo, 'playbooks', 'roles', 'social.md');
    write(file, '---\ndomains: [social]\n---\nRead the rules.');
    write(path.join(where.repo, 'playbooks', 'roles', 'other.md'), 'Not named.');
    write(path.join(where.repo, 'private.md'), SECRET);
    fs.symlinkSync(path.join(where.repo, 'private.md'), path.join(where.repo, 'playbooks', 'linked.md'));
    const handler = await start(where, 'workspace');
    const call = (reference: string, body?: unknown, stamps: Record<string, string> = headers, name = 'writer') =>
      handler.fetch(
        new Request(`http://localhost/management/playbook?name=${name}&reference=${encodeURIComponent(reference)}`, {
          method: body === undefined ? 'GET' : 'PUT',
          headers: stamps,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    return { call, file };
  };

  it('reads and saves the whole file, and refuses a stale revision', async () => {
    const { call, file } = await setup();
    const read = await call('roles/social');
    expect(read.status).toBe(200);
    const body = (await read.json()) as { text: string; revision: string };
    expect(body.text).toBe('---\ndomains: [social]\n---\nRead the rules.');
    expect(check('profile.workspaceManagementPlaybook', body)).toBe(true);

    const saved = await call('roles/social', { text: 'New rules.', revision: body.revision });
    expect(saved.status).toBe(200);
    expect(fs.readFileSync(file, 'utf8')).toBe('New rules.');
    expect((await call('roles/social', { text: 'Lost update.', revision: body.revision })).status).toBe(409);
    expect(fs.readFileSync(file, 'utf8')).toBe('New rules.');
  });

  it('reaches only a plain playbook file the profile names', async () => {
    const { call } = await setup();
    expect((await call('roles/other')).status).toBe(404);
    expect((await call('roles/gone')).status).toBe(404);
    expect((await call('../private')).status).toBe(400);
    expect((await call('roles/social', undefined, headers, 'ada')).status).toBe(404);
    const linked = await call('linked');
    expect(linked.status).toBe(403);
    expect(await linked.text()).not.toContain(SECRET);
  });

  it('refuses a caller without the owner stamp and a remote write without step-up', async () => {
    const { call, file } = await setup();
    const before = fs.readFileSync(file, 'utf8');
    expect((await call('roles/social', undefined, {})).status).toBe(403);
    const remote = { 'x-po-api-caller-locality': 'remote', 'x-po-api-caller-step-up': 'required' };
    expect((await call('roles/social', { text: 'x', revision: '0'.repeat(64) }, remote)).status).toBe(403);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });
});
