import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { serverPlugin as promptServerPlugin } from '../../../generated/server';
import { NAME_PARAM } from '../../../src/constants/promptsApi';
import { API_BASE_PATH } from '../../../src/constants/webPrompts';
import { routes } from '../../../src/types/apiRoutes';

type MountedApi = Parameters<PoServerHostService['registerApi']>[0];

const roots: string[] = [];
const scopes: PoServerScope[] = [];
const originalAgentDirectory = process.env.PI_CODING_AGENT_DIR;

afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
  if (originalAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDirectory;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function temporaryRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function hostContext(scope: PoServerHostService['scope'], admitted: Partial<PoServerHostService['context']> = {}) {
  const registered: MountedApi[] = [];
  const state = { disposed: 0 };
  const context = { scope, ...admitted } as PoServerHostService['context'];
  const host: PoServerHostService = {
    scope,
    context,
    registerApi(candidate) {
      registered.push(candidate);
      // A scope's host wrapper and the plugin lifecycle both dispose a registration, which is idempotent.
      let live = true;
      return {
        mounted: true,
        dispose: () => {
          if (!live) return;
          live = false;
          state.disposed += 1;
        },
      };
    },
    registerMethod() {
      return { mounted: true, dispose() {} };
    },
    registerChannel() {
      return { mounted: true, dispose: () => undefined };
    },
    mounted: () => registered.map((candidate) => candidate.basePath),
    mountedChannels: () => [],
  };
  return { host, registered, state };
}

/** Serves the real generated plugin on the hub scope and starts the API it mounted, as the hub would. */
async function startedApi(admitted: Partial<PoServerHostService['context']>) {
  const harness = hostContext('host', admitted);
  const scope = await PoServerScope.open('host');
  scopes.push(scope);
  await scope.serve({ host: harness.host, platform: createNodePlatform() });
  await scope.install([promptServerPlugin]);
  const mounted = harness.registered[0];
  if (!mounted) throw new Error('The prompts API was not mounted');
  return mounted.start(harness.host.context);
}

const mounted = (urlPath: string): string => `http://hub${urlPath}`;
const promptPath = (name: string): string => routes.save.path.replace(`/:${NAME_PARAM}`, `/${name}`);

describe('promptServerPlugin', () => {
  it('declares no dependencies beyond the implicit host and scope grants', () => {
    // No level has a root, so nothing waits on an injected contract.
    expect(promptServerPlugin.injects).toEqual({});
  });

  it('mounts the prompts API on the hub scope', async () => {
    const harness = hostContext('host');
    const scope = await PoServerScope.open('host');
    await scope.serve({ host: harness.host, platform: createNodePlatform() });
    expect(await scope.install([promptServerPlugin])).toEqual([promptServerPlugin.name]);
    expect(harness.registered.map(({ basePath }) => basePath)).toEqual([API_BASE_PATH]);
    await scope.dispose();
  });

  it('unregisters the API when disposed', async () => {
    const harness = hostContext('host');
    const scope = await PoServerScope.open('host');
    await scope.serve({ host: harness.host, platform: createNodePlatform() });
    expect(await scope.install([promptServerPlugin])).toEqual([promptServerPlugin.name]);
    await scope.dispose();
    expect(harness.state.disposed).toBe(1);
  });

  it('mounts the prompts API independently on the session scope', async () => {
    const harness = hostContext('session');
    // Installed directly on a session scope, a tree of one as hub-less hosts open it.
    const scope = await PoServerScope.open('session');
    await scope.serve({ host: harness.host, platform: createNodePlatform() });
    // A session agent mounts the API as an activity, so the stub keeps activities and starts them as the
    // session would; every other register* call returns a no-op registration.
    const registration = () => ({ dispose() {} });
    const activities: { name?: string; start: () => unknown }[] = [];
    const agent = new Proxy(
      {
        context: { sessionId: 'prompt-session', cwd: '/repo', environment: {} },
        registerActivity: (activity: { name?: string; start: () => unknown }) => {
          activities.push(activity);
          return registration();
        },
      },
      { get: (target, key) => (key in target ? Reflect.get(target, key) : registration) },
    );
    await scope.bind(PoHeadlessHost, agent as unknown as PoHeadlessHostService);
    try {
      expect(await scope.install([promptServerPlugin])).toEqual([promptServerPlugin.name]);
      expect(harness.registered).toEqual([]);
      for (const activity of activities.filter(({ name }) => name === `api:${API_BASE_PATH}`)) await activity.start();
      expect(harness.registered.map(({ basePath }) => basePath)).toEqual([API_BASE_PATH]);
    } finally {
      await scope.dispose();
    }
  });

  it('saves, lists and deletes prompts in the directory the host admitted', async () => {
    const agentDirectory = await temporaryRoot('po-prompt-api-');
    // A process-level override the host never admitted: an API that reads it writes into this decoy instead.
    const decoy = await temporaryRoot('po-prompt-api-decoy-');
    process.env.PI_CODING_AGENT_DIR = decoy;
    const handler = await startedApi({
      environment: { PI_CODING_AGENT_DIR: agentDirectory },
      homeDirectory: agentDirectory,
    });

    const saved = await handler.fetch(
      new Request(mounted(promptPath('review')), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'Review the diff' }),
      }),
    );
    expect(saved.status).toBe(200);
    expect(await readFile(path.join(agentDirectory, 'prompts', 'review.md'), 'utf8')).toBe(
      '---\ndescription: "Review the diff"\n---\nReview the diff\n',
    );
    await expect(access(path.join(decoy, 'prompts'))).rejects.toThrow();

    const listed = await handler.fetch(new Request(mounted(routes.list.path)));
    await expect(listed.json()).resolves.toEqual({
      prompts: [{ name: 'review', description: 'Review the diff', text: 'Review the diff' }],
    });

    const removed = await handler.fetch(new Request(mounted(promptPath('review')), { method: 'DELETE' }));
    expect(removed.status).toBe(200);
    const empty = await handler.fetch(new Request(mounted(routes.list.path)));
    await expect(empty.json()).resolves.toEqual({ prompts: [] });
  });

  it('answers 500 instead of guessing a directory when the host admits no environment', async () => {
    process.env.PI_CODING_AGENT_DIR = await temporaryRoot('po-prompt-api-unadmitted-');
    const handler = await startedApi({});

    const response = await handler.fetch(new Request(mounted(routes.list.path)));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: expect.stringContaining('admitted environment and home directory'),
    });
  });
});
