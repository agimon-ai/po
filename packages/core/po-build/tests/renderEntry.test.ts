import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';

import { afterEach, describe, expect, it } from 'vitest';

import { renderMcpEntry, renderNativeEntry, renderServerEntry, renderWebEntry } from '../src/services/renderEntry';
import { resolveTarget } from '../src/services/resolveTarget';
import { scanExtensions } from '../src/services/scan';

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const EMPTY = 'export default {};\n';

const OPTIONS = {
  packageName: '@agimon-ai/po-plan',
  pluginId: 'plan',
  root: 'src/extensions',
  entryDir: 'generated',
};

function packageWith(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-render-'));
  created.push(dir);
  for (const relative of Object.keys(files)) {
    const absolute = path.join(dir, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, files[relative] as string);
  }
  return dir;
}

/**
 * Contributions are emitted as getters so the host builds them after services
 * mount. That is an ordering device, and every assertion below is about which
 * contribution landed where, so the getter is folded away here. One test
 * asserts the emitted form itself.
 */
function fields(source: string): string {
  return source.replaceAll(/get (\w+)\(\): [^{]+\{ return (.*?); \},/gu, '$1: $2,');
}

function raw(files: Record<string, string>): { server: string; web: string } {
  const graph = scanExtensions({ packageDir: packageWith(files) });
  expect(graph.notices).toEqual([]);
  return {
    server: renderServerEntry(resolveTarget(graph, 'server'), OPTIONS),
    web: renderWebEntry(resolveTarget(graph, 'web'), OPTIONS),
  };
}

function render(files: Record<string, string>): { server: string; web: string } {
  const entries = raw(files);
  return { server: fields(entries.server), web: fields(entries.web) };
}

/**
 * Every delimiter the generator opens is closed again.
 *
 * Not a parser: TypeScript 7 exposes its own only under `unstable/`, which is
 * not worth depending on here. Full syntax validation happens where it counts,
 * when tsdown compiles a migrated package's generated entries.
 */
function parses(source: string): boolean {
  const pairs: Readonly<Record<string, string>> = { ')': '(', ']': '[', '}': '{' };
  const stack: string[] = [];
  // Strings in the emitted source never contain a delimiter, so a raw scan is enough.
  for (const character of source.replaceAll(/'[^']*'/gu, "''")) {
    if (character === '(' || character === '[' || character === '{') stack.push(character);
    else if (pairs[character] !== undefined && stack.pop() !== pairs[character]) return false;
  }
  return stack.length === 0;
}

describe('renderMcpEntry', () => {
  it('emits UI resources only on the dedicated remote surface', () => {
    const files = {
      'src/extensions/workspaces/sessions/(backend)/tool/show_session.mcp.ts': EMPTY,
      'src/extensions/workspaces/sessions/(backend)/resource/session-view.mcp.ts': EMPTY,
    };
    const graph = scanExtensions({ packageDir: packageWith(files) });
    expect(graph.notices).toEqual([]);
    const mcp = renderMcpEntry(resolveTarget(graph, 'mcp'), OPTIONS);
    expect(mcp).toContain('uiResources');
    expect(mcp).toContain('resource/session-view.mcp');
    expect(mcp).toContain('tool/show_session.mcp');
    expect(mcp).toContain('satisfies PoMcpSessionPlugin');
    for (const source of Object.values(raw(files))) {
      expect(source).not.toContain('session-view.mcp');
      expect(source).not.toContain('show_session.mcp');
    }
  });
});

/** Evaluates a server entry with pass-through helpers, so assertions read its data instead of its spelling. */
function evaluate(server: string): Record<string, unknown> {
  const tag = (gate: string) => () => (value: unknown) => ({ [gate]: value });
  return runInNewContext(
    `${stripTypeScriptTypes(
      server
        .replace(/^import [\s\S]*?;$/gmu, '')
        .replaceAll('export const ', 'const ')
        .replace('export default serverPlugin;', ''),
    )}\nserverPlugin;`,
    new Proxy(
      {
        defineEffectServerPlugin: (value: unknown) => value,
        asContribution: (value: unknown) => value,
        withIdentity: (identity: object, value: unknown) => ({ identity, value }),
        gateAt: tag('at'),
        gateRoot: tag('root'),
        gateProvides: tag('provides'),
      } as Record<string, unknown>,
      // Every routed import resolves to its own identifier, so the shape names the file it came from.
      {
        get: (target, key) => (typeof key === 'string' && !(key in target) ? key : target[key as string]),
        has: () => true,
      },
    ),
  ) as Record<string, unknown>;
}

describe('renderServerEntry', () => {
  it('lists each level with only what its own folder declares, and leaves composing levels to the host', () => {
    const { server } = raw({
      'src/extensions/(backend)/channel/tasks.server.ts': EMPTY,
      'src/extensions/workspaces/sessions/(backend)/tool/grep.server.ts': EMPTY,
    });
    expect(evaluate(server)).toEqual({
      name: '@agimon-ai/po-plan',
      host: {
        roots: [],
        contributions: { channels: [{ at: { identity: { frameType: 'tasks' }, value: 'channelTasks' } }] },
      },
      session: {
        roots: [],
        contributions: { tools: [{ at: { identity: { name: 'grep' }, value: 'toolGrep' } }] },
      },
    });
    expect(parses(server)).toBe(true);
  });

  it('gates each surface by every enclosing root and each root by the roots outside it', () => {
    const { server } = raw({
      'src/extensions/(backend)/root.server.ts': EMPTY,
      'src/extensions/workspaces/sessions/(backend)/root.server.ts': EMPTY,
      'src/extensions/workspaces/sessions/(backend)/tool/plan.server.ts': EMPTY,
    });
    expect(server).toContain("roots: [gateRoot<never, 'host'>()(rootHost)],");
    expect(server).toContain("roots: [gateRoot<PoRootGrants<typeof rootHost, 'host'>, 'session'>()(rootSession)],");
    expect(server).toContain(
      "tools: [gateAt<PoRootGrants<typeof rootHost, 'host'> | PoRootGrants<typeof rootSession, 'session'>>()(",
    );
    expect(server).toContain('type PoRootGrants');
    expect(server).not.toContain('workspace:');
  });

  it('gates each contract by the roots of its level and keeps it out of the contributions', () => {
    const { server } = raw({
      'src/extensions/(backend)/root.server.ts': EMPTY,
      'src/extensions/(backend)/contract/runner-runtime.server.ts': EMPTY,
    });
    expect(server).toContain(
      "import contractRunnerRuntime from '../src/extensions/(backend)/contract/runner-runtime.server';",
    );
    expect(server).toContain(
      "  provides: {\n    host: [gateProvides<PoRootGrants<typeof rootHost, 'host'>>()(contractRunnerRuntime)],\n  },",
    );
    expect(server.match(/contractRunnerRuntime/gu)).toHaveLength(2);
  });

  it('imports only the helpers it calls', () => {
    const { server } = raw({});
    expect(server).toContain("import { defineEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';");
    expect(evaluate(server)).toEqual({ name: '@agimon-ai/po-plan' });
  });

  it('names the server plugin after the package and exports it as the default', () => {
    const { server } = raw({ 'src/extensions/(backend)/tool/grep.server.ts': EMPTY });
    expect(server).toContain('export const serverPlugin = defineEffectServerPlugin({');
    expect(server).toContain("name: '@agimon-ai/po-plan',");
    expect(server).toContain('export default serverPlugin;');
  });

  it('refuses an escape hatch, which has no Effect form', () => {
    const resolution = resolveTarget(scanExtensions({ packageDir: packageWith({}) }), 'server');
    const hatch = {
      file: 'src/extensions/(backend)/extra.server.ts',
    } as (typeof resolution.contributions)[number]['entry'];
    expect(() => renderServerEntry({ ...resolution, escapeHatches: [hatch] }, OPTIONS)).toThrow('escape hatch');
  });
});

describe('renderWebEntry', () => {
  it('places each contribution at its declared scope and does not cascade', () => {
    const { web } = render({
      'src/extensions/(frontend)/setting/account.web.tsx': EMPTY,
      'src/extensions/workspaces/sessions/(frontend)/tab/PlanPanel.web.tsx': EMPTY,
    });
    expect(web.match(/settingsSections: \[/gu)).toHaveLength(1);
    expect(web.match(/tabs: \[/gu)).toHaveLength(1);
    expect(web).toContain('host: {');
    expect(web).toContain('session: {');
    expect(parses(web)).toBe(true);
  });

  it('exports webPlugin under the plugin id', () => {
    const { web } = render({ 'src/extensions/(frontend)/tab/PlanPanel.web.tsx': EMPTY });
    expect(web).toContain('export const webPlugin = defineWebPlugin({');
    expect(web).toContain("id: 'plan',");
  });

  it('never resolves a frontend export, because a component is a function too', () => {
    // The cockpit builds its definition as data and starts it separately, so
    // there is no mount context. Resolving anyway would call any export that
    // happens to be a function, which every React component is.
    const { web } = render({ 'src/extensions/(frontend)/tab/PlanPanel.web.tsx': EMPTY });
    expect(web).not.toContain('at(');
    expect(web).not.toContain('const at =');
    expect(web).not.toContain('context');
    expect(web).toContain("tabs: [via({ id: 'plan-panel' }, tabPlanPanel)]");
    expect(parses(web)).toBe(true);
  });

  it('sends a fill into a host region by naming that region as its slot', () => {
    const { web } = render({ 'src/extensions/workspaces/sessions/(frontend)/fill/PlanRail.rail.web.tsx': EMPTY });
    expect(web).toContain("fills: [via({ slot: 'rail', id: 'plan-rail' }, ");
    expect(parses(web)).toBe(true);
  });
});

describe('renderNativeEntry', () => {
  function native(files: Record<string, string>): { native: string; web: string } {
    const graph = scanExtensions({ packageDir: packageWith(files) });
    expect(graph.notices).toEqual([]);
    return {
      native: renderNativeEntry(resolveTarget(graph, 'native'), OPTIONS),
      web: renderWebEntry(resolveTarget(graph, 'web'), OPTIONS),
    };
  }

  it('exports nativePlugin from the native SDK under the plugin id', () => {
    const entries = native({ 'src/extensions/workspaces/sessions/(frontend)/tool/write-plan.native.tsx': EMPTY });
    expect(entries.native).toContain(
      "import { defineNativePlugin, type WebPluginContributions } from '@agimon-ai/po-core/native';",
    );
    expect(entries.native).toContain('export const nativePlugin = defineNativePlugin({');
    expect(entries.native).toContain("id: 'plan',");
    expect(entries.native).not.toContain('@agimon-ai/po-core/web');
    expect(parses(entries.native)).toBe(true);
  });

  it('derives the same frontend identity as the cockpit, and never resolves an export', () => {
    const entries = native({
      'src/extensions/workspaces/sessions/(frontend)/tool/write-plan.native.tsx': EMPTY,
      'src/extensions/workspaces/sessions/(frontend)/fill/Tasks.activity.tasks.native.tsx': EMPTY,
      'src/extensions/workspaces/sessions/(frontend)/channel/task-graph.native.ts': EMPTY,
    });
    const source = fields(entries.native);
    expect(source).toContain("toolRenderers: [via({ tools: ['write_plan'] }, ");
    expect(source).toContain("fills: [via({ slot: 'activity.tasks', id: 'tasks' }, ");
    expect(source).toContain("channels: [via({ channel: 'task_graph' }, ");
    expect(source).not.toContain('at(');
    expect(source).not.toContain('context');
    expect(entries.native).toContain("get toolRenderers(): WebPluginContributions['toolRenderers']");
  });

  it('keeps native and web files out of each other entry', () => {
    const entries = native({
      'src/extensions/workspaces/sessions/(frontend)/tool/write-plan.native.tsx': EMPTY,
      'src/extensions/workspaces/sessions/(frontend)/tab/PlanPanel.web.tsx': EMPTY,
    });
    expect(entries.native).toContain('tool/write-plan.native');
    expect(entries.native).not.toContain('PlanPanel.web');
    expect(entries.web).toContain('tab/PlanPanel.web');
    expect(entries.web).not.toContain('write-plan.native');
  });

  it('routes native docks into dockFaces without importing their DOM counterparts', () => {
    const entries = native({
      'src/extensions/workspaces/sessions/(frontend)/dock/overview.native.tsx': EMPTY,
      'src/extensions/workspaces/sessions/(frontend)/dock/overview.web.tsx': EMPTY,
    });
    expect(fields(entries.native)).toContain("dockFaces: [via({ id: 'overview' }, ");
    expect(entries.native).toContain('dock/overview.native');
    expect(entries.native).not.toContain('overview.web');
    expect(entries.native).toContain("get dockFaces(): WebPluginContributions['dockFaces']");
    expect(fields(entries.web)).toContain("dockFaces: [via({ id: 'overview' }, ");
    expect(entries.web).not.toContain('overview.native');
    expect(parses(entries.native)).toBe(true);
  });

  it('routes a native template into nativeTemplates, never the cockpit templates field', () => {
    const entries = native({
      'src/extensions/(frontend)/template/po-template-advanced.native.ts': EMPTY,
      'src/extensions/(frontend)/template/po-template-advanced.web.ts': EMPTY,
    });
    expect(fields(entries.native)).toContain("nativeTemplates: [via({ id: 'po-template-advanced' }, ");
    expect(entries.native).not.toContain('templates: [');
    expect(fields(entries.web)).toContain("templates: [via({ id: 'po-template-advanced' }, ");
    expect(entries.web).not.toContain('nativeTemplates');
  });

  it('routes a native message action into userMessageActions, never contextActions', () => {
    const entries = native({
      'src/extensions/workspaces/sessions/(frontend)/action/save.message.native.ts': EMPTY,
      'src/extensions/workspaces/sessions/(frontend)/action/save.message.web.ts': EMPTY,
    });
    expect(fields(entries.native)).toContain("userMessageActions: [via({ id: 'save' }, ");
    expect(entries.native).toContain('action/save.message.native');
    expect(entries.native).not.toContain('save.message.web');
    expect(entries.native).not.toContain('contextActions');
    expect(fields(entries.web)).toContain("userMessageActions: [via({ id: 'save' }, ");
    expect(entries.web).not.toContain('save.message.native');
  });
});

describe('routed cardinality', () => {
  it('identifies an optional route like any other and leaves dropping an absent one to the host', () => {
    const OPTIONAL = "export default defineRoutedContribution({}, { cardinality: 'optional' });\n";
    const { server } = raw({ 'src/extensions/(backend)/hook/session-start.server.ts': OPTIONAL });
    expect(evaluate(server)).toMatchObject({
      host: { contributions: { hooks: [{ at: { identity: { event: 'session_start' }, value: 'hookSessionStart' } }] } },
    });
  });

  it('does not turn an absent optional route into a path-named placeholder', () => {
    const graph = scanExtensions({
      packageDir: packageWith({
        'src/extensions/workspaces/sessions/(backend)/tool/computer-state.mcp.ts':
          "export default defineRoutedContribution(() => undefined, { cardinality: 'optional' });\n",
      }),
    });
    const mcp = renderMcpEntry(resolveTarget(graph, 'mcp'), OPTIONS);
    const helper = mcp.match(/const via = [\s\S]*?\n\};\n/u)?.[0];
    if (!helper) throw new Error('The emitted identity helper is missing.');
    const via = runInNewContext(`${stripTypeScriptTypes(helper)}\nvia;`) as (
      identity: object,
      value: unknown,
    ) => unknown;
    expect(via({ name: 'computer_state' }, undefined)).toBeUndefined();
    const read = () => {
      throw new Error('A metadata registration must not read a body');
    };
    expect(via({ name: 'skill' }, { kind: 'skill', read, relations: [{ kind: 'requires', skill: 'first' }] })).toEqual({
      name: 'skill',
      kind: 'skill',
      read,
      relations: [{ kind: 'requires', skill: 'first', evidence: 'declared' }],
    });
    expect(via({ name: 'derived' }, { name: 'authored', execute: 'fixture' })).toEqual({
      name: 'authored',
      execute: 'fixture',
    });
  });

  it('gives a many route no path identity, because the value is its own container', () => {
    const MANY = "export default defineRoutedContribution([], { cardinality: 'many' });\n";
    const { server } = raw({ 'src/extensions/(backend)/resource/discovered.server.ts': MANY });
    expect(server).toContain('resources: [gateAt<never>()(asContribution(resourceDiscovered))],');
    expect(server).not.toContain('withIdentity');
  });
});

describe('identity derived from the path', () => {
  it('binds a tool renderer to the tool its filename names', () => {
    const { web } = render({ 'src/extensions/(frontend)/tool/write-plan.web.tsx': EMPTY });
    expect(web).toContain("toolRenderers: [via({ tools: ['write_plan'] }, ");
  });

  it('names backend surfaces from the filename: snake case tools and hooks, kebab case commands', () => {
    // A command name reaches registerCommand verbatim, so a snake-cased one would
    // publish /subagents_doctor and nobody would find it.
    const { server } = raw({
      'src/extensions/(backend)/tool/write-plan.server.ts': EMPTY,
      'src/extensions/(backend)/command/subagents-doctor.server.ts': EMPTY,
      'src/extensions/(backend)/hook/session-start.server.ts': EMPTY,
    });
    expect(server).toContain("withIdentity({ name: 'write_plan' }, asContribution(toolWritePlan))");
    expect(server).toContain("withIdentity({ name: 'subagents-doctor' }, asContribution(commandSubagentsDoctor))");
    expect(server).toContain("withIdentity({ event: 'session_start' }, asContribution(hookSessionStart))");
  });

  it('does not wrap a cockpit channel in a factory, unlike the server one', () => {
    // `channels` means two different things: the server array holds
    // () => PoHubChannel, the cockpit array holds the contribution itself.
    const { web } = render({ 'src/extensions/(frontend)/channel/tasks.web.ts': EMPTY });
    expect(web).toContain("channels: [via({ channel: 'tasks' }, channelTasks)]");
    expect(web).not.toContain('channelTasks()');
  });

  it('namespaces a declared slot under the plugin id', () => {
    const { web } = render({ 'src/extensions/(frontend)/slot/actions.web.ts': EMPTY });
    expect(web).toContain("slots: [via({ slot: 'plan.actions' }, ");
  });

  it('gives a fill into another plugin slot both the slot and an id', () => {
    const { web } = render({ 'src/extensions/(frontend)/fill/PlanRef.task.detail.web.tsx': EMPTY });
    expect(web).toContain("fills: [via({ slot: 'task.detail', id: 'plan-ref' }, ");
  });

  it('names an activity group slot exactly as the cockpit spells it', () => {
    const { web } = render({ 'src/extensions/(frontend)/fill/PlanSection.activity.plan.web.tsx': EMPTY });
    expect(web).toContain("fills: [via({ slot: 'activity.plan', id: 'plan-section' }, ");
  });

  it('kebab-cases a PascalCase component filename into an id', () => {
    const { web } = render({ 'src/extensions/(frontend)/tab/PlanPanel.web.tsx': EMPTY });
    expect(web).toContain("tabs: [via({ id: 'plan-panel' }, ");
  });

  it('declares the helpers without a generic trailing comma, which oxfmt strips from a .ts file', () => {
    // The generated entries are always .ts, so `<T,>` is the .tsx-only spelling
    // and oxfmt rewrites it to `<T>`. Emitting it would make every build dirty
    // the tree and fail `oxfmt --check` in the same package's lint target.
    const { server, web } = render({
      'src/extensions/(backend)/tool/write-plan.server.ts': EMPTY,
      'src/extensions/(frontend)/tab/PlanPanel.web.tsx': EMPTY,
    });
    for (const entry of [server, web]) expect(entry).not.toContain('<T,>');
  });
});

describe('scope roots', () => {
  it('refuses a contract under a mode gate', () => {
    const graph = scanExtensions({
      packageDir: packageWith({ 'src/extensions/(backend)/mode/plan/contract/runtime.server.ts': EMPTY }),
    });
    const resolution = resolveTarget(graph, 'server');
    expect(resolution.contracts).toEqual([]);
    expect(resolution.notices).toEqual([
      expect.objectContaining({ message: 'a contract belongs to its level and cannot sit under a gate' }),
    ]);
  });

  it('does not repeat an outer declaration at an inner level, so the host decides shadowing', () => {
    const { server } = raw({
      'src/extensions/(backend)/tool/narrate.server.ts': EMPTY,
      'src/extensions/workspaces/sessions/(backend)/tool/narrate.server.ts': EMPTY,
    });
    expect(evaluate(server)).toMatchObject({
      host: { contributions: { tools: [{ at: { value: 'toolNarrate' } }] } },
      session: { contributions: { tools: [{ at: { value: 'toolNarrate2' } }] } },
    });
    expect(server).not.toContain('workspace:');
  });
  it('reports a root on the frontend, which has no mount context to construct from', () => {
    const graph = scanExtensions({ packageDir: packageWith({ 'src/extensions/(frontend)/root.web.tsx': EMPTY }) });
    const { notices, roots } = resolveTarget(graph, 'web');
    expect(roots).toEqual([]);
    expect(notices[0]?.message).toContain('backend file');
  });
});

describe('every generated entry', () => {
  it('gives colliding filenames distinct identifiers', () => {
    const { server } = render({
      'src/extensions/(backend)/tool/grep.server.ts': EMPTY,
      'src/extensions/workspaces/(backend)/tool/grep.server.ts': EMPTY,
    });
    const identifiers = [...server.matchAll(/^import (\w+) from/gmu)].map((match) => match[1]);
    expect(new Set(identifiers).size).toBe(identifiers.length);
    expect(parses(server)).toBe(true);
  });

  it('carries the do-not-edit header', () => {
    const rendered = render({ 'src/extensions/(backend)/tool/grep.server.ts': EMPTY });
    for (const source of Object.values(rendered)) expect(source.startsWith('// Generated by')).toBe(true);
  });

  it('is byte-identical across repeated renders of the same tree', () => {
    const files = {
      'src/extensions/(backend)/tool/a.server.ts': EMPTY,
      'src/extensions/(backend)/tool/b.server.ts': EMPTY,
      'src/extensions/workspaces/sessions/(frontend)/tab/P.web.tsx': EMPTY,
    };
    expect(render(files)).toEqual(render(files));
  });
});

it('renders a host theme on web and native under its filename, and refuses one below host', () => {
  const graph = scanExtensions({
    packageDir: packageWith({
      'src/extensions/(frontend)/theme/aurora.web.ts': EMPTY,
      'src/extensions/(frontend)/theme/aurora.native.ts': EMPTY,
      'src/extensions/workspaces/sessions/(frontend)/theme/local.web.ts': EMPTY,
    }),
  });
  for (const output of [
    renderWebEntry(resolveTarget(graph, 'web'), OPTIONS),
    renderNativeEntry(resolveTarget(graph, 'native'), OPTIONS),
  ]) {
    expect(output).toContain('themes');
    expect(output).toContain("name: 'aurora'");
    expect(output).not.toContain("name: 'local'");
    expect(parses(output)).toBe(true);
  }
});

it('scans and renders a frontend provider as a singleton without invoking it', () => {
  const graph = scanExtensions({
    packageDir: packageWith({
      'src/extensions/(frontend)/provider/App.web.tsx': EMPTY,
      'src/extensions/(frontend)/provider/App.native.tsx': EMPTY,
    }),
  });
  expect(graph.notices).toEqual([]);
  for (const output of [
    renderWebEntry(resolveTarget(graph, 'web'), OPTIONS),
    renderNativeEntry(resolveTarget(graph, 'native'), OPTIONS),
  ]) {
    expect(output).toContain('provider:');
    expect(output).not.toContain('provider: [');
    expect(output).toContain('host: {');
    expect(parses(output)).toBe(true);
  }
});
