import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoApiContext, PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { serverPlugin } from '../../generated/server';
import { PERSONA_PRESETS } from '../../src/constants/personaPresets';
import { PROFILE_ADMIN_SERVICE } from '../../src/constants/profileManagement';
import route from '../../src/extensions/(backend)/api/profile/route.server';
import sessionRoute from '../../src/extensions/workspaces/sessions/(backend)/api/profile/route.server';
import { apiContracts } from '../../src/schemas/apiContracts';
import type { LaunchProfileCatalog } from '../../src/services/launchProfiles/type';
import { createProfileAdmin } from '../../src/services/profileAdmin';
import {
  buildHostLevelRoute,
  buildSessionContribution,
  sessionRootValue,
  testHost,
  TestScope,
} from '../support/routeHarness';

const testPath = createNodePlatform().path;

const PNG = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function temporary(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-profile-create-')));
  roots.push(root);
  return root;
}

async function start(home = temporary(), files: FileSystem = createNodePlatform().env(home)) {
  const context = new TestScope('host');
  const signal = new AbortController().signal;
  context.provide(
    PROFILE_ADMIN_SERVICE,
    createProfileAdmin({
      path: testPath,
      fs: files,
      homeDirectory: home,
      environment: {},
      context: BACKGROUND_CONTEXT,
      signal,
      sources: () => undefined,
      activity: () => undefined,
      calendar: () => undefined,
      memory: () => undefined,
    }),
  );
  const api = await buildHostLevelRoute(route, { scope: context, fs: files, host: testHost('host'), signal });
  const handler: PoApiHandler = api.start({ scope: 'host', homeDirectory: home } as PoApiContext);
  return { handler, home };
}

const post = (body: unknown, pathname = '/profiles') =>
  new Request(`http://localhost${pathname}`, { method: 'POST', body: JSON.stringify(body) });
const valid = { alias: 'rhea', displayName: 'Rhea', preset: 'focused' };
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

describe('create profile API', () => {
  it('is a host owner contract and every preset is free of em-dashes', () => {
    expect(apiContracts.http.find(({ id }) => id === 'profile.create')).toMatchObject({
      scope: 'host',
      basePath: 'profile',
      path: '/profiles',
      method: 'POST',
      authentication: 'owner',
    });
    expect(PERSONA_PRESETS.map(({ id }) => id)).toEqual(['focused', 'friendly', 'creative', 'persuasive']);
    for (const preset of PERSONA_PRESETS) expect(JSON.stringify(preset)).not.toContain('\u2014');
  });

  it('mounts only at host scope', () => {
    expect(serverPlugin.host?.contributions?.api).toContain(route);
    expect(serverPlugin.workspace?.contributions?.api).not.toContain(route);
    expect(serverPlugin.session?.contributions?.api).not.toContain(route);
  });

  it('writes the persona, lists agents in profiles.yaml, and the session catalog discovers it', async () => {
    const { handler, home } = await start();
    const response = await handler.fetch(
      post({ ...valid, note: 'Call me Vee.', avatarPngBase64: `data:image/png;base64,${base64(PNG)}` }),
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ name: 'rhea' });
    const persona = path.join(home, '.po', 'agents', 'rhea');
    expect(fs.readFileSync(path.join(persona, 'profile.md'), 'utf8')).toBe(
      '---\nname: "Rhea"\nicon: avatar.png\nrole: coordinator\n---\n',
    );
    const soul = fs.readFileSync(path.join(persona, 'SOUL.md'), 'utf8');
    expect(soul).toContain(PERSONA_PRESETS[0].soul);
    expect(soul).toContain('## Notes from the person\n\nCall me Vee.');
    expect(fs.readFileSync(path.join(persona, 'avatar.png'))).toEqual(Buffer.from(PNG));
    expect(fs.readFileSync(path.join(home, '.po', 'profiles.yaml'), 'utf8')).toBe(
      'profiles:\n  roots:\n    - agents\n',
    );

    const session = (
      await buildSessionContribution(
        sessionRoute,
        sessionRootValue({
          agent: { context: { repoRoot: temporary(), environment: { HOME: home }, selection: {} } },
          fs: createNodePlatform().env(home),
          host: testHost('session', { workspaceId: 'ws-1' }),
        }),
      )
    ).start({} as PoApiContext);
    const listed = (await (
      await session.fetch(new Request('http://localhost/profiles'))
    ).json()) as LaunchProfileCatalog;
    expect(listed.profiles).toContainEqual({
      name: 'rhea',
      identity: { name: 'Rhea', icon: `data:image/png;base64,${base64(PNG)}`, role: 'coordinator' },
      sourceId: 'files',
    });
  });

  it('keeps other profiles.yaml keys and never sets defaultProfile', async () => {
    const home = temporary();
    fs.mkdirSync(path.join(home, '.po', 'team', 'bo'), { recursive: true });
    fs.writeFileSync(path.join(home, '.po', 'team', 'bo', 'SOUL.md'), 'Bo.');
    fs.writeFileSync(path.join(home, '.po', 'profiles.yaml'), '# keep\nprofiles:\n  roots: [team]\n');
    const { handler } = await start(home);

    expect((await handler.fetch(post({ ...valid, preset: 'friendly' }))).status).toBe(201);
    const text = fs.readFileSync(path.join(home, '.po', 'profiles.yaml'), 'utf8');
    expect(text).toContain('# keep');
    expect(text).toBe('# keep\nprofiles:\n  roots: [ team, agents ]\n');
    expect(text).not.toContain('defaultProfile');
  });

  it('rewrites a coordinator it made earlier under the same alias', async () => {
    const { handler, home } = await start();
    expect((await handler.fetch(post(valid))).status).toBe(201);

    const again = await handler.fetch(post({ ...valid, displayName: 'Other', preset: 'friendly' }));
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ name: 'rhea' });
    const persona = path.join(home, '.po', 'agents', 'rhea');
    expect(fs.readFileSync(path.join(persona, 'profile.md'), 'utf8')).toContain('"Other"');
    expect(fs.readFileSync(path.join(persona, 'SOUL.md'), 'utf8')).toContain(PERSONA_PRESETS[1].soul);
  });

  it('writes a first routine and check-ins, and refuses a bad check-in period without leaving a folder', async () => {
    const { handler, home } = await start();
    const created = await handler.fetch(
      post({ ...valid, playbook: 'Read my inbox each morning.', wake: { period: '1d', prompt: 'Plan the day.' } }),
    );
    expect(created.status).toBe(201);
    const persona = path.join(home, '.po', 'agents', 'rhea');
    expect(fs.readFileSync(path.join(persona, 'AGENTS.md'), 'utf8')).toBe('Read my inbox each morning.\n');
    const sidecar = fs.readFileSync(path.join(persona, 'profile.yaml'), 'utf8');
    expect(sidecar).toContain('period: 1d');
    expect(sidecar).toContain('Plan the day.');

    const refused = await handler.fetch(post({ ...valid, alias: 'nox', createOnly: true, wake: { period: 'often' } }));
    expect(refused.status).toBe(422);
    expect(fs.existsSync(path.join(home, '.po', 'agents', 'nox'))).toBe(false);
  });

  it('never rewrites an existing coordinator from the new profile form', async () => {
    const { handler, home } = await start();
    expect((await handler.fetch(post({ ...valid, createOnly: true }))).status).toBe(201);
    const soul = path.join(home, '.po', 'agents', 'rhea', 'SOUL.md');
    const before = fs.readFileSync(soul, 'utf8');
    expect((await handler.fetch(post({ ...valid, createOnly: true, preset: 'friendly' }))).status).toBe(409);
    expect(fs.readFileSync(soul, 'utf8')).toBe(before);
  });

  it('refuses an alias owned by a profile it did not make with 409', async () => {
    const home = temporary();
    const persona = path.join(home, '.po', 'agents', 'rhea');
    fs.mkdirSync(persona, { recursive: true });
    fs.writeFileSync(path.join(persona, 'SOUL.md'), 'Hand written.');
    fs.writeFileSync(path.join(home, '.po', 'profiles.yaml'), 'profiles:\n  roots: [agents]\n');
    const { handler } = await start(home);

    expect((await handler.fetch(post(valid))).status).toBe(409);
    expect(fs.readdirSync(persona)).toEqual(['SOUL.md']);
    expect(fs.readFileSync(path.join(persona, 'SOUL.md'), 'utf8')).toBe('Hand written.');
  });

  it.each(['../evil', 'a/b', '.hidden', 'UPPER', '', 'a'.repeat(41)])('refuses alias %j', async (alias) => {
    const { handler, home } = await start();
    expect((await handler.fetch(post({ ...valid, alias }))).status).toBe(400);
    expect(fs.existsSync(path.join(home, '.po'))).toBe(false);
  });

  it('refuses an unknown preset, a long note, extra keys and bad JSON', async () => {
    const { handler } = await start();
    expect((await handler.fetch(post({ ...valid, preset: 'evil' }))).status).toBe(400);
    expect((await handler.fetch(post({ ...valid, note: 'x'.repeat(1001) }))).status).toBe(400);
    expect((await handler.fetch(post({ ...valid, extra: true }))).status).toBe(400);
    expect((await handler.fetch(new Request('http://localhost/profiles', { method: 'POST', body: '{' }))).status).toBe(
      400,
    );
  });

  it('refuses an SVG, an oversize image and non-base64 avatars without writing', async () => {
    const { handler, home } = await start();
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    // Fits the transport bound but not the 256 KiB data URL the loader keeps.
    const oversize = new Uint8Array(196_600);
    oversize.set(PNG);
    const huge = new Uint8Array(300 * 1024);
    huge.set(PNG);

    for (const avatarPngBase64 of [base64(svg), base64(oversize), 'not base64!']) {
      const response = await handler.fetch(post({ ...valid, avatarPngBase64 }));
      expect(response.status).toBe(422);
    }
    expect((await handler.fetch(post({ ...valid, avatarPngBase64: base64(huge) }))).status).toBe(400);
    expect(fs.existsSync(path.join(home, '.po', 'agents'))).toBe(false);
  });

  it('removes the persona and refuses with 409 when profiles.yaml changes during the write', async () => {
    const home = temporary();
    const catalog = path.join(home, '.po', 'profiles.yaml');
    const files = createNodePlatform().env(home);
    const racing = new Proxy(files, {
      get(target, key, receiver) {
        if (key !== 'writeFile') return Reflect.get(target, key, receiver);
        return (filePath: string, ...rest: unknown[]) => {
          if (path.basename(filePath).startsWith('profile.md.')) {
            fs.mkdirSync(path.dirname(catalog), { recursive: true });
            fs.writeFileSync(catalog, 'profiles:\n  entries: {}\n');
          }
          return (target.writeFile as (...args: unknown[]) => unknown)(filePath, ...rest);
        };
      },
    });
    const { handler } = await start(home, racing);

    expect((await handler.fetch(post(valid))).status).toBe(409);
    expect(fs.existsSync(path.join(home, '.po', 'agents', 'rhea'))).toBe(false);
    expect(fs.readFileSync(catalog, 'utf8')).toBe('profiles:\n  entries: {}\n');
  });

  it('creates a profile when profiles.yaml already lists agents but the agents folder does not exist yet', async () => {
    const home = temporary();
    fs.mkdirSync(path.join(home, '.po'));
    fs.writeFileSync(path.join(home, '.po', 'profiles.yaml'), 'profiles:\n  roots: [agents]\n  entries: {}\n');
    const { handler } = await start(home);

    expect((await handler.fetch(post(valid))).status).toBe(201);
    expect(fs.existsSync(path.join(home, '.po', 'agents', 'rhea', 'profile.md'))).toBe(true);
  });

  it('answers 500 for an invalid profiles.yaml and 503 without a home', async () => {
    const home = temporary();
    fs.mkdirSync(path.join(home, '.po'));
    fs.writeFileSync(path.join(home, '.po', 'profiles.yaml'), 'profiles: [1]\n');
    expect((await (await start(home)).handler.fetch(post(valid))).status).toBe(500);

    const api = await buildHostLevelRoute(route, {
      scope: new TestScope('host'),
      fs: createNodePlatform().env(home),
      host: testHost('host'),
    });
    expect((await api.start({ scope: 'host' } as PoApiContext).fetch(post(valid))).status).toBe(503);
  });

  it('answers 404 and 405 for other paths and methods', async () => {
    const { handler } = await start();
    expect((await handler.fetch(post(valid, '/other'))).status).toBe(404);
    const get = await handler.fetch(new Request('http://localhost/profiles'));
    expect(get.status).toBe(405);
    expect(get.headers.get('Allow')).toBe('POST');
  });
});
