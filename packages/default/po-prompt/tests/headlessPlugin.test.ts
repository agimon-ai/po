import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  PoHeadlessHost,
  type PoHeadlessCommand,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessResource,
} from '@agimon-ai/po-core/headless';
import {
  PO_LANG_CONTRACT,
  PO_PERSON_LOCALE_CONTRACT,
  translateMessage,
  type PoLangService,
} from '@agimon-ai/po-core/locale';
import { buildContribution, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PoServerScope,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Context, Effect, Path } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin as promptServerPlugin } from '../generated/server';
import promptCommand from '../src/extensions/workspaces/sessions/(backend)/command/prompts.server';
import promptsResource from '../src/extensions/workspaces/sessions/(backend)/resource/prompts.server';
import { createServerPromptCommand } from '../src/services/serverPrompts';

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

/** What a served scope admits to its packages: the environment, the home and the `po/fs` filesystem. */
interface AdmittedHost {
  environment?: Record<string, string | undefined>;
  homeDirectory?: string;
}

/** A session scope served the way a hub-less host serves it, with the fake headless host bound. */
async function scopeFor(host: PoHeadlessHostService, admitted: AdmittedHost): Promise<PoServerScope> {
  const scope = await PoServerScope.open('session');
  scopes.push(scope);
  const serverHost = {
    scope: 'session',
    context: {
      scope: 'session',
      cwd: process.cwd(),
      environment: admitted.environment,
      homeDirectory: admitted.homeDirectory,
    },
    registerApi: () => ({ mounted: true, dispose() {} }),
  } as unknown as PoServerHostService;
  await scope.serve({ host: serverHost, platform: createNodePlatform() });
  await scope.bind(PoHeadlessHost, host);
  return scope;
}

/**
 * Builds the routed prompt command and resource against an unserved scope that binds no `po/fs`,
 * which a served scope always binds.
 */
async function buildWithoutFilesystem(admitted: AdmittedHost) {
  const scope = await PoServerScope.open('session');
  scopes.push(scope);
  const serverHost = { scope: 'session', context: { ...admitted } } as unknown as PoServerHostService;
  const context = Context.make(PO_SERVER_HOST_CONTRACT, serverHost).pipe(
    Context.add(PO_SERVER_SCOPE_CONTRACT, scope.service()),
    Context.add(Path.Path, createNodePlatform().path),
    Context.add(PoInvocation, { runExit: Effect.runPromiseExitWith(Context.empty()) }),
  );
  const command = (await Effect.runPromise(buildContribution(promptCommand, context))) as PoHeadlessCommand;
  const prompts = await Effect.runPromise(buildContribution(promptsResource, context));
  const execution = {
    client: { notify: vi.fn() },
    session: { prompt: vi.fn() },
  } as unknown as PoHeadlessExecutionContext;
  return { command, prompts, execution };
}

/** Installs the real generated server plugin and returns what it registered with the session host. */
async function installPrompts(admitted: AdmittedHost) {
  const resources: PoHeadlessResource[] = [];
  let command: PoHeadlessCommand | undefined;
  const disposers: Array<ReturnType<typeof vi.fn>> = [];
  const register = () => {
    const dispose = vi.fn();
    disposers.push(dispose);
    return { dispose };
  };
  const host = {
    registerResource: (resource: PoHeadlessResource) => {
      resources.push(resource);
      return register();
    },
    registerCommand: (registered: PoHeadlessCommand) => {
      command = registered;
      return register();
    },
    // The prompts API cascades into the session as an activity.
    registerActivity: () => register(),
  } as unknown as PoHeadlessHostService;
  const scope = await scopeFor(host, admitted);
  expect(await scope.install([promptServerPlugin])).toEqual([promptServerPlugin.name]);
  const close = async () => {
    await scope.uninstall([promptServerPlugin.name]);
  };
  const prompts = resources.find(({ name }) => name === 'po/prompts');
  const skill = resources.find(({ name }) => name === 'help-how-to-prompt');
  if (!command) throw new Error('Prompt command was not registered');
  if (!prompts || !skill) throw new Error('Prompt resources were not registered');
  const execution = {
    cwd: process.cwd(),
    client: { notify: vi.fn() },
    session: { prompt: vi.fn() },
  } as unknown as PoHeadlessExecutionContext;
  return { command, prompts, skill, execution, close, disposers };
}

describe('prompt server plugin', () => {
  it('lists saved prompts, handles missing names, and runs a named prompt', async () => {
    const agentDirectory = await temporaryRoot('po-prompt-headless-');
    // A process-level override the host never admitted: a plugin that reads it lists this trap instead.
    const decoy = await temporaryRoot('po-prompt-decoy-');
    await mkdir(path.join(decoy, 'prompts'), { recursive: true });
    await writeFile(path.join(decoy, 'prompts', 'trap.md'), 'Trap\n');
    process.env.PI_CODING_AGENT_DIR = decoy;

    const { command, prompts, skill, execution, close, disposers } = await installPrompts({
      environment: { PI_CODING_AGENT_DIR: agentDirectory },
      homeDirectory: agentDirectory,
    });

    expect(await prompts.read(execution)).toBe('[]');
    await command.execute('', execution);
    expect(execution.client.notify).toHaveBeenCalledWith({
      title: 'Po prompts',
      body: '(no saved prompts)',
      localization: {
        title: { key: 'prompt.notice.title', fallback: 'Po prompts' },
        body: { key: 'prompt.notice.empty', fallback: '(no saved prompts)' },
      },
      level: 'info',
    });

    await mkdir(path.join(agentDirectory, 'prompts'), { recursive: true });
    await writeFile(
      path.join(agentDirectory, 'prompts', 'ship.md'),
      '---\ndescription: Ship the feature\n---\nShip the feature now\n',
    );
    const listed = JSON.parse(await prompts.read(execution)) as Array<{
      name: string;
      text: string;
      description: string;
    }>;
    expect(listed).toEqual([{ name: 'ship', description: 'Ship the feature', text: 'Ship the feature now' }]);
    await command.execute('', execution);
    expect(execution.client.notify).toHaveBeenCalledWith({
      title: 'Po prompts',
      body: '/ship: Ship the feature',
      localization: { title: { key: 'prompt.notice.title', fallback: 'Po prompts' } },
      level: 'info',
    });
    expect(await skill.read(execution)).toContain('prompt');

    await command.execute('missing', execution);
    expect(execution.client.notify).toHaveBeenCalledWith({
      body: 'Saved prompt not found: missing',
      level: 'warning',
      localization: {
        body: { key: 'prompt.notice.notFound', fallback: 'Saved prompt not found: {name}', vars: { name: 'missing' } },
      },
    });
    await command.execute('ship', execution);
    expect(execution.session.prompt).toHaveBeenCalledWith('Ship the feature now');
    expect(await readFile(path.join(agentDirectory, 'prompts', 'ship.md'), 'utf8')).toContain('Ship the feature now');

    await close();
    expect(disposers.every((dispose) => dispose.mock.calls.length === 1)).toBe(true);
  });

  it('refuses to list prompts when the host binds no filesystem', async () => {
    const root = await temporaryRoot('po-prompt-nofs-');
    const { command, prompts, execution } = await buildWithoutFilesystem({
      environment: { PI_CODING_AGENT_DIR: root },
      homeDirectory: root,
    });

    await expect(prompts.read()).rejects.toThrow("'po/fs' service is unavailable");
    await expect(command.execute('', execution)).rejects.toThrow("'po/fs' service is unavailable");
    expect(execution.client.notify).not.toHaveBeenCalled();
  });

  it.each([
    ['environment', { homeDirectory: '/home/po' }],
    ['home directory', { environment: {} }],
  ] as const)('refuses to guess the prompts directory without the admitted %s', async (_missing, admitted) => {
    const root = await temporaryRoot('po-prompt-unadmitted-');
    process.env.PI_CODING_AGENT_DIR = root;
    const { command, prompts, execution } = await installPrompts(admitted);

    await expect(prompts.read(execution)).rejects.toThrow('admitted environment and home directory');
    await expect(command.execute('', execution)).rejects.toThrow('admitted environment and home directory');
    expect(execution.client.notify).not.toHaveBeenCalled();
  });

  it('reports a prompts directory it cannot read instead of an empty library', async () => {
    const root = await temporaryRoot('po-prompt-unreadable-');
    await writeFile(path.join(root, 'prompts'), 'a file where the directory should be');
    const { command, prompts, execution } = await installPrompts({
      environment: { PI_CODING_AGENT_DIR: root },
      homeDirectory: root,
    });

    await expect(prompts.read(execution)).rejects.toMatchObject({ code: 'not_directory' });
    await expect(command.execute('', execution)).rejects.toMatchObject({ code: 'not_directory' });
    expect(execution.client.notify).not.toHaveBeenCalled();
  });
});

it('localizes command chrome in the admitted session language and preserves prompt data', async () => {
  // The language service binds at the host and the person's locale at the session, as real hosts bind them.
  const hostScope = await PoServerScope.open('host');
  scopes.push(hostScope);
  const scope = await PoServerScope.open('session', hostScope);
  let locale: string | undefined;
  const messages = {
    'prompt.notice.title': 'Po 提示词',
    'prompt.notice.empty': '（没有已保存的提示词）',
    'prompt.notice.notFound': '未找到已保存的提示词：{name}',
  };
  await scope.bind(PO_PERSON_LOCALE_CONTRACT, { read: () => locale } as unknown as Parameters<typeof scope.bind>[1]);
  await hostScope.bind(PO_LANG_CONTRACT, {
    t: (locale: string | undefined, key: string, fallback: string, vars?: Record<string, string | number>) =>
      translateMessage({ 'zh-CN': messages }, locale, key, fallback, vars),
  } as unknown as PoLangService);
  const store = { list: vi.fn(async () => []), has: vi.fn(), save: vi.fn(), remove: vi.fn() };
  const notify = vi.fn();
  const execution = { client: { notify }, session: { prompt: vi.fn() } } as unknown as PoHeadlessExecutionContext;
  const command = createServerPromptCommand(store, scope);
  for (const selected of [undefined, 'zh-CN', 'en']) {
    locale = selected;
    await command.execute('', execution);
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: selected === 'zh-CN' ? 'Po 提示词' : 'Po prompts',
        body: selected === 'zh-CN' ? '（没有已保存的提示词）' : '(no saved prompts)',
        localization: {
          title: { key: 'prompt.notice.title', fallback: 'Po prompts' },
          body: { key: 'prompt.notice.empty', fallback: '(no saved prompts)' },
        },
      }),
    );
    await command.execute('原始-name', execution);
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        body: selected === 'zh-CN' ? '未找到已保存的提示词：原始-name' : 'Saved prompt not found: 原始-name',
        localization: {
          body: {
            key: 'prompt.notice.notFound',
            fallback: 'Saved prompt not found: {name}',
            vars: { name: '原始-name' },
          },
        },
      }),
    );
  }
});
