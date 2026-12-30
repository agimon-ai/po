import { defineRoot, type PoEffectServerPlugin, defineEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { openHostScope } from '../helpers/effectPlugin';
const { default: task } = await vi.importActual<{ default: PoEffectServerPlugin }>(
  '../../../../../layers/agent/po-task/generated/server',
);
const { default: team } = await vi.importActual<{ default: PoEffectServerPlugin }>(
  '../../../../../layers/agent/po-team/generated/server',
);
const { default: plan } = await vi.importActual<{ default: PoEffectServerPlugin }>(
  '../../../../modes/po-plan/generated/server',
);
const { default: config } = await vi.importActual<{ default: PoEffectServerPlugin }>(
  '../../../../foundations/po-config/generated/server',
);
const { default: profile } = await vi.importActual<{ default: PoEffectServerPlugin }>(
  '../../../../foundations/po-profile/generated/server',
);
const { default: domain } = await vi.importActual<{ default: PoEffectServerPlugin }>(
  '../../../../foundations/po-domain/generated/server',
);
const { default: skill } = await vi.importActual<{ default: PoEffectServerPlugin }>(
  '../../../../foundations/po-skill/generated/server',
);
const { default: mcp } = await vi.importActual<{ default: PoEffectServerPlugin }>(
  '../../../../default/po-mcp/generated/server',
);
const { default: artifact } = await vi.importActual<{ default: PoEffectServerPlugin }>(
  '../../../../foundations/po-artifact/generated/server',
);
const McpEngine = mcp.provides!.workspace![0]!;
const ConfigWorkspaceEngine = config.provides!.workspace!.find((t) => t.po.id === 'po/config-engine')!;
type DescriptorEngine = { describe(server: string, tool: string): object };
type ProjectionEngine = { projection(input: object): { getSnapshot(): object } };
const { McpCatalog } = await vi.importActual<{
  McpCatalog: new (
    input: undefined,
    engine: unknown,
  ) => { seed(input: object): void; resolveToolSelectors(input: string[]): unknown[] };
}>('../../../../default/po-mcp/src/services/mcpCatalog');

// Retain production workspace roots and published contracts, without starting agent runtimes or routes.
const packages = [task, team, plan, config, profile, domain, skill, mcp].map((plugin) =>
  defineEffectServerPlugin({
    name: plugin.name,
    provides: { workspace: plugin.provides!.workspace! },
    workspace: { roots: plugin.workspace!.roots, contributions: {} },
    session: { roots: [], contributions: {} },
  }),
);
const engines = packages
  .flatMap((plugin) => plugin.provides!.workspace!)
  .filter((tag) => !tag.po.id.startsWith('po/workspace-config'));

async function open(parent: PoServerScope, level: 'workspace' | 'session', sessionId?: string) {
  const scope = await PoServerScope.open(level, parent);
  const homeDirectory = '/home/test';
  await scope.serve({
    host: {
      scope: level,
      context: {
        scope: level,
        homeDirectory,
        environment: {},
        cwd: '/repo',
        workspaceRoot: '/repo',
        sessionId,
        onNotice() {},
      },
    } as unknown as PoServerHostService,
    platform: createNodePlatform({ homeDirectory }),
  });
  return scope;
}
async function install(scope: PoServerScope) {
  const failures: string[] = [];
  await scope.install(packages, { onPackageFailed: (f) => failures.push(f.reason) });
  expect(failures).toEqual([]);
}
it('shares production workspace engines across siblings and retains them after one session closes', async () => {
  const host = await openHostScope({ homeDirectory: '/home/test', packages: [artifact] });
  try {
    const workspace = await open(host, 'workspace');
    await install(workspace);
    const a = await open(workspace, 'session', 'a');
    const b = await open(workspace, 'session', 'b');
    await Promise.all([install(a), install(b)]);
    expect(engines.map((tag) => tag.po.id)).toContain('po/task/repository');
    const artifacts = artifact.provides!.host![0]!;
    expect(host.resolve(artifacts)).toBeDefined();
    expect(a.resolve(artifacts)).toBe(host.resolve(artifacts));
    expect(b.resolve(artifacts)).toBe(host.resolve(artifacts));
    for (const tag of engines) {
      const value = workspace.resolve(tag);
      expect(value, tag.key).toBeDefined();
      expect(a.resolve(tag)).toBe(value);
      expect(b.resolve(tag)).toBe(value);
      expect(() => host.resolve(tag)).toThrow(/cannot see/);
    }
    const projection = {
      version: 1,
      enabled: true,
      fingerprint: 'same',
      repoRoot: '/repo',
      stagingDirectory: '/run',
      sources: [],
    } as const;
    const first = (a.resolve(ConfigWorkspaceEngine) as ProjectionEngine).projection({
      sessionId: 'a',
      generation: '1',
      projection,
    });
    const second = (b.resolve(ConfigWorkspaceEngine) as ProjectionEngine).projection({
      sessionId: 'b',
      generation: '2',
      projection,
    });
    expect(second).toMatchObject({ sessionId: 'b', generation: '2' });
    expect(second.getSnapshot()).toBe(first.getSnapshot());
    const descriptor = (a.resolve(McpEngine) as DescriptorEngine).describe('docs', 'get');
    const catalog = (scope: PoServerScope, visibility: string) => {
      const result = new McpCatalog(undefined, scope.resolve(McpEngine)!);
      result.seed({
        servers: [
          { name: 'docs', tools: [{ name: 'get', inputSchema: {}, _meta: { ui: { visibility: [visibility] } } }] },
        ],
      });
      return result;
    };
    const visible = catalog(a, 'model');
    const hidden = catalog(b, 'app');
    expect(visible.resolveToolSelectors(['*'])).toHaveLength(1);
    expect(hidden.resolveToolSelectors(['*'])).toEqual([]);
    await a.dispose();
    expect((b.resolve(McpEngine) as DescriptorEngine).describe('docs', 'get')).toBe(descriptor);
    expect(hidden.resolveToolSelectors(['*'])).toEqual([]);
  } finally {
    await host.dispose();
  }
});
it('isolates local fallback engines until the workspace takes ownership', async () => {
  const host = await openHostScope({ homeDirectory: '/home/test' });
  try {
    const workspace = await open(host, 'workspace');
    const a = await open(workspace, 'session', 'a');
    const b = await open(workspace, 'session', 'b');
    await install(a);
    await install(b);
    for (const tag of engines) {
      expect(workspace.resolve(tag)).toBeUndefined();
      expect(a.resolve(tag)).toBeDefined();
      expect(b.resolve(tag)).toBeDefined();
      expect(a.resolve(tag)).not.toBe(b.resolve(tag));
    }
    const old = a.resolve(McpEngine)!;
    await install(workspace);
    expect(a.resolve(McpEngine)).not.toBe(old);
    for (const tag of engines) {
      expect(workspace.resolve(tag)).toBeDefined();
      expect(a.resolve(tag)).toBe(workspace.resolve(tag));
      expect(b.resolve(tag)).toBe(workspace.resolve(tag));
    }
  } finally {
    await host.dispose();
  }
});
it('refreshes both MCP followers on workspace reload and releases each generation once', async () => {
  const host = await openHostScope({ homeDirectory: '/home/test' });
  const built: unknown[] = [];
  const closed: unknown[] = [];
  const seen: unknown[] = [];
  const provider = defineEffectServerPlugin({
    name: mcp.name,
    provides: { workspace: mcp.provides!.workspace! },
    workspace: {
      roots: [
        ...mcp.workspace!.roots,
        defineRoot(
          Effect.gen(function* () {
            const engine = yield* McpEngine;
            built.push(engine);
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                closed.push(engine);
              }),
            );
          }),
        ),
      ],
      contributions: {},
    },
    session: {
      roots: [
        defineRoot(
          Effect.gen(function* () {
            seen.push(yield* McpEngine);
          }),
          { inject: [McpEngine] },
        ),
      ],
      contributions: {},
    },
  });
  try {
    const workspace = await open(host, 'workspace');
    await workspace.install([provider]);
    const a = await open(workspace, 'session', 'a');
    const b = await open(workspace, 'session', 'b');
    await a.install([provider]);
    await b.install([provider]);
    const old = workspace.resolve(McpEngine)!;
    expect(built).toEqual([old]);
    expect(seen).toEqual([old, old]);
    await (workspace as unknown as { reload(packages: PoEffectServerPlugin[]): Promise<void> }).reload([
      { ...provider },
    ]);
    const current = workspace.resolve(McpEngine)!;
    expect(current).not.toBe(old);
    expect(built).toEqual([old, current]);
    expect(seen).toEqual([old, old, current, current]);
    await a.dispose();
    expect(b.resolve(McpEngine)).toBe(current);
    await expect.poll(() => closed).toEqual([old]);
  } finally {
    await host.dispose();
  }
  expect(closed).toEqual(built);
});
