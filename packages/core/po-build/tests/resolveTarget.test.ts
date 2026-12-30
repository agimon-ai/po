import { describe, expect, it } from 'vitest';

import { resolveTarget } from '../src/services/resolveTarget';
import type { BuildTarget } from '../src/services/resolveTarget/type';
import type { ExtensionEntry, ExtensionGraph, ExtensionSide } from '../src/types/extensionGraph';

function entry(partial: Partial<ExtensionEntry> & { file: string; side: ExtensionSide }): ExtensionEntry {
  return {
    scope: 'session',
    gates: [],
    surface: 'tool',
    route: [],
    name: 'thing',
    target: undefined,
    platform: undefined,
    role: 'contribution' as const,
    ...partial,
  };
}

function graphOf(entries: readonly ExtensionEntry[]): ExtensionGraph {
  return { root: 'src/extensions', entries, notices: [] };
}

function fieldsFor(graph: ExtensionGraph, target: BuildTarget): string[] {
  return resolveTarget(graph, target)
    .contributions.map((contribution) => contribution.field)
    .sort();
}

describe('resolveTarget', () => {
  it('sends backend files to the server, and frontend files to the web', () => {
    const graph = graphOf([
      entry({ file: 'a', side: 'backend', surface: 'tool', name: 'grep' }),
      entry({ file: 'b', side: 'frontend', surface: 'tab', name: 'Panel' }),
    ]);
    expect(resolveTarget(graph, 'server').contributions.map((c) => c.entry.file)).toEqual(['a']);
    expect(resolveTarget(graph, 'web').contributions.map((c) => c.entry.file)).toEqual(['b']);
  });

  it('keeps a gated server file but reports that its folder does not gate it on the server', () => {
    const graph = graphOf([
      entry({ file: 'a', side: 'backend', gates: [{ kind: 'mode', id: 'plan' }], surface: 'tool', name: 'write' }),
    ]);
    const server = resolveTarget(graph, 'server');
    expect(server.contributions.map((c) => c.entry.file)).toEqual(['a']);
    expect(server.notices).toEqual([
      { path: 'a', message: 'the server mounts this for every session; mode/plan/ does not gate it' },
    ]);
    expect(resolveTarget(graph, 'mcp').notices).toEqual([]);
  });

  it('selects only explicit MCP declarations, without a platformless fallback', () => {
    const graph = graphOf([
      entry({ file: 'server', side: 'backend', surface: 'tool', name: 'grep', platform: 'server' }),
      entry({ file: 'mcp-tool', side: 'backend', surface: 'tool', name: 'grep', platform: 'mcp' }),
      entry({ file: 'mcp-skill', side: 'backend', surface: 'skill', name: 'guide', platform: 'mcp' }),
      entry({ file: 'mcp-resource', side: 'backend', surface: 'resource', name: 'session-view', platform: 'mcp' }),
      entry({ file: 'neutral', side: 'backend', surface: 'tool', name: 'read' }),
    ]);
    expect(resolveTarget(graph, 'mcp').contributions.map((contribution) => contribution.entry.file)).toEqual([
      'mcp-tool',
      'mcp-skill',
      'mcp-resource',
    ]);
    expect(fieldsFor(graph, 'mcp')).toEqual(['skills', 'tools', 'uiResources']);
    expect(resolveTarget(graph, 'server').contributions.map((contribution) => contribution.entry.file)).toEqual([
      'server',
      'neutral',
    ]);
  });

  it('maps one surface to a different field per host', () => {
    const tool = graphOf([entry({ file: 'a', side: 'backend', surface: 'tool' })]);
    expect(fieldsFor(tool, 'server')).toEqual(['tools']);

    const hook = graphOf([entry({ file: 'a', side: 'backend', surface: 'hook', name: 'session-start' })]);
    expect(fieldsFor(hook, 'server')).toEqual(['hooks']);

    const renderer = graphOf([entry({ file: 'a', side: 'frontend', surface: 'tool' })]);
    expect(fieldsFor(renderer, 'web')).toEqual(['toolRenderers']);
  });

  it('skips a surface the host does not have, without complaining', () => {
    const graph = graphOf([entry({ file: 'a', side: 'backend', surface: 'api', name: 'route', platform: 'mcp' })]);
    const mcp = resolveTarget(graph, 'mcp');
    expect(mcp.contributions).toEqual([]);
    expect(mcp.notices).toEqual([]);
  });

  it('emits native selection axes and diagnoses unsupported native surfaces', () => {
    const graph = graphOf([
      entry({
        file: 'profile.native.ts',
        side: 'frontend',
        surface: 'selection-axis',
        name: 'profile',
        platform: 'native',
      }),
      entry({ file: 'save.native.ts', side: 'frontend', surface: 'action', name: 'save', platform: 'native' }),
      entry({ file: 'cache.native.ts', side: 'frontend', surface: 'store', name: 'cache', platform: 'native' }),
      entry({ file: 'save.web.ts', side: 'frontend', surface: 'action', name: 'save', platform: 'web' }),
    ]);
    const native = resolveTarget(graph, 'native');
    expect(native.contributions.map(({ field, entry }) => [field, entry.file])).toEqual([
      ['selectionAxes', 'profile.native.ts'],
    ]);
    expect(native.notices).toEqual([
      { path: 'save.native.ts', message: 'action/save is not supported by the native host' },
    ]);
  });

  it('lets a platform file replace its neutral sibling, and only for that platform', () => {
    const graph = graphOf([
      entry({ file: 'neutral', side: 'backend', name: 'grep' }),
      entry({ file: 'mcp-only', side: 'backend', name: 'grep', platform: 'mcp' }),
    ]);
    expect(resolveTarget(graph, 'mcp').contributions.map((c) => c.entry.file)).toEqual(['mcp-only']);
    expect(resolveTarget(graph, 'server').contributions.map((c) => c.entry.file)).toEqual(['neutral']);
  });

  it('resolves the same way whichever order the files are scanned in', () => {
    const forward = graphOf([
      entry({ file: 'neutral', side: 'backend', name: 'grep' }),
      entry({ file: 'mcp-only', side: 'backend', name: 'grep', platform: 'mcp' }),
    ]);
    const reverse = graphOf([...forward.entries].reverse());
    expect(resolveTarget(reverse, 'mcp').contributions.map((c) => c.entry.file)).toEqual(['mcp-only']);
    expect(resolveTarget(reverse, 'server').contributions.map((c) => c.entry.file)).toEqual(['neutral']);
  });

  it('keeps two contributions apart when only their gate differs', () => {
    const graph = graphOf([
      entry({ file: 'ungated', side: 'backend', name: 'grep' }),
      entry({ file: 'gated', side: 'backend', name: 'grep', gates: [{ kind: 'mode', id: 'plan' }] }),
    ]);
    expect(resolveTarget(graph, 'server').contributions).toHaveLength(2);
  });

  it('notices a genuine duplicate and keeps the first', () => {
    const graph = graphOf([
      entry({ file: 'first', side: 'backend', name: 'grep', platform: 'server' }),
      entry({ file: 'second', side: 'backend', name: 'grep', platform: 'server' }),
    ]);
    const resolved = resolveTarget(graph, 'server');
    expect(resolved.contributions.map((c) => c.entry.file)).toEqual(['first']);
    expect(resolved.notices[0]?.message).toContain('the first one wins');
  });

  it('sends every fill to one array, whatever slot it names', () => {
    // The cockpit declares its own regions as slots, so a host region and
    // another plugin's slot are the same thing to the build tooling.
    for (const target of ['context', 'rail', 'overlay', 'activity', 'activity.plan', 'task.detail']) {
      const graph = graphOf([entry({ file: target, side: 'frontend', surface: 'fill', target })]);
      expect(fieldsFor(graph, 'web')).toEqual(['fills']);
    }
  });

  it('picks the settings shape from the filename target, defaulting to a section', () => {
    const section = graphOf([entry({ file: 'a', side: 'frontend', surface: 'setting' })]);
    const panel = graphOf([entry({ file: 'b', side: 'frontend', surface: 'setting', target: 'panel' })]);
    expect(fieldsFor(section, 'web')).toEqual(['settingsSections']);
    expect(fieldsFor(panel, 'web')).toEqual(['settingsPanels']);
  });

  it('picks the action shape from the filename target, defaulting to a context action', () => {
    const context = graphOf([entry({ file: 'a', side: 'frontend', surface: 'action' })]);
    const message = graphOf([entry({ file: 'b', side: 'frontend', surface: 'action', target: 'message' })]);
    expect(fieldsFor(context, 'web')).toEqual(['contextActions']);
    expect(fieldsFor(message, 'web')).toEqual(['userMessageActions']);
  });

  it('routes only the native message action shape, and reports the context shapes', () => {
    const native = (file: string, target?: string) =>
      entry({ file, side: 'frontend', surface: 'action', name: file, target, platform: 'native' });
    const resolved = resolveTarget(
      graphOf([native('message', 'message'), native('context', 'context'), native('unnamed'), native('other', 'file')]),
      'native',
    );
    expect(resolved.contributions.map(({ field, entry }) => [field, entry.file])).toEqual([
      ['userMessageActions', 'message'],
    ]);
    expect(resolved.notices.map((notice) => notice.message)).toEqual([
      'action/context is not supported by the native host',
      'action/unnamed is not supported by the native host',
      'action/other is not supported by the native host',
    ]);
  });

  it('collects escape hatches separately from surfaces', () => {
    const graph = graphOf([
      entry({
        file: 'extra.server.ts',
        side: 'backend',
        surface: undefined,
        name: 'extra',
        role: 'escape-hatch' as const,
        platform: 'server',
      }),
      entry({ file: 'tool.ts', side: 'backend' }),
    ]);
    const resolved = resolveTarget(graph, 'server');
    expect(resolved.escapeHatches.map((e) => e.file)).toEqual(['extra.server.ts']);
    expect(resolved.contributions.map((c) => c.entry.file)).toEqual(['tool.ts']);
  });

  it('sends only files naming native to the native app, without a platformless fallback', () => {
    const graph = graphOf([
      entry({ file: 'web', side: 'frontend', surface: 'tool', name: 'task', platform: 'web' }),
      entry({ file: 'native', side: 'frontend', surface: 'tool', name: 'task', platform: 'native' }),
      entry({ file: 'neutral', side: 'frontend', surface: 'tab', name: 'Panel' }),
      entry({ file: 'backend', side: 'backend', surface: 'tool', name: 'task', platform: 'server' }),
    ]);
    expect(resolveTarget(graph, 'native').contributions.map((c) => c.entry.file)).toEqual(['native']);
    expect(
      resolveTarget(graph, 'web')
        .contributions.map((c) => c.entry.file)
        .sort(),
    ).toEqual(['neutral', 'web']);
  });

  it('maps native surfaces onto the cockpit fields the shared registry reads', () => {
    const native = (surface: string, name = 'thing', target?: string) =>
      entry({ file: `${surface}-${name}`, side: 'frontend', surface, name, target, platform: 'native' });
    const graph = graphOf([
      native('tool', 'task'),
      native('tab', 'Panel'),
      native('slot', 'detail'),
      native('fill', 'Tasks', 'activity.tasks'),
      native('channel', 'task-graph'),
      native('activity-group', 'tasks'),
      native('file-links', 'files'),
      native('setting', 'account'),
      native('lifecycle', 'start'),
    ]);
    expect(fieldsFor(graph, 'native')).toEqual([
      'activityGroups',
      'channels',
      'fileLinks',
      'fills',
      'settingsSections',
      'slots',
      'start',
      'tabs',
      'toolRenderers',
    ]);
  });

  it('skips native surfaces the app has no field for, and applies the frontend lifecycle and setting rules', () => {
    const native = (surface: string, name = 'thing', target?: string) =>
      entry({ file: `${surface}-${name}`, side: 'frontend', surface, name, target, platform: 'native' });
    expect(fieldsFor(graphOf([native('store'), native('command'), native('action')]), 'native')).toEqual([]);
    expect(fieldsFor(graphOf([native('lifecycle', 'stop')]), 'native')).toEqual([]);
    expect(fieldsFor(graphOf([native('setting', 'account', 'panel')]), 'native')).toEqual(['settingsPanels']);
  });

  it('never sends a native file to the cockpit', () => {
    const graph = graphOf([entry({ file: 'native', side: 'frontend', surface: 'tab', platform: 'native' })]);
    expect(resolveTarget(graph, 'web').contributions).toEqual([]);
  });

  it('drops a surface that is published but registers nothing', () => {
    const graph = graphOf([
      entry({ file: 'a', side: 'frontend', surface: 'store' }),
      entry({ file: 'b', side: 'frontend', surface: 'api', name: 'route' }),
    ]);
    expect(resolveTarget(graph, 'web').contributions).toEqual([]);
  });
});

it('routes frontend providers only at host scope on web and native', () => {
  for (const platform of ['web', 'native'] as const) {
    const graph = graphOf(
      ['host', 'workspace', 'session'].map((scope) =>
        entry({
          file: `${scope}/provider/App.${platform}.tsx`,
          side: 'frontend',
          surface: 'provider',
          scope: scope as ExtensionEntry['scope'],
          platform,
        }),
      ),
    );
    const result = resolveTarget(graph, platform);
    expect(result.contributions.map(({ entry, field }) => [entry.scope, field])).toEqual([['host', 'provider']]);
  }
});
