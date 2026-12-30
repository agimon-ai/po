import { composeDirectHarnessRequestOptions } from '@agimon-ai/po-core/childRuntime';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';

import { createMcpServerRoot } from '../../../default/po-mcp/src/extensions/workspaces/sessions/(backend)/_lib/serverRoot.edge';
import { cloudBrowserSession } from '../src/composition/browserSession';
import { WEB_ONLY_PACKAGES } from '../src/composition/composedPackages';
import { DoExecutionEnv } from '../src/composition/platform';
import { sessionPackageAllowed } from '../src/composition/pluginAdmission';
import { remoteChildTools } from '../src/composition/remoteChildSession';
import { edgePackageEntries, loadEdgePackages } from '../src/composition/serverPackages';
import { cloudVoiceEnabled } from '../src/composition/voiceSpeech';

// Substitute only the build-time importer table. Load real package exports through the Cloud loader.
vi.mock('virtual:po-server-packages', async () => {
  const { COMPOSED_PACKAGES } = await import('../src/composition/composedPackages');
  return {
    default: Object.fromEntries(COMPOSED_PACKAGES.map((name) => [name, () => import(name + '/extensions/server')])),
    contentRevisions: { '@agimon-ai/po-mcp': 'a'.repeat(64) },
    localePacks: {},
    packageLocales: {},
  };
});

describe('Cloud Copilot runtime', () => {
  it('loads the host MCP importer without a build revision', async () => {
    const entry = edgePackageEntries(true, true).find((item) => item.packageName === '@agimon-ai/po-mcp')!;
    const packages = await loadEdgePackages('session', () => {}, [{ ...entry, contentRevision: null }]);
    expect(packages[0]?.plugin.name).toBe(entry.packageName);
  });

  it.each([{ url: '@agimon-ai/po-read' }, { module: '@agimon-ai/po-read' }])(
    'rejects altered protected MCP declarations: %j',
    async (change) => {
      const entry = edgePackageEntries(true, true).find((item) => item.packageName === '@agimon-ai/po-mcp')!;
      await expect(
        loadEdgePackages(
          'session',
          (message) => {
            throw new Error(message);
          },
          [{ ...entry, ...change }],
        ),
      ).rejects.toThrow('Unverified protected package source');
    },
  );

  it.each([
    ['read', 'session', 'tools'],
    ['grep', 'session', 'tools'],
    ['edit', 'session', 'tools'],
    ['file-edit', 'session', 'hooks'],
    ['goal', 'session', 'commands'],
    ['task', 'session', 'tools'],
    ['audit-trail', 'session', 'resources'],
    ['autocompact', 'session', 'hooks'],
    ['log', 'session', 'tools'],
    ['space', 'host', 'api'],
    ['prompt', 'session', 'commands'],
    ['calendar', 'session', 'tools'],
    ['mcp', 'session', 'commands'],
    ['runner', 'session', 'tools'],
    ['voice', 'session', 'tools'],
    ['browse', 'session', 'channels'],
  ] as const)('loads po-%s %s %s', async (id, scope, kind) => {
    const name = '@agimon-ai/po-' + id;
    const entries = edgePackageEntries(true, true).filter((e) => e.packageName === name);
    const loaded = await loadEdgePackages(
      scope,
      (message) => {
        throw new Error(message);
      },
      entries,
    );
    expect(loaded.map((p) => p.plugin.name)).toEqual([name]);
    expect(loaded[0]?.plugin[scope]?.contributions).toHaveProperty([kind, 0]);
  });
  it.each(['template-advanced', 'template-desktop', 'template-elegant', 'backdrop-bamboo'])(
    'exposes po-%s only on the web',
    async (id) => {
      const name = '@agimon-ai/po-' + id;
      expect(WEB_ONLY_PACKAGES).toContain(name);
      expect(edgePackageEntries(true, true).map((e) => e.packageName)).not.toContain(name);
      const { webPlugin } = await import(name + '/extensions/web');
      expect(webPlugin.packageName).toBe(name);
      if (id === 'backdrop-bamboo')
        expect(webPlugin.host.fills).toContainEqual(expect.objectContaining({ slot: 'backdrop', id: 'bamboo' }));
      else
        for (const scope of ['host', 'workspace', 'session'])
          expect(webPlugin[scope].templates).toContainEqual(expect.objectContaining({ id: 'po-' + id }));
    },
  );
  it('rejects local MCP server creation even for the main agent', async () => {
    const root = createMcpServerRoot();
    try {
      expect(root.value.testServerTool.mainAgentOnly).toBe(true);
      await expect(root.value.testServerTool.execute()).rejects.toThrow('Node host');
    } finally {
      await root.onDispose();
    }
  });
  it.each([
    ['off', false, false],
    ['off', true, false],
    ['on', false, false],
    ['on', true, true],
  ] as const)('flag %s with binding %s', (flag, bound, enabled) => {
    const voice = cloudVoiceEnabled({ PO_CLOUD_VOICE: flag, ...(bound ? { AI: { run: vi.fn() } } : {}) });
    const browser = cloudBrowserSession(
      { PO_CLOUD_WEB: flag, ...(bound ? { BROWSER: { fetch: vi.fn() } } : {}) } as Parameters<
        typeof cloudBrowserSession
      >[0],
      undefined,
      'session',
      { get: vi.fn(), put: vi.fn(), delete: vi.fn() },
    );
    const names = edgePackageEntries(voice, false).map((e) => e.packageName);
    const browsing = edgePackageEntries(false, !!browser).map((e) => e.packageName);
    expect(names).not.toContain('@agimon-ai/po-browse');
    expect(browsing).not.toContain('@agimon-ai/po-voice');
    expect(names.includes('@agimon-ai/po-voice')).toBe(enabled);
    expect(browsing.includes('@agimon-ai/po-browse')).toBe(enabled);
  });
  it.each([false, true])('runner with shell bound: %s', async (bound) => {
    const exec = vi.fn().mockResolvedValue({ ok: true, value: { exitCode: 0 } });
    const env = new DoExecutionEnv(
      {} as ConstructorParameters<typeof DoExecutionEnv>[0],
      '/workspace',
      bound ? { exec, cleanup: vi.fn() } : undefined,
    );
    const result = await env.exec('pwd', undefined, BACKGROUND_CONTEXT);
    expect(result.ok ? result.value.exitCode : result.error.code).toBe(bound ? 0 : 'shell_unavailable');
    expect(exec).toHaveBeenCalledTimes(bound ? 1 : 0);
  });
});

describe('Cloud subagent capability limits', () => {
  it('withholds parent-only packages and inherited exclusions without dropping read', () => {
    const inactive = new Set(['@agimon-ai/po-grep']);
    const selected = (child: boolean) =>
      edgePackageEntries()
        .map((entry) => entry.packageName)
        .filter((name) => sessionPackageAllowed(name, inactive, child));
    const main = selected(false);
    const child = selected(true);
    expect(main).not.toContain('@agimon-ai/po-grep');
    expect(child).not.toContain('@agimon-ai/po-grep');
    expect(child).toContain('@agimon-ai/po-read');
    for (const id of ['calendar', 'task', 'routine', 'wake']) {
      expect(main).toContain('@agimon-ai/po-' + id);
      expect(child).not.toContain('@agimon-ai/po-' + id);
    }
  });
  const request = {
    runId: 'run',
    parentSessionId: 'parent',
    scope: { rootSessionId: 'parent', scopeKey: 'test' },
    source: { kind: 'fresh' },
    agent: 'reader',
    task: 'read',
    cwd: '/workspace',
    environment: {},
  } as const;
  it.each([true, false])('intersects parent and role limits on code-mode operations (fresh: %s)', (fresh) => {
    const tools = ['exec', 'discover'].map((name) => ({
      name,
      description: name,
      parameters: Type.Object({}),
      execute: vi.fn(),
    }));
    const denied = new Set(['edit']);
    let allowed: (name: string) => boolean = () => false;
    const policy = composeDirectHarnessRequestOptions(
      { ...request, tools: ['read', 'grep', 'edit'], excludeTools: ['grep'], requireCodeMode: true },
      undefined,
      fresh,
      {
        tools,
        codeMode: { bounded: true, operations: ['read', 'grep', 'edit'] },
        allows: (name) => !denied.has(name),
        bindChild: (_names, binding) => {
          if (binding) allowed = binding.childAllows;
          return tools;
        },
      },
    );
    expect(policy.codeModeOperations).toEqual(['read']);
    expect(policy.tools?.map((t) => t.name).sort()).toEqual(['discover', 'exec']);
    expect(allowed('read')).toBe(true);
    expect(allowed('grep')).toBe(false);
    expect(allowed('edit')).toBe(false);
    denied.add('read');
    expect(allowed('read')).toBe(false);
  });
  it('does not lend parent tools to a disconnected child', async () => {
    const tools = remoteChildTools(
      {
        ...request,
        allowedTools: ['intercom'],
        parentTools: [{ name: 'intercom', description: 'report', parameters: {} }],
        intercom: true,
      },
      () => undefined,
    );
    expect(tools.map((t) => t.name)).toEqual(['intercom']);
    await expect(tools[0]!.execute('call', {}, undefined, undefined, {} as never)).rejects.toThrow(
      'parent session is not connected',
    );
  });
});
