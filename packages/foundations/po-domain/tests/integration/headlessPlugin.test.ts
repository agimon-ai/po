import fs from 'node:fs';
import os from 'node:os';

import { PO_HOST_CONFIG_CONTRACT, createHostConfigService } from '@agimon-ai/po-config';
import { PO_CODEMODE_CONTRACT, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import type {
  PoHeadlessCommand,
  PoHeadlessExecutionContext,
  PoHeadlessHostService,
  PoHeadlessResource,
} from '@agimon-ai/po-core/headless';
import {
  PO_LANG_CONTRACT,
  PO_PERSON_LOCALE_CONTRACT,
  translateMessage,
  type PoLangService,
  type PoPersonLocale,
} from '@agimon-ai/po-core/locale';
import {
  PO_FS_CONTRACT,
  PO_PACKAGE_RESOURCE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PoServerScope,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import { VOICE_TOOL_MAX_DOMAIN_COUNT, VOICE_TOOL_MAX_IDENTIFIER_LENGTH } from '@agimon-ai/po-core/voiceTools';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import { Exit, Logger, Tracer } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../generated/server';
import { PO_MCP_PROJECTION_RESOLVER_CONTRACT } from '../../src/schemas/mcpProjectionResolver';
import { PO_RESOURCE_CATALOG_ENTRY_TYPE } from '../../src/schemas/resourceCatalog';

const path = createNodePlatform().path;

const roots: string[] = [];
const scopes: PoServerScope[] = [];

afterEach(async () => {
  for (const scope of scopes.splice(0).reverse()) await scope.dispose();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function setup(
  withSkill = false,
  options: {
    registry?: PoCodemodeService;
    unnamed?: boolean;
    brokenInactive?: boolean;
    codemode?: boolean;
    readLocale?: () => string;
  } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-domain-headless-'));
  roots.push(root);
  const home = path.join(root, 'home');
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  fs.mkdirSync(path.join(root, '.po'));
  fs.writeFileSync(
    path.join(root, '.po/domains.yaml'),
    JSON.stringify({ domains: { default: { description: 'Default' }, web: { description: 'Web' } } }),
  );
  if (withSkill) {
    const plugin = path.join(root, 'plugins', 'web');
    fs.mkdirSync(path.join(plugin, '.claude-plugin'), { recursive: true });
    fs.mkdirSync(path.join(plugin, 'skills', 'web-guide'), { recursive: true });
    fs.writeFileSync(
      path.join(plugin, '.claude-plugin/plugin.json'),
      JSON.stringify({ name: 'web', skills: './skills/' }),
    );
    fs.writeFileSync(
      path.join(plugin, 'skills/web-guide/SKILL.md'),
      `---\n${options.unnamed ? '' : 'name: web-guide\n'}description: Web guide\n---\n# Web guidance`,
    );
    fs.writeFileSync(
      path.join(root, '.po/domains.yaml'),
      JSON.stringify({
        plugins: { roots: ['plugins'] },
        domains: {
          default: {},
          web: { plugins: options.codemode ? ['web', 'plain'] : ['web'] },
          ...(options.codemode ? { shared: { plugins: ['web'] } } : {}),
          ...(options.brokenInactive ? { broken: { plugins: ['broken'] } } : {}),
        },
      }),
    );
  }
  if (options.codemode) {
    fs.mkdirSync(path.join(root, 'plugins/web/codemode'));
    const plain = path.join(root, 'plugins', 'plain');
    fs.mkdirSync(path.join(plain, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(plain, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'plain' }));
  }
  const notify = vi.fn();
  const commands: PoHeadlessCommand[] = [];
  const resources: PoHeadlessResource[] = [];
  const disposed = vi.fn();
  const changeSelection = vi.fn(async () => undefined);
  const listeners = new Set<Parameters<PoHeadlessHostService['subscribeSelection']>[0]>();
  const host = {
    subscribeSelection(listener: Parameters<PoHeadlessHostService['subscribeSelection']>[0]) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    context: { repoRoot: root, environment: { HOME: home }, client: { notify } },
    registerResource: (resource: PoHeadlessResource) => {
      resources.push(resource);
      return { dispose: disposed };
    },
    registerCommand: (command: PoHeadlessCommand) => {
      commands.push(command);
      return { dispose: disposed };
    },
    changeSelection,
    registerActivity: () => ({ dispose() {} }),
    assertActive: () => undefined,
    forOwner: () => host,
  } as unknown as PoHeadlessHostService;
  // Host-scoped contracts bind on the host level; the plugin mounts on the session below it.
  const hostScope = await PoServerScope.open('host');
  scopes.push(hostScope);
  const mountHost = {
    scope: 'session',
    registerApi: () => ({ dispose() {} }),
  } as unknown as PoServerHostService;
  await hostScope.bind(PO_SERVER_HOST_CONTRACT, mountHost);
  const platform = createNodePlatform();
  const files = platform.env(root);
  const listDir = vi.spyOn(files, 'listDir');
  await hostScope.bind(PO_FS_CONTRACT, files);
  await hostScope.bind(
    PO_HOST_CONFIG_CONTRACT,
    createHostConfigService({ path: platform.path, fs: files, homeDirectory: home, environment: {} }),
  );
  await hostScope.bind(PO_PACKAGE_RESOURCE_CONTRACT, nodePackageResource);
  const scope = await PoServerScope.open('session', hostScope);
  scopes.push(scope);
  const spans: Tracer.Span[] = [];
  await scope.serve({
    host: mountHost,
    platform: {
      ...platform,
      env: () => files,
      packageResource: nodePackageResource,
      telemetry: {
        tracer: Tracer.make({
          span(options) {
            const span = Tracer.nativeTracer.span(options);
            spans.push(span);
            return span;
          },
        }),
        logger: Logger.make(() => undefined),
        endpointSource: 'none',
        flush: vi.fn(),
      },
    },
  });
  await scope.bind(PoHeadlessHost, host);
  if (options.readLocale) {
    const catalogs = {
      'zh-CN': {
        'domain.notification.unavailable': 'Po 领域 {domain} 不可用',
        'domain.command.description': '显示或更改当前启用的 Po 领域。',
        'domain.command.unknownDomain': '未知领域：{domains}',
      },
    };
    await scope.bind(PO_PERSON_LOCALE_CONTRACT, { read: options.readLocale } as unknown as PoPersonLocale);
    const lang: Pick<PoLangService, 't'> & Record<string, unknown> = {
      locales: () => Object.keys(catalogs),
      register: () => () => undefined,
      t: (locale, key, fallback, vars) => translateMessage(catalogs, locale, key, fallback, vars),
    };
    await hostScope.bind(PO_LANG_CONTRACT, lang as unknown as PoLangService);
  }
  if (options.registry) await scope.bind(PO_CODEMODE_CONTRACT, options.registry);
  const failures: string[] = [];
  await scope.install([serverPlugin], { onPackageFailed: (failure) => void failures.push(failure.reason) });
  if (failures.length > 0) throw new Error(failures.join('\n'));
  const dispose = async () => {
    await scope.uninstall([serverPlugin.name]);
  };
  const execution: PoHeadlessExecutionContext = {
    cwd: root,
    repoRoot: root,
    sessionId: 'test',
    environment: { HOME: home },
    selection: { preset: 'development', activeLayers: [], domains: ['default'], state: {} },
    client: { notify: vi.fn(), request: vi.fn(), setStatus: vi.fn() },
    session: {
      entries: () => [],
      entriesNewestFirst: async function* () {
        yield* [];
      },
      appendCustomEntry: vi.fn(),
      prompt: vi.fn(),
      abort: vi.fn(),
      compact: vi.fn(),
      activity: vi.fn(async () => ({ hasPendingMessages: false, isIdle: true })),
    },
    shutdown: vi.fn(),
  };
  return {
    changeSelection,
    async refreshDomains() {
      const refresh = ['domains'] as const;
      for (const listener of listeners) await listener(execution.selection, { refresh });
    },
    command: commands[0]!,
    execution,
    resources,
    dispose,
    disposed,
    root,
    notify,
    scope,
    listDir,
    spans,
  };
}

describe('headless domains command', () => {
  it('waits for application before refreshing command completion', async () => {
    const { command, execution, changeSelection } = await setup();
    Object.assign(execution.session, { settingsSwitch: {} });
    await command.execute('web', execution);
    expect(execution.session.appendCustomEntry).not.toHaveBeenCalled();
    const [, options] = changeSelection.mock.calls[0] as unknown as Parameters<
      PoHeadlessHostService['changeSelection']
    >;
    await options!.validate!();
    await options!.afterApply!();
    expect(execution.session.appendCustomEntry).toHaveBeenCalledOnce();
  });
  it('leaves discovered plugin skill registration to po-skill', async () => {
    const { resources } = await setup(true);
    // Registration order across routed files is the host's; the set is the contract.
    expect(resources.map((resource) => resource.name).sort()).toEqual([
      'codemode-how-to-plugins',
      'help-how-to-domain',
    ]);
  });

  it('registers only existing plugin codemode folders once code mode mounts, and disposes them', async () => {
    const { scope, root, listDir } = await setup(true, { codemode: true });
    expect(listDir.mock.calls.filter(([directory]) => directory === path.join(root, 'plugins'))).toHaveLength(1);
    expect(
      listDir.mock.calls.filter(([directory]) => directory === path.join(root, 'plugins/web/codemode')),
    ).toHaveLength(1);
    const unregister = vi.fn();
    const registerScripts = vi.fn(() => ({ dispose: unregister }));
    // The plugins namespace registers alongside the scripts once code mode mounts.
    await scope.bind(PO_CODEMODE_CONTRACT, {
      registerScripts,
      register: () => ({ dispose() {} }),
    } as unknown as PoCodemodeService);
    await vi.waitFor(() => expect(registerScripts).toHaveBeenCalledTimes(2));
    expect(registerScripts).toHaveBeenCalledWith('@agimon-ai/po-domain', {
      domain: 'web',
      directory: path.join(root, 'plugins/web/codemode'),
    });
    expect(registerScripts).toHaveBeenCalledWith('@agimon-ai/po-domain', {
      domain: 'shared',
      directory: path.join(root, 'plugins/web/codemode'),
    });
    // The registration unwinds with the session scope, as other soft code-mode contributors do.
    await scopes.pop()?.dispose();
    expect(unregister).toHaveBeenCalledTimes(2);
  });

  it('retains unchanged script handles across same-registry domain edits', async () => {
    const registerScripts = vi.fn<PoCodemodeService['registerScripts']>(() => ({ dispose: vi.fn() }));
    const registry = { registerScripts, register: () => ({ dispose() {} }) } as unknown as PoCodemodeService;
    const { scope, root, refreshDomains } = await setup(true, { codemode: true, registry });
    const resolver = scope.resolve(PO_MCP_PROJECTION_RESOLVER_CONTRACT);
    await vi.waitFor(() => expect(registerScripts).toHaveBeenCalledTimes(2));
    const handle = (domain: string) =>
      registerScripts.mock.results[registerScripts.mock.calls.findIndex(([, source]) => source.domain === domain)]!
        .value;
    const stable = handle('web');
    const removed = handle('shared');
    fs.mkdirSync(path.join(root, 'plugins/plain/codemode'));
    fs.writeFileSync(
      path.join(root, '.po/domains.yaml'),
      JSON.stringify({
        plugins: { roots: ['plugins'] },
        domains: { default: {}, web: { plugins: ['web'] }, shared: { plugins: ['plain'] } },
      }),
    );
    await refreshDomains();
    await refreshDomains();
    expect(scope.resolve(PO_MCP_PROJECTION_RESOLVER_CONTRACT)).toBe(resolver);
    expect(registerScripts).toHaveBeenCalledTimes(3);
    expect(registerScripts).toHaveBeenLastCalledWith('@agimon-ai/po-domain', {
      domain: 'shared',
      directory: path.join(root, 'plugins/plain/codemode'),
    });
    expect(removed.dispose).toHaveBeenCalledTimes(1);
    expect(stable.dispose).not.toHaveBeenCalled();
  });

  it('stages selected plugin MCP without including an inactive plugin', async () => {
    const { scope, root, spans } = await setup(true);
    const plugin = path.join(root, 'plugins/web');
    fs.writeFileSync(
      path.join(plugin, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          'agiflow-mcp': { type: 'http', url: 'https://mcp-a.example.test/api/v1/mcp/0.0.3' },
          'boomlink-mcp': { type: 'http', url: 'https://mcp-b.example.test/api/v1/mcp/0.0.1' },
        },
      }),
    );
    const resolver = scope.resolve(PO_MCP_PROJECTION_RESOLVER_CONTRACT);
    if (!resolver) throw new Error('The MCP projection resolver was not published');
    const selected = await resolver.resolve(['default', 'web']);
    expect(selected.projection.sources).toEqual([
      expect.objectContaining({ owner: 'plugin', configPath: fs.realpathSync(path.join(plugin, '.mcp.json')) }),
    ]);
    expect(JSON.parse(fs.readFileSync(selected.projection.generatedConfigPath!, 'utf8')).mcpServers).toHaveProperty(
      'agiflow-mcp',
    );
    await selected.cleanup();
    expect(fs.existsSync(selected.projection.stagingDirectory)).toBe(false);
    const deselected = await resolver.resolve(['default']);
    expect(deselected.projection.sources).toEqual([]);
    await deselected.cleanup();
    // Turned on for this session only, the plugin's servers load without its domain.
    const sessionOnly = await resolver.resolve(['default'], ['web']);
    expect(sessionOnly.projection.sources).toEqual([expect.objectContaining({ owner: 'plugin' })]);
    await sessionOnly.cleanup();
    const records = spans.filter(({ name }) => name === 'po_domain.projection.inputs');
    expect(records.map(({ attributes }) => Object.fromEntries(attributes))).toEqual(
      Array.from({ length: 3 }, () => ({ 'po.outcome': 'loaded' })),
    );
    expect(
      records.every(
        ({ status }) => status._tag === 'Ended' && Exit.isSuccess(status.exit) && status.exit.value === undefined,
      ),
    ).toBe(true);
  });

  it.each(['en', 'zh-CN'])(
    'reports an invalid inactive domain in %s without losing valid registrations',
    async (initial) => {
      let locale = initial;
      const { resources, execution, command, changeSelection, notify } = await setup(true, {
        brokenInactive: true,
        readLocale: () => locale,
      });
      // Registration order across routed files is the host's; the set is the contract.
      expect(resources.map((resource) => resource.name).sort()).toEqual([
        'codemode-how-to-plugins',
        'help-how-to-domain',
      ]);
      expect(notify).toHaveBeenCalledExactlyOnceWith({
        title: initial === 'en' ? 'Po domain broken unavailable' : 'Po 领域 broken 不可用',
        body: 'Unknown plugin "broken" referenced by domain "broken"',
        level: 'warning',
        localization: {
          title: {
            key: 'domain.notification.unavailable',
            fallback: 'Po domain {domain} unavailable',
            vars: { domain: 'broken' },
          },
        },
      });
      expect(command.description).toBe(
        initial === 'en' ? 'Show or change the active Po domains.' : '显示或更改当前启用的 Po 领域。',
      );
      for (locale of ['en', 'zh-CN', 'en']) {
        await expect(command.execute('foreign', execution)).rejects.toThrow(
          locale === 'en' ? 'Unknown domain: foreign' : '未知领域：foreign',
        );
      }
      await command.execute('web', execution);
      expect(changeSelection).toHaveBeenCalledWith({ axis: 'domains', domains: ['web'] });
    },
  );
  it('opens a typed toggle picker and applies the resulting domain set', async () => {
    const { changeSelection, command, execution } = await setup();
    vi.mocked(execution.client.request).mockResolvedValue('[ ] web');
    await command.execute('', execution);
    expect(execution.client.request).toHaveBeenCalledExactlyOnceWith({
      kind: 'select',
      title: 'Domains (active: default)',
      options: [
        { label: '[x] default', value: '[x] default' },
        { label: '[ ] web', value: '[ ] web' },
      ],
    });
    expect(changeSelection).toHaveBeenCalledExactlyOnceWith({ axis: 'domains', domains: ['default', 'web'] });
    expect(execution.session.appendCustomEntry).toHaveBeenCalledExactlyOnceWith(
      PO_RESOURCE_CATALOG_ENTRY_TYPE,
      expect.objectContaining({ version: 1, revision: expect.any(Number) }),
    );
  });

  it.each([
    { active: ['default'], requested: ['web'], expected: ['web'] },
    { active: ['default'], requested: ['web', ' default ', 'web'], expected: ['default', 'web'] },
    { active: ['web'], requested: ['default', 'web'], expected: ['web', 'default'] },
    { active: ['default'], requested: [], expected: [] },
  ])('applies a full set once, preserving retained order: $requested', async ({ active, requested, expected }) => {
    const { changeSelection, command, execution } = await setup();
    vi.mocked(execution.client.request).mockResolvedValue(
      JSON.stringify({ kind: 'po-domains-selection', version: 1, domains: requested }),
    );
    await command.execute('', { ...execution, selection: { ...execution.selection, domains: active } });
    expect(changeSelection).toHaveBeenCalledExactlyOnceWith({ axis: 'domains', domains: expected });
    expect(execution.session.appendCustomEntry).toHaveBeenCalledExactlyOnceWith(
      PO_RESOURCE_CATALOG_ENTRY_TYPE,
      expect.objectContaining({ version: 1, revision: expect.any(Number) }),
    );
  });

  it('does not transition when a full set only reorders the current selection', async () => {
    const { changeSelection, command, execution } = await setup();
    vi.mocked(execution.client.request).mockResolvedValue(
      JSON.stringify({ kind: 'po-domains-selection', version: 1, domains: ['default', 'web'] }),
    );
    await command.execute('', { ...execution, selection: { ...execution.selection, domains: ['web', 'default'] } });
    expect(changeSelection).not.toHaveBeenCalled();
    expect(execution.session.appendCustomEntry).not.toHaveBeenCalled();
  });

  it.each([
    '{',
    JSON.stringify({ kind: 'other', version: 1, domains: ['web'] }),
    JSON.stringify({ kind: 'po-domains-selection', version: 2, domains: ['web'] }),
    JSON.stringify({ kind: 'po-domains-selection', version: 1 }),
    JSON.stringify({ kind: 'po-domains-selection', version: 1, domains: 'web' }),
    JSON.stringify({ kind: 'po-domains-selection', version: 1, domains: ['web', 1] }),
    JSON.stringify({ kind: 'po-domains-selection', version: 1, domains: ['../web'] }),
    JSON.stringify({ kind: 'po-domains-selection', version: 1, domains: ['foreign'] }),
    JSON.stringify({ kind: 'po-domains-selection', version: 1, domains: [''] }),
    JSON.stringify({
      kind: 'po-domains-selection',
      version: 1,
      domains: Array.from({ length: VOICE_TOOL_MAX_DOMAIN_COUNT + 1 }, () => 'web'),
    }),
    JSON.stringify({
      kind: 'po-domains-selection',
      version: 1,
      domains: ['w'.repeat(VOICE_TOOL_MAX_IDENTIFIER_LENGTH + 1)],
    }),
  ])('rejects invalid full-set replies before any transition: %s', async (answer) => {
    const { changeSelection, command, execution } = await setup();
    vi.mocked(execution.client.request).mockResolvedValue(answer);
    await expect(command.execute('', execution)).rejects.toThrow();
    expect(changeSelection).not.toHaveBeenCalled();
    expect(execution.session.appendCustomEntry).not.toHaveBeenCalled();
  });

  it('propagates a full-set transition failure without publishing a catalog revision', async () => {
    const { changeSelection, command, execution } = await setup();
    vi.mocked(execution.client.request).mockResolvedValue(
      JSON.stringify({ kind: 'po-domains-selection', version: 1, domains: ['web'] }),
    );
    changeSelection.mockRejectedValueOnce(new Error('Selection was not applied'));
    await expect(command.execute('', execution)).rejects.toThrow('Selection was not applied');
    expect(changeSelection).toHaveBeenCalledExactlyOnceWith({ axis: 'domains', domains: ['web'] });
    expect(execution.session.appendCustomEntry).not.toHaveBeenCalled();
  });

  it.each([undefined, false, ''])('does not transition when the picker is cancelled: %s', async (answer) => {
    const { changeSelection, command, execution } = await setup();
    vi.mocked(execution.client.request).mockResolvedValue(answer);
    await command.execute('', execution);
    expect(changeSelection).not.toHaveBeenCalled();
    expect(execution.session.appendCustomEntry).not.toHaveBeenCalled();
  });

  it('validates requested and picker domain names before selecting', async () => {
    const { changeSelection, command, execution } = await setup();
    await expect(command.execute('foreign', execution)).rejects.toThrow('Unknown domain: foreign');
    vi.mocked(execution.client.request).mockResolvedValue('[ ] foreign');
    await expect(command.execute('', execution)).rejects.toThrow('Unknown domain: foreign');
    expect(changeSelection).not.toHaveBeenCalled();
  });

  it('skips an unchanged explicit selection and propagates selection failures', async () => {
    const { changeSelection, command, execution } = await setup();
    await command.execute('default', execution);
    expect(changeSelection).not.toHaveBeenCalled();
    expect(execution.session.appendCustomEntry).not.toHaveBeenCalled();
    changeSelection.mockRejectedValueOnce(new Error('Selection was not applied'));
    await expect(command.execute('web', execution)).rejects.toThrow('Selection was not applied');
    expect(execution.session.appendCustomEntry).not.toHaveBeenCalled();
  });

  it('exposes only its two guides, and no domain blob, then disposes every contribution', async () => {
    const { resources, execution, dispose, disposed } = await setup();
    // po/domain-config is gone: `domains` is already carried by po/config.
    // Registration order across routed files is the host's; the set is the contract.
    expect(resources.map((resource) => resource.name).sort()).toEqual([
      'codemode-how-to-plugins',
      'help-how-to-domain',
    ]);
    expect(await resources.find((resource) => resource.name === 'help-how-to-domain')!.read(execution)).toContain(
      'help-how-to-domain',
    );
    await dispose?.();
    expect(disposed).toHaveBeenCalledTimes(3);
  });
});
