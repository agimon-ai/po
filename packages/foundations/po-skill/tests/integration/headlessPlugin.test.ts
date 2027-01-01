import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { PO_HOST_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import {
  PoHeadlessHost,
  type PoHeadlessCommand,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessResource,
  type PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import type { PoMcpServiceScope } from '@agimon-ai/po-core/mcpFacet';
import {
  PO_SERVER_HOST_CONTRACT,
  PoServerScope,
  type PoServerBundleEntry,
  type PoServerHostService,
  type PoServerScopeHost,
} from '@agimon-ai/po-core/serverPlugin';
import { HeadlessHost } from '@agimon-ai/po-core/testing';
import { serverPlugin as domainPlugin } from '@agimon-ai/po-domain/extensions/server';
import { DOMAIN_DISCOVERY_QUERY } from '@agimon-ai/po-domain/plugins';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Logger, Tracer } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import mcp from '../../generated/mcp';
import { serverPlugin } from '../../generated/server';
import { SKILL_INVENTORY_FRESH_MS } from '../../src/constants/skillInventory';
import { discoverServerSkills } from '../../src/services/serverInventory';
import { failure } from '../../src/services/serverInventory/domains';

// Discovery still runs for real; the wrapper only lets a test count discoveries or fail one.
vi.mock('../../src/services/serverInventory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/serverInventory')>();
  return { ...actual, discoverServerSkills: vi.fn(actual.discoverServerSkills) };
});
const discover = vi.mocked(discoverServerSkills);

const temporaryDirectories: string[] = [];
const scopes: PoServerScope[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0).reverse()) await scope.dispose();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })));
});

/** A host level with the server host and filesystem bound, as a hub (or a hub-less host) provides them. */
async function openHost(telemetry?: PoServerScopeHost['platform']['telemetry']): Promise<PoServerScope> {
  const host = await PoServerScope.open('host');
  scopes.push(host);
  const platform = telemetry ? { ...createNodePlatform(), telemetry } : createNodePlatform();
  await host.serve({
    host: { scope: 'host' } as unknown as PoServerHostService,
    platform,
  });
  await host.bind(PO_SERVER_HOST_CONTRACT, { scope: 'session' } as unknown as PoServerHostService);
  return host;
}

/** Installs the plugin into `scope`, failing the way a host reports a package whose build did not install. */
async function install(scope: PoServerScope, declaration?: PoServerBundleEntry): Promise<void> {
  const failures: unknown[] = [];
  await scope.install([declaration === undefined ? serverPlugin : { declaration, plugin: serverPlugin }], {
    onPackageFailed: (failure) => void failures.push(new Error(failure.reason)),
  });
  if (failures.length > 0) throw failures[0];
}

/** Mounts the plugin on a session scope: below `hub` when given, otherwise below a host of its own. */
async function mountSession(agent?: PoHeadlessHostService, hub?: PoServerScope) {
  const scope = await PoServerScope.open('session', hub ?? (await openHost()));
  scopes.push(scope);
  if (agent) {
    // The scope hands each package an owner view; these stubs are their own.
    const owned = Object.assign(agent, { forOwner: () => agent, assertActive: () => undefined });
    await scope.bind(PoHeadlessHost, owned);
  }
  await install(scope);
  const services: PoMcpServiceScope = { get: <T>(name: string) => scope.lookup(name) as T | undefined };
  return { scope, services, close: () => scope.uninstall([serverPlugin.name]) };
}

describe('skill server plugin', () => {
  it('contributes nothing when a session agent is unavailable', async () => {
    const { close } = await mountSession();

    await close?.();
  });

  it('lists discovered skills and invokes a requested skill', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'po-skill-headless-'));
    temporaryDirectories.push(cwd);
    const skillDirectory = path.join(cwd, '.po', 'skills', 'example');
    await mkdir(skillDirectory, { recursive: true });
    await writeFile(
      path.join(skillDirectory, 'SKILL.md'),
      '---\nname: example\ndescription: Example skill\n---\n# Example skill\n',
    );

    const resources: PoHeadlessResource[] = [];
    const commands = new Map<string, PoHeadlessCommand>();
    let command: PoHeadlessCommand | undefined;
    const disposers: Array<ReturnType<typeof vi.fn>> = [];
    const registration = () => {
      const dispose = vi.fn();
      disposers.push(dispose);
      return { dispose };
    };
    const tools: PoHeadlessTool[] = [];
    const host = {
      context: { cwd, repoRoot: cwd, environment: { HOME: path.join(cwd, 'home') } },
      readSkill: (name: string) => (name === 'example' ? '# Example skill' : undefined),
      listSkills: () => [{ name: 'example', description: 'Example skill' }],
      registerTool: (tool: PoHeadlessTool) => {
        tools.push(tool);
        return registration();
      },
      registerResource: (resource: PoHeadlessResource) => {
        resources.push(resource);
        return registration();
      },
      registerCommand: (registered: PoHeadlessCommand) => {
        commands.set(registered.name, registered);
        if (registered.name === 'skills') command = registered;
        return registration();
      },
    } as unknown as PoHeadlessHostService;
    const spans: Tracer.Span[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = Tracer.nativeTracer.span(options);
        spans.push(span);
        return span;
      },
    });
    const hub = await openHost({
      tracer,
      logger: Logger.make(() => undefined),
      endpointSource: 'none',
      flush: async () => {},
    });
    const { close } = await mountSession(host, hub);
    await vi.waitFor(() => expect(command).toBeDefined(), { timeout: 5_000 });
    if (!command) throw new Error('Skill command was not registered');
    const notify = vi.fn();
    const prompt = vi.fn();
    const execution = { cwd, client: { notify }, session: { prompt } } as unknown as PoHeadlessExecutionContext;

    // A repository skill is its own prompt entry, with the path the agent reads it from.
    expect(resources.some(({ name }) => name === 'po/skills')).toBe(false);
    const listed = resources.find(({ name }) => name === 'example');
    if (!listed) throw new Error('Repository skill resource was not registered');
    expect(listed).toMatchObject({ kind: 'skill', path: expect.stringContaining('SKILL.md') });
    expect(listed.when).toBeUndefined();
    expect(await listed.read(execution)).toContain('Example skill');

    // Both tools are declared even when core hides search for a small catalog.
    expect(tools.map(({ name }) => name)).toEqual(['load_skill', 'search_skills']);
    const search = tools.find(({ name }) => name === 'search_skills')!;
    await expect(
      search.execute('search', { query: 'EXAMPLE' }, undefined, undefined, execution),
    ).resolves.toMatchObject({
      structuredContent: { skills: [{ name: 'example', description: 'Example skill' }] },
    });

    // The session agent loads a listed skill by name through its own tool.
    const load = tools.find(({ name }) => name === 'load_skill');
    if (!load) throw new Error('load_skill was not registered');
    await expect(load.execute('call-1', { name: 'example' }, undefined, undefined, execution)).resolves.toMatchObject({
      content: [{ type: 'text', text: '# Example skill' }],
    });
    await expect(load.execute('call-2', { name: 'missing' }, undefined, undefined, execution)).resolves.toMatchObject({
      isError: true,
    });

    await command.execute('', execution);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Po skills', body: expect.stringContaining('Example skill') }),
    );
    await command.execute('example', execution);
    expect(prompt).toHaveBeenCalledWith(expect.stringContaining('<skill name="example"'));
    expect(prompt).toHaveBeenCalledWith(expect.stringContaining('# Example skill'));
    const namedSkill = commands.get('skill:example');
    if (!namedSkill) throw new Error('Named skill command was not registered');
    await namedSkill.execute('', execution);
    await namedSkill.execute('extra context', execution);
    expect(prompt).toHaveBeenCalledWith(expect.stringContaining('extra context'));
    expect(
      spans.filter((span) => span.name === 'po_skill.command').map((span) => span.attributes.get('outcome')),
    ).toEqual(['success', 'success', 'success', 'success']);
    // Repository skills belong to the repository, so no selection gates them.
    expect(namedSkill.when).toBeUndefined();

    await close?.();
    expect(disposers.every((dispose) => dispose.mock.calls.length === 1)).toBe(true);
  });

  it('gates a domain plugin skill on that domain so a selection switch reconciles it', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'po-skill-domains-'));
    temporaryDirectories.push(cwd);
    const pluginSkill = path.join(cwd, 'plugins', 'writing', 'skills', 'outline');
    await mkdir(pluginSkill, { recursive: true });
    await writeFile(path.join(pluginSkill, 'SKILL.md'), '---\nname: outline\ndescription: Outline\n---\n# Outline\n');
    // Root discovery only registers a directory that declares itself a plugin.
    await mkdir(path.join(cwd, 'plugins', 'writing', '.claude-plugin'), { recursive: true });
    await writeFile(
      path.join(cwd, 'plugins', 'writing', '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'writing', version: '0.1.0', description: 'Writing' }),
    );
    await mkdir(path.join(cwd, '.po'), { recursive: true });
    await writeFile(
      path.join(cwd, '.po', 'domains.yaml'),
      'plugins:\n  roots: [plugins]\n\ndomains:\n  writing:\n    plugins: [writing]\n',
    );

    const sharedSkill = path.join(cwd, '.claude', 'skills', 'shared');
    await mkdir(sharedSkill, { recursive: true });
    await writeFile(path.join(sharedSkill, 'SKILL.md'), '---\nname: shared\ndescription: Shared\n---\n# Shared\n');
    await writeFile(
      path.join(cwd, '.po', 'domains.yaml'),
      'plugins:\n  roots: [plugins]\ndomains:\n  writing:\n    plugins: [writing]\n  editing: {}\n  lean:\n    sharedSkills: false\n',
    );

    const commands: PoHeadlessCommand[] = [];
    const host = {
      context: { cwd, repoRoot: cwd, environment: { HOME: path.join(cwd, 'home') } },
      registerResource: () => ({ dispose: vi.fn() }),
      registerTool: () => ({ dispose: vi.fn() }),
      registerCommand: (registered: PoHeadlessCommand) => {
        commands.push(registered);
        return { dispose: vi.fn() };
      },
    } as unknown as PoHeadlessHostService;
    const { services, close } = await mountSession(host);

    // The server plugin mounts once, so the command has to carry the condition rather
    // than be rebuilt: this is what lets a cockpit /domains switch add and
    // remove it without restarting the session. A second copy follows session-only plugin activation.
    await vi.waitFor(
      () => {
        expect(commands.filter(({ name }) => name === 'skill:outline').map(({ when }) => when)).toEqual([
          { domains: ['writing'] },
          { state: { plugins: 'writing' } },
        ]);
      },
      { timeout: 5_000 },
    );
    const createRemote = mcp.session;
    if (typeof createRemote !== 'function') throw new Error('Expected MCP session factory');
    const remote = (domains: readonly string[]) =>
      createRemote({
        execution: host.context,
        services,
        selection: { read: () => ({ preset: 'default', activeLayers: [], domains }), change: async () => {} },
        signal: new AbortController().signal,
        refresh: () => {},
        loadContext: () => {
          throw new Error('Not used by this test.');
        },
      });
    expect((await remote([])).skills?.map((skill) => skill.name)).not.toContain('outline');
    for (const domains of [['writing'], ['editing'], ['lean'], ['writing', 'editing'], []]) {
      const names = (await remote(domains)).skills?.map((skill) => skill.name) ?? [];
      expect(names.includes('outline')).toBe(domains.includes('writing'));
      expect(names.filter((name) => name === 'shared')).toHaveLength(
        domains.some((domain) => ['writing', 'editing'].includes(domain)) ? 1 : 0,
      );
    }
    const projection = await remote(['writing']);
    expect(projection.tools?.map(({ name }) => name)).toEqual(['load_skill', 'search_skills']);
    expect(projection.tools?.map((tool) => tool._meta?.['po/widget'])).toEqual([
      '@agimon-ai/po-skill/load_skill',
      '@agimon-ai/po-skill/search_skills',
    ]);
    const skills = projection.skills!;
    expect(skills.map((skill) => skill.name)).toContain('outline');
    expect(skills.map((skill) => skill.name)).toContain('help-how-to-skill');
    const outline = skills.find((skill) => skill.name === 'outline')!;
    expect(await outline.read(host.context)).toContain('# Outline');

    await close?.();
    await expect(outline.read(host.context)).rejects.toThrow();
  });

  it('reconciles federated skills on domain swaps while the core host owns mode and preset gates', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'po-skill-transitions-'));
    temporaryDirectories.push(cwd);
    const write = async (relative: string, text: string) => {
      const file = path.join(cwd, relative);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, text);
    };
    await write(
      '.po/domains.yaml',
      'plugins:\n  roots: [plugins]\ndomains:\n  code:\n    plugins: [code]\n  design: {}\n  lean:\n    sharedSkills: false\n',
    );
    await write('plugins/code/.claude-plugin/plugin.json', JSON.stringify({ name: 'code' }));
    for (const [directory, name] of [
      ['plugins/code/skills/plugin', 'plugin'],
      ['.claude/skills/shared', 'shared'],
      ['.po/skills/repository', 'repository'],
    ])
      await write(
        `${directory}/SKILL.md`,
        `---\nname: ${name}\ndescription: ${name}\n${name === 'plugin' ? 'relations: [{kind: requires, skill: shared}]\n' : ''}---\n# ${name}\n`,
      );
    const scope = await PoServerScope.open('session', await openHost());
    scopes.push(scope);
    const declaration = {
      packageName: '@agimon-ai/po-skill',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'] as const,
      required: true,
      owners: [
        { preset: 'development', layer: 'default' },
        { preset: 'writing', layer: 'default' },
      ],
    };
    const host = new HeadlessHost(scope, {
      candidates: [declaration],
      selection: { preset: 'development', activeLayers: [], domains: ['code'], state: {} },
      context: (selection) =>
        ({
          cwd,
          repoRoot: cwd,
          environment: { HOME: path.join(cwd, 'home') },
          selection,
        }) as unknown as PoHeadlessExecutionContext,
      applyTools: () => {},
      applyResources: () => {},
    });
    await scope.bind(PoHeadlessHost, host);
    await install(scope, declaration);
    host.setAvailableSources([declaration.packageName]);
    const check = (names: string[]) => {
      // The pinned code-mode guide is ungated, so it applies under every selection.
      expect(host.appliedResources.map((resource) => resource.name).sort()).toEqual(
        [...names, 'codemode-how-to-skills'].sort(),
      );
      const commands = host.listCommands().map((command) => command.name);
      for (const name of ['plugin', 'shared', 'repository']) {
        expect(commands.includes(`skill:${name}`)).toBe(names.includes(name));
        expect(host.readSkill(name) !== undefined).toBe(names.includes(name));
      }
    };
    await host.select({});
    await vi.waitFor(() => expect(host.readSkill('repository')).toBeDefined(), { timeout: 5_000 });
    check(['plugin', 'shared', 'repository']);
    expect(host.inspectCapabilities().capabilities.find(({ name }) => name === 'plugin')?.relations).toEqual([
      { kind: 'requires', skill: 'shared', evidence: 'frontmatter' },
    ]);
    expect(
      host.getContextInventory().skills.find((skill) => skill.name === 'shared')?.contextAttribution,
    ).toMatchObject({
      kind: 'shared',
      label: 'shared',
    });
    await host.changeSelection({ axis: 'domains', domains: ['design'] });
    check(['shared', 'repository']);
    // Turning the code plugin on for this session admits its skill while its domain stays unselected.
    await host.changeSelection({ axis: 'state', key: 'plugins', values: ['code'] });
    check(['plugin', 'shared', 'repository']);
    await host.changeSelection({ axis: 'state', key: 'plugins', values: [] });
    check(['shared', 'repository']);
    await host.changeSelection({ axis: 'domains', domains: ['lean'] });
    check(['repository']);
    await host.changeSelection({ axis: 'domains', domains: ['code', 'design'] });
    check(['plugin', 'shared', 'repository']);
    await host.changeSelection({ axis: 'state', key: 'mode', values: ['help'] });
    check(['plugin', 'shared', 'repository', 'help-how-to-author-skill', 'help-how-to-skill']);
    await host.changeSelection({ axis: 'preset', preset: 'writing' });
    check(['plugin', 'shared', 'repository', 'help-how-to-author-skill', 'help-how-to-skill']);
    await host.changeSelection({ axis: 'state', key: 'mode', values: [] });
    await host.changeSelection({ axis: 'domains', domains: [] });
    check(['repository']);
    await host.changeSelection({ axis: 'domains', domains: ['code'] });
    check(['plugin', 'shared', 'repository']);
  });

  it.each(['domain', 'skill'])(
    'shares one immutable discovery per refresh with %s mounted first',
    async (first) => {
      const cwd = await mkdtemp(path.join(tmpdir(), 'po-skill-refresh-'));
      temporaryDirectories.push(cwd);
      const config = path.join(cwd, '.po/domains.yaml');
      const directory = path.join(cwd, 'writing/skills/story');
      await mkdir(directory, { recursive: true });
      await mkdir(path.dirname(config));
      const yaml = 'plugins:\n  entries:\n    writing: writing\ndomains:\n  work:\n    plugins: [writing]\n';
      await writeFile(config, yaml);
      await writeFile(path.join(directory, 'SKILL.md'), '---\nname: story\ndescription: First\n---\nBody');
      const hub = await PoServerScope.open('host');
      scopes.push(hub);
      const files = createNodePlatform().env(cwd);
      const platform = { ...createNodePlatform(), env: () => files };
      const mount = {
        scope: 'session',
        registerApi: () => ({ mounted: true, dispose() {} }),
      } as unknown as PoServerHostService;
      await hub.serve({ host: { ...mount, scope: 'host' }, platform });
      await hub.bind(PO_SERVER_HOST_CONTRACT, mount);
      const read = vi.fn(async () => ({ path: 'host', text: undefined, settings: { projectTrust: 'ask' as const } }));
      await hub.bind(PO_HOST_CONFIG_CONTRACT, { path: 'host', read, global: vi.fn() });
      const reads = vi.spyOn(files, 'readTextFile');
      const scope = await PoServerScope.open('session', hub);
      scopes.push(scope);
      await scope.serve({ host: mount, platform });
      const plugins = first === 'domain' ? [domainPlugin, serverPlugin] : [serverPlugin, domainPlugin];
      const candidates = plugins.map(({ name }) => ({
        packageName: name,
        entry: './server.ts',
        module: './server.mjs',
        scopes: ['session'] as const,
        required: true,
        owners: [{ preset: 'development', layer: 'default' }],
      }));
      const host = new HeadlessHost(scope, {
        candidates,
        selection: { preset: 'development', activeLayers: [], domains: ['work'], state: {} },
        context: (selection) =>
          ({
            cwd,
            repoRoot: cwd,
            environment: { HOME: path.join(cwd, 'home') },
            selection,
          }) as unknown as PoHeadlessExecutionContext,
        applyTools: () => {},
        applyResources: () => {},
      });
      await scope.bind(PoHeadlessHost, host);
      await scope.install(plugins.map((plugin, index) => ({ declaration: candidates[index]!, plugin })));
      host.setAvailableSources(candidates.map(({ packageName }) => packageName));
      await host.select({});
      await vi.waitFor(() => expect(host.readSkill('story')).toBeDefined(), { timeout: 5_000 });
      const discovery = await scope.ask(DOMAIN_DISCOVERY_QUERY, undefined);
      expect(discovery?.manifest?.domains.work).toBeDefined();
      expect(Object.isFrozen(discovery?.manifest?.domains.work?.plugins)).toBe(true);
      expect(host.readSkill('story')).toContain('Body');
      const configReads = () => reads.mock.calls.filter(([file]) => file === config).length;
      expect(configReads()).toBe(1);
      const refresh = async (text: string) => {
        await writeFile(config, text);
        await host.select({}, { refresh: ['domains'] });
        await host.settled();
      };
      await writeFile(path.join(directory, 'SKILL.md'), '---\nname: story\ndescription: Second\n---\nEdited');
      await refresh(yaml);
      expect(host.readSkill('story')).toContain('Edited');
      expect(host.listCommands().filter(({ name }) => name === 'skill:story')).toMatchObject([
        { description: 'Second' },
      ]);
      await refresh('domains: [');
      expect(host.readSkill('story')).toBeUndefined();
      expect(host.listCommands().map(({ name }) => name)).not.toContain('skill:story');
      await refresh(yaml);
      expect(host.readSkill('story')).toContain('Edited');
      await refresh('domains: { work: {} }');
      expect(host.readSkill('story')).toBeUndefined();
      expect(configReads()).toBe(5);
      expect(read).toHaveBeenCalledTimes(5);
      expect(reads.mock.calls.map(([file]) => path.basename(file))).not.toContain('config.yaml');
    },
    15_000,
  );

  describe('shares one skill inventory per input set', () => {
    // The start of a window, so no test straddles two by accident.
    const windowStart = SKILL_INVENTORY_FRESH_MS * 1_000;
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(windowStart);
      discover.mockReset();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    async function repository(): Promise<string> {
      const repoRoot = await mkdtemp(path.join(tmpdir(), 'po-skill-shared-'));
      temporaryDirectories.push(repoRoot);
      const skillDirectory = path.join(repoRoot, '.po', 'skills', 'example');
      await mkdir(skillDirectory, { recursive: true });
      await writeFile(
        path.join(skillDirectory, 'SKILL.md'),
        '---\nname: example\ndescription: Example\n---\n# Example\n',
      );
      return repoRoot;
    }

    /** A session agent in `repoRoot` that records the commands it is given. */
    function agentIn(repoRoot: string, cwd = repoRoot) {
      const commands: string[] = [];
      const agent = {
        context: { cwd, repoRoot, environment: { HOME: path.join(repoRoot, 'home') } },
        registerResource: () => ({ dispose: vi.fn() }),
        registerTool: () => ({ dispose: vi.fn() }),
        registerCommand: (registered: PoHeadlessCommand) => {
          commands.push(registered.name);
          return { dispose: vi.fn() };
        },
      } as unknown as PoHeadlessHostService;
      return { agent, commands };
    }

    async function openHub(): Promise<PoServerScope> {
      return openHost();
    }

    it('waits for initial skill publication before running first prompt hooks', async () => {
      const cwd = await repository();
      const scope = await PoServerScope.open('session', await openHub());
      scopes.push(scope);
      const declaration: PoServerBundleEntry = {
        packageName: serverPlugin.name,
        entry: './server.ts',
        module: './server.mjs',
        scopes: ['session'],
        required: true,
        owners: [{ preset: 'development', layer: 'default' }],
      };
      const host = new HeadlessHost(scope, {
        candidates: [declaration],
        selection: { preset: 'development', activeLayers: [], domains: [], state: {} },
        context: (selection) =>
          ({
            cwd,
            repoRoot: cwd,
            environment: { HOME: path.join(cwd, 'home') },
            selection,
          }) as unknown as PoHeadlessExecutionContext,
        applyTools: () => {},
        applyResources: () => {},
      });
      await scope.bind(PoHeadlessHost, host);
      const actual = await vi.importActual<typeof import('../../src/services/serverInventory')>(
        '../../src/services/serverInventory',
      );
      let release!: () => void;
      const scan = new Promise<void>((resolve) => (release = resolve));
      discover.mockImplementationOnce((...args) =>
        Effect.andThen(
          Effect.promise(() => scan),
          actual.discoverServerSkills(...args),
        ),
      );
      await install(scope, declaration);
      const hook = vi.fn(async () => {
        // Hold the hook open across publication if the prompt started too early.
        await vi.waitFor(() => expect(host.readSkill('example')).toBeDefined());
        await host.settled();
      });
      host.forOwner(declaration, () => {}).registerHook({ event: 'before_agent_start', handle: hook });
      host.setAvailableSources([declaration.packageName]);
      await host.select({});
      expect(host.readSkill('example')).toBeUndefined();

      // Activation is independent of discovery. Start the request while the scan is still pending.
      const pending = host.readResources();
      setImmediate(release);
      const resources = await pending;
      await host.dispatchHook('before_agent_start', { systemPrompt: 'base' });
      expect(resources.map(({ name }) => name)).toContain('example');
      expect(hook).toHaveBeenCalledOnce();
      expect(discover).toHaveBeenCalledOnce();
    });
    it('mounts a joining sibling before the initiating workspace scan finishes its mount wait', async () => {
      const repoRoot = await repository();
      const workspace = await PoServerScope.open('workspace', await openHub());
      scopes.push(workspace);
      await install(workspace);
      const first = agentIn(repoRoot);
      const second = agentIn(repoRoot);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const actual = await vi.importActual<typeof import('../../src/services/serverInventory')>(
        '../../src/services/serverInventory',
      );
      discover.mockImplementationOnce((...args) =>
        Effect.andThen(
          Effect.promise(() => gate),
          actual.discoverServerSkills(...args),
        ),
      );
      let mounted = false;
      const initial = mountSession(first.agent, workspace).then(() => (mounted = true));
      try {
        await vi.waitFor(() => expect(discover).toHaveBeenCalledOnce());
        await mountSession(second.agent, workspace);
        expect(mounted).toBe(false);
        expect(second.commands).toEqual([]);
      } finally {
        release();
        await initial;
      }
      await vi.waitFor(() => expect(second.commands).toContain('skill:example'));
      const warm = agentIn(repoRoot);
      await mountSession(warm.agent, workspace);
      expect(warm.commands).toContain('skill:example');
      expect(discover).toHaveBeenCalledOnce();
    });

    it('mounts before a slow scan settles and publishes only to surviving sessions', async () => {
      const repoRoot = await repository();
      const hub = await openHub();
      const first = agentIn(repoRoot);
      const second = agentIn(repoRoot);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const actual = await vi.importActual<typeof import('../../src/services/serverInventory')>(
        '../../src/services/serverInventory',
      );
      discover.mockImplementationOnce((...args) =>
        Effect.andThen(
          Effect.promise(() => gate),
          actual.discoverServerSkills(...args),
        ),
      );
      const [retiring] = await Promise.all([mountSession(first.agent, hub), mountSession(second.agent, hub)]);
      expect(second.commands).toEqual([]);
      await retiring.close();
      release();
      await vi.waitFor(() => expect(second.commands).toContain('skill:example'), { timeout: 5_000 });
      expect(first.commands).toEqual([]);
      expect(discover).toHaveBeenCalledTimes(1);
    });

    it('interrupts the last pending scan on disposal and retries on remount', async () => {
      const repoRoot = await repository();
      const hub = await openHub();
      discover.mockReturnValueOnce(Effect.never);
      const mounted = await mountSession(agentIn(repoRoot).agent, hub);
      const signal = discover.mock.calls[0]?.[2];
      expect(signal?.aborted).toBe(false);
      await mounted.close();
      expect(signal?.aborted).toBe(true);
      const next = agentIn(repoRoot);
      await mountSession(next.agent, hub);
      await vi.waitFor(() => expect(next.commands).toContain('skill:example'), { timeout: 5_000 });
      expect(discover).toHaveBeenCalledTimes(2);
    });

    it('discovers once for two sessions in one hub with equal inputs', async () => {
      const repoRoot = await repository();
      const hub = await openHub();
      const first = agentIn(repoRoot);
      const second = agentIn(repoRoot);

      await mountSession(first.agent, hub);
      await mountSession(second.agent, hub);

      expect(discover).toHaveBeenCalledTimes(1);
      // Registration stays per session: each one gets every command from the shared inventory.
      expect(first.commands).toContain('skill:example');
      expect(second.commands).toEqual(first.commands);
    });

    it('discovers again for a session in another cwd', async () => {
      const repoRoot = await repository();
      const cwd = path.join(repoRoot, 'packages', 'app');
      await mkdir(cwd, { recursive: true });
      const hub = await openHub();

      await mountSession(agentIn(repoRoot).agent, hub);
      await mountSession(agentIn(repoRoot, cwd).agent, hub);

      expect(discover).toHaveBeenCalledTimes(2);
    });

    it('discovers again for a session reading another filesystem at the same paths', async () => {
      // Hosted orgs share paths such as /home/po but never files, so one org's skills must not reach another.
      const repoRoot = await repository();

      await mountSession(agentIn(repoRoot).agent, await openHub());
      await mountSession(agentIn(repoRoot).agent, await openHub());

      expect(discover).toHaveBeenCalledTimes(2);
    });

    it('discovers again once the freshness window has passed', async () => {
      const repoRoot = await repository();
      const hub = await openHub();

      await mountSession(agentIn(repoRoot).agent, hub);
      vi.setSystemTime(windowStart + SKILL_INVENTORY_FRESH_MS);
      await mountSession(agentIn(repoRoot).agent, hub);

      expect(discover).toHaveBeenCalledTimes(2);
    });

    it('keeps no failed discovery, so the next session discovers again', async () => {
      const repoRoot = await repository();
      const hub = await openHub();
      discover.mockReturnValueOnce(Effect.fail(failure('skill roots are unreadable')));

      // A plain value: a session that mounts anyway holds scopes a failure message cannot print.
      const mounted = mountSession(agentIn(repoRoot).agent, hub).then(() => 'mounted');
      await expect(mounted).rejects.toThrow('skill roots are unreadable');
      const retry = agentIn(repoRoot);
      await mountSession(retry.agent, hub);

      expect(discover).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => expect(retry.commands).toContain('skill:example'), { timeout: 5_000 });
    });

    it('does not let the session that started a shared discovery abort it', async () => {
      const repoRoot = await repository();
      const agent = agentIn(repoRoot);
      const starter = await mountSession(agent.agent, await openHub());
      const signal = discover.mock.calls[0]?.[2];
      await vi.waitFor(() => expect(agent.commands).toContain('skill:example'), { timeout: 5_000 });

      await starter.scope.dispose();

      expect(signal?.aborted).toBe(false);
    });
  });
});
