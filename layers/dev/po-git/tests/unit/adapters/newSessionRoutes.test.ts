import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  PoHeadlessHost,
  type PoHeadlessActivity,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
} from '@agimon-ai/po-core/headless';
import type { PoApi, PoApiHandler } from '@agimon-ai/po-core/packageApi';
import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { PO_WORKSPACE_REGISTRY_CONTRACT, type PoWorkspaceRegistry } from '@agimon-ai/po-core/workspaceRegistry';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';
import { createGitApi } from '../../../src/extensions/(backend)/api/git/_lib/route.server';
import { createGitSandbox, createTestGitHost } from '../../support/gitSandbox';

const testHost = createTestGitHost();
const api = createGitApi(undefined, { host: testHost });

let root: string;

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

/** A session agent that accepts every registration and starts API activities, as a live session does. */
function headlessHost(activities: PoHeadlessActivity[]): PoHeadlessHostService {
  const registration = () => ({ dispose: () => undefined });
  const agent = {
    context: {},
    forOwner: () => agent,
    registerHook: registration,
    registerActivity: (activity: PoHeadlessActivity) => {
      if (activity.name.startsWith('api:')) activities.push(activity);
      return registration();
    },
    registerResource: registration,
    registerTool: registration,
    registerToolRestriction: registration,
  } as unknown as PoHeadlessHostService;
  return agent;
}

function context(overrides: Partial<PoApiContext> = {}): PoApiContext {
  return {
    scope: 'workspace',
    workspaceId: 'ws',
    workspaceRoot: root,
    homeDirectory: root,
    onNotice: vi.fn(),
    directEvents: { publish: vi.fn(), subscribe: vi.fn(() => () => {}), close: vi.fn() },
    sessionService: { create: vi.fn(), close: vi.fn(), isLive: () => false },
    ...overrides,
  } as unknown as PoApiContext;
}

function request(method: string, pathname: string, body?: unknown): Request {
  return new Request(`http://git.local${pathname}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-git-routes-')));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('new-session dialog routes', () => {
  it('lists the workspace branches, and reports a workspace that is not a git checkout', async () => {
    const plain = api.start(context());
    expect(await (await plain.fetch(request('GET', '/branches'))).json()).toEqual({
      repository: false,
      local: [],
      remote: [],
    });

    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    git(root, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(root, 'file.txt'), 'one\n');
    git(root, 'add', 'file.txt');
    git(root, 'commit', '-q', '-m', 'init');
    git(root, 'branch', 'feature/existing');

    const listed = (await (await api.start(context()).fetch(request('GET', '/branches'))).json()) as {
      repository: boolean;
      current?: string;
      local: { name: string }[];
    };
    expect(listed).toMatchObject({ repository: true, current: 'main', defaultBase: 'main' });
    expect(listed.local.map((branch) => branch.name).sort()).toEqual(['feature/existing', 'main']);
  });

  it('returns a useful conflict for a duplicate new branch without starting a session', async () => {
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    git(root, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(root, 'file.txt'), 'one\n');
    git(root, 'add', 'file.txt');
    git(root, 'commit', '-q', '-m', 'init');
    git(root, 'branch', 'feature/existing');
    const created = context();

    const response = await api
      .start(created)
      .fetch(request('POST', '/sessions', { mode: 'new-branch', branch: 'feature/existing', baseRef: 'main' }));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'invalid_request',
      error: expect.stringContaining('The branch feature/existing already exists.'),
    });
    expect(created.sessionService?.create).not.toHaveBeenCalled();
  });

  it('starts the worktree session with the launch profile the dialog chose', async () => {
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    git(root, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(root, 'file.txt'), 'one\n');
    git(root, 'add', 'file.txt');
    git(root, 'commit', '-q', '-m', 'init');
    const create = vi.fn().mockResolvedValue({ sessionId: 'session-1', cwd: root });
    const created = context({ sessionService: { create, close: vi.fn(), isLive: () => false } } as never);

    const response = await api.start(created).fetch(
      request('POST', '/sessions', {
        mode: 'new-branch',
        branch: 'wt/picked',
        baseRef: 'main',
        selection: { profile: null },
      }),
    );

    expect(response.status, JSON.stringify(await response.clone().json())).toBe(201);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ selection: { profile: null } }));
  });

  it('refuses an invalid create request before any git work', async () => {
    const created = context();
    const handler = api.start(created);

    const refused = await handler.fetch(request('POST', '/sessions', { mode: 'new-branch', branch: '--x' }));
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: 'A valid branch name is required.' });
    expect((await handler.fetch(request('POST', '/sessions', { mode: 'plain', branch: 'ok' }))).status).toBe(400);
    expect(created.sessionService?.create).not.toHaveBeenCalled();
  });

  it('deletes only merged, unchecked-out local branches and rejects malformed names', async () => {
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    git(root, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(root, 'file.txt'), 'one\n');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'init');
    git(root, 'branch', 'merged');
    git(root, 'checkout', '-q', '-b', 'unmerged');
    fs.writeFileSync(path.join(root, 'file.txt'), 'two\n');
    git(root, 'commit', '-qam', 'unmerged change');
    git(root, 'checkout', '-q', 'main');
    const checkout = path.join(root, 'checkout');
    git(root, 'worktree', 'add', '-q', '-b', 'checked-out', checkout);
    const handler = api.start(context());
    for (const branch of ['main', 'checked-out', 'unmerged']) {
      expect((await handler.fetch(request('DELETE', '/branches', { branch }))).status, branch).toBe(409);
      git(root, 'show-ref', '--verify', `refs/heads/${branch}`);
    }
    for (const branch of ['--all', '../main', '', 1, null])
      expect((await handler.fetch(request('DELETE', '/branches', { branch }))).status).toBe(400);
    expect((await handler.fetch(request('DELETE', '/branches', { branch: 'origin/main' }))).status).toBe(404);
    const deleted = await handler.fetch(request('DELETE', '/branches', { branch: 'merged' }));
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ deleted: true });
    expect((await handler.fetch(request('DELETE', '/branches', { branch: 'merged' }))).status).toBe(404);
    expect(fs.existsSync(checkout)).toBe(true);
  });

  it('opens only a local caller’s branch checkout, never a client-supplied path', async () => {
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    git(root, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(root, 'file.txt'), 'one\n');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'init');
    git(root, 'branch', 'not-checked-out');
    const open = vi.fn().mockResolvedValue(undefined);
    const handler = createGitApi(open, { host: testHost }).start(context());
    const opening = (branch: string) => {
      const req = request('POST', '/branches/open', { branch, path: '/not-admitted' });
      req.headers.set('x-po-api-caller-locality', 'local');
      req.headers.set('x-po-api-caller-step-up', 'not-required');
      return req;
    };
    expect((await handler.fetch(request('POST', '/branches/open', { branch: 'main' }))).status).toBe(403);
    expect((await handler.fetch(opening('not-checked-out'))).status).toBe(409);
    expect((await handler.fetch(opening('missing'))).status).toBe(404);
    expect(open).not.toHaveBeenCalled();
    expect((await handler.fetch(opening('main'))).status).toBe(200);
    expect(open).toHaveBeenCalledExactlyOnceWith(root);
    open.mockRejectedValueOnce(new Error('private host detail'));
    expect(await (await handler.fetch(opening('main'))).json()).toEqual({
      error: 'The branch folder could not be opened in Finder.',
    });
  });

  it('answers only at workspace scope, never rooted anywhere the request names', async () => {
    const global = api.start(context({ scope: 'host', workspaceRoot: undefined }));
    expect((await global.fetch(request('GET', '/branches'))).status).toBe(404);
    expect((await global.fetch(request('DELETE', '/branches', { branch: 'x' }))).status).toBe(404);
    expect((await global.fetch(request('POST', '/branches/open', { branch: 'x' }))).status).toBe(404);
    const session = api.start(context({ scope: 'session', cwd: root }));
    expect((await session.fetch(request('POST', '/sessions', { mode: 'new-branch', branch: 'x' }))).status).toBe(404);
    expect((await session.fetch(request('DELETE', '/branches', { branch: 'x' }))).status).toBe(404);
    expect((await session.fetch(request('POST', '/branches/open', { branch: 'x' }))).status).toBe(404);
  });
});

it('mounts real workspace sparse API services and keeps sibling workspace selections isolated', async () => {
  const sandbox = createGitSandbox('po-git-scoped-routes-');
  const homeDirectory = path.join(sandbox.root, 'home');
  fs.mkdirSync(homeDirectory);
  const environment: NodeJS.ProcessEnv = {
    ...sandbox.env,
    HOME: homeDirectory,
    PO_HOME: path.join(sandbox.root, 'po-home'),
  };
  for (const key of ['HOME', 'PO_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) vi.stubEnv(key, environment[key]!);
  const hostScope = await PoServerScope.open('host');
  // The registry is host-wide; each workspace's selection comes back by its own id.
  await hostScope.bind(PO_WORKSPACE_REGISTRY_CONTRACT, {
    resolve: async ({ id }: { id: string }) => ({
      status: 'found',
      workspace: { metadata: { git: { sparseProfile: id } } },
    }),
  } as unknown as PoWorkspaceRegistry);
  try {
    for (const profile of ['one', 'two']) {
      const repository = sandbox.repository(profile);
      const policy = { profilePattern: 'profiles/{profile}.json', baseFolders: ['.po'], excludeFolders: [] };
      fs.mkdirSync(path.join(repository, '.po'));
      fs.writeFileSync(path.join(repository, '.po/worktree.yaml'), JSON.stringify({ sparse: policy }));
      sandbox.commit(
        repository,
        `profiles/${profile}.json`,
        JSON.stringify({ includeFolders: [`apps/${profile}`] }),
        'profile',
      );
      sandbox.commit(repository, `apps/${profile}/source.txt`, profile, 'source');
      sandbox.git(repository, 'config', 'extensions.worktreeConfig', 'true');
      const scope = await PoServerScope.open('workspace', hostScope);
      // Serving binds po/fs and po/shell rooted at the host context's workspace root, as a live host does.
      const platform = createNodePlatform({ homeDirectory, temporaryDirectory: sandbox.root });
      let mounted: PoApiHandler | undefined;
      const sessionCreate = vi.fn(async (input: { cwd: string }) => ({
        sessionId: `${profile}-session`,
        cwd: input.cwd,
      }));
      const apiContext = context({
        workspaceId: profile,
        workspaceRoot: repository,
        homeDirectory,
        environment,
        sessionService: { create: sessionCreate, close: vi.fn(), isLive: () => true },
      });
      await scope.serve({
        platform,
        host: {
          scope: 'workspace',
          context: apiContext,
          registerApi: (api: PoApi) => {
            mounted = api.start(apiContext);
            return {
              mounted: true,
              dispose() {
                mounted?.close();
              },
            };
          },
          registerChannel: () => ({ mounted: true, dispose() {} }),
        } as unknown as PoServerHostService,
      });
      await scope.install([serverPlugin]);
      expect(mounted).toBeDefined();
      const response = await mounted!.fetch(request('GET', '/branches'));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ sparseProfiles: ['full', profile], defaultSparseProfile: profile });
      const refused = await mounted!.fetch(
        request('POST', '/sessions', {
          mode: 'new-branch',
          branch: `wrong-${profile}`,
          baseRef: 'main',
          sparseProfile: profile === 'one' ? 'two' : 'one',
        }),
      );
      expect(refused.status).toBe(409);
      const created = await mounted!.fetch(
        request('POST', '/sessions', {
          mode: 'new-branch',
          branch: `feature-${profile}`,
          baseRef: 'main',
          sparseProfile: profile,
          selection: { profile: 'launch-profile' },
        }),
      );
      expect(await created.clone().json()).toMatchObject({ sessionId: `${profile}-session` });
      expect(created.status).toBe(201);
      expect(sessionCreate).toHaveBeenCalledWith(expect.objectContaining({ selection: { profile: 'launch-profile' } }));
      const checkout = sessionCreate.mock.calls[0]![0].cwd;
      expect(sandbox.git(checkout, 'sparse-checkout', 'list')).toContain(`apps/${profile}`);
      expect(fs.existsSync(path.join(repository, `apps/${profile}/source.txt`))).toBe(true);
      const child = await PoServerScope.open('session', scope);
      let sessionApi: PoApiHandler | undefined;
      const sessionContext = context({
        scope: 'session',
        workspaceId: profile,
        workspaceRoot: checkout,
        cwd: checkout,
        sessionId: `${profile}-session`,
        homeDirectory,
        environment,
        sessionService: apiContext.sessionService,
      });
      await child.serve({
        platform,
        host: {
          scope: 'session',
          context: sessionContext,
          registerApi: (api: PoApi) => {
            sessionApi = api.start(sessionContext);
            return {
              mounted: true,
              dispose() {
                sessionApi?.close();
              },
            };
          },
          registerChannel: () => ({ mounted: true, dispose() {} }),
        } as unknown as PoServerHostService,
      });
      const activities: PoHeadlessActivity[] = [];
      await child.bind(PoHeadlessHost, headlessHost(activities));
      expect(await child.install([serverPlugin])).toContain(serverPlugin.name);
      expect(activities.map(({ name }) => name)).toContain('api:git');
      for (const activity of activities) await activity.start({} as PoHeadlessExecutionContext);
      const malicious = await sessionApi!.fetch(
        request('POST', '/session-worktrees', {
          action: 'expand',
          id: ((await created.clone().json()) as { worktreeId: string }).worktreeId,
          folders: ['profiles'],
          sessionId: 'sibling',
          cwd: '/other-workspace',
        }),
      );
      expect(malicious.status).toBe(400);
      const expanded = await sessionApi!.fetch(
        request('POST', '/session-worktrees', {
          action: 'expand',
          id: ((await created.clone().json()) as { worktreeId: string }).worktreeId,
          folders: ['profiles'],
        }),
      );
      expect(await expanded.clone().json()).toMatchObject({
        action: 'expand',
        records: [{ sparseProfile: profile, extraFolders: ['profiles'] }],
      });
      expect(expanded.status).toBe(200);
      expect(sandbox.git(checkout, 'sparse-checkout', 'list')).toContain('profiles');
      expect((await sessionApi!.fetch(request('POST', '/sync', { action: 'rebase' }))).status).toBe(200);
      await child.dispose();
      await scope.dispose();
    }
  } finally {
    await hostScope.dispose();
    sandbox.dispose();
    vi.unstubAllEnvs();
  }
  // Real git sparse checkouts, like the sparse worktree integration tests.
}, 30_000);
