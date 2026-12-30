import { readFile } from 'node:fs/promises';

import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_PACKAGE_RESOURCE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PoServerScope,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import { Context, Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createLogServerRoot } from '../../../src/extensions/workspaces/sessions/(backend)/_lib/serverRoot';
import logsinkGuide from '../../../src/extensions/workspaces/sessions/(backend)/resource/codemode-how-to-logsink.server';
import helpGuide from '../../../src/extensions/workspaces/sessions/(backend)/resource/help-how-to-log.server';
import logRoot from '../../../src/extensions/workspaces/sessions/(backend)/root.server';
import agentIssues from '../../../src/extensions/workspaces/sessions/(backend)/tool/logsink_agent_issues.server';
import metrics from '../../../src/extensions/workspaces/sessions/(backend)/tool/logsink_metrics.server';
import search from '../../../src/extensions/workspaces/sessions/(backend)/tool/logsink_search.server';
import services from '../../../src/extensions/workspaces/sessions/(backend)/tool/logsink_services.server';
import stats from '../../../src/extensions/workspaces/sessions/(backend)/tool/logsink_stats.server';
import status from '../../../src/extensions/workspaces/sessions/(backend)/tool/logsink_status.server';
import trace from '../../../src/extensions/workspaces/sessions/(backend)/tool/logsink_trace.server';
import usage from '../../../src/extensions/workspaces/sessions/(backend)/tool/logsink_usage.server';
import { LOGSINK_TOOL_NAMES } from '../../../src/schemas/logsink';
import { buildSurface, openEffect } from '../../helpers/effectRoot';

vi.mock('../../../src/services/serverTelemetry', () => ({
  createServerTelemetry: () => Effect.succeed({ activities: [] }),
}));

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(sessionId: string | undefined = 'log-session') {
  const scope = await PoServerScope.open('session');
  cleanups.push(() => scope.dispose());
  const restrictionDispose = vi.fn();
  const registerToolRestriction = vi.fn(() => ({ dispose: restrictionDispose }));
  const agent = {
    context: { sessionId, cwd: '/repo', environment: {}, selection: { state: { mode: [] } } },
    assertActive: vi.fn(),
    registerToolRestriction,
  } as unknown as PoHeadlessHostService;
  const host = { context: { homeDirectory: '/host-home' } } as unknown as PoServerHostService;
  const context = Context.make(PoHeadlessHost, agent).pipe(
    Context.add(PO_SERVER_HOST_CONTRACT, host),
    Context.add(PO_SERVER_SCOPE_CONTRACT, scope.service()),
    Context.add(PoInvocation, { runExit: (program) => Effect.runPromiseExit(program) }),
  );
  return { scope, context, registerToolRestriction, restrictionDispose };
}

async function mount(f: Awaited<ReturnType<typeof fixture>>) {
  const root = await openEffect(createLogServerRoot, f.context as Context.Context<unknown>);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await root.close();
  };
  cleanups.push(close);
  return { value: root.value, close };
}

function registry() {
  const namespaces: PoCodemodeNamespace[] = [];
  const dispose = vi.fn();
  const register = vi.fn((_source: string, namespace: PoCodemodeNamespace) => {
    namespaces.push(namespace);
    return { dispose };
  });
  const service = { register } as unknown as PoCodemodeService;
  return { service, register, namespaces, dispose };
}

describe('Log Sink session plugin contributions', () => {
  it('keeps fallback tools available while code mode is absent', async () => {
    const f = await fixture();
    const root = await mount(f);
    const routes = [status, search, agentIssues, trace, stats, services, metrics, usage];
    const tools = await Promise.all(
      routes.map((route) => buildSurface(route, Context.make(logRoot.tag, root.value) as Context.Context<unknown>)),
    );
    expect(tools.map((tool) => tool.name)).toEqual(LOGSINK_TOOL_NAMES);
    for (const tool of tools) {
      expect(tool).not.toHaveProperty('when');
      expect(tool.parameters).toMatchObject({ type: 'object', additionalProperties: false });
    }
    expect(f.registerToolRestriction).not.toHaveBeenCalled();
  });

  it('registers on late code-mode arrival and restores only its covered tools on disposal', async () => {
    const f = await fixture();
    const code = registry();
    const root = await mount(f);
    expect(code.register).not.toHaveBeenCalled();
    await f.scope.bind(PO_CODEMODE_CONTRACT, code.service);
    await vi.waitFor(() => expect(code.register).toHaveBeenCalledTimes(1));
    expect(code.register).toHaveBeenCalledWith('@agimon-ai/po-log', expect.objectContaining({ name: 'logsink' }));
    expect(f.registerToolRestriction).toHaveBeenCalledExactlyOnceWith({ excludedTools: LOGSINK_TOOL_NAMES });
    await root.close();
    expect(code.dispose).toHaveBeenCalledTimes(1);
    expect(f.restrictionDispose).toHaveBeenCalledTimes(1);
  });

  it('binds separate namespace instances to separate owning sessions', async () => {
    const first = await fixture('first');
    const second = await fixture('second');
    const firstCode = registry();
    const secondCode = registry();
    await first.scope.bind(PO_CODEMODE_CONTRACT, firstCode.service);
    await second.scope.bind(PO_CODEMODE_CONTRACT, secondCode.service);
    const firstRoot = await mount(first);
    await mount(second);
    await vi.waitFor(() => expect(firstCode.namespaces).toHaveLength(1));
    await vi.waitFor(() => expect(secondCode.namespaces).toHaveLength(1));
    expect(firstCode.namespaces[0]).not.toBe(secondCode.namespaces[0]);
    expect(() =>
      firstCode.namespaces[0]!.bind({ sessionId: 'second', signal: new AbortController().signal, onDispose: () => {} }),
    ).toThrow('another session');
    await firstRoot.close();
    expect(firstCode.dispose).toHaveBeenCalledTimes(1);
    expect(secondCode.dispose).not.toHaveBeenCalled();
  });

  it('mounts without a session id without contributing an unusable namespace', async () => {
    const f = await fixture('');
    const code = registry();
    await f.scope.bind(PO_CODEMODE_CONTRACT, code.service);
    const root = await mount(f);
    expect(root.value.logQueries).toBeUndefined();
    expect(code.register).not.toHaveBeenCalled();
    expect(f.registerToolRestriction).not.toHaveBeenCalled();
  });

  it('keeps the code-mode guide pinned and ungated while the Help guide stays gated', async () => {
    const logsink = await buildSurface(
      logsinkGuide,
      Context.make(PO_PACKAGE_RESOURCE_CONTRACT, nodePackageResource) as Context.Context<unknown>,
    );
    const help = await buildSurface(
      helpGuide,
      Context.make(PO_PACKAGE_RESOURCE_CONTRACT, nodePackageResource) as Context.Context<unknown>,
    );
    expect(logsink).toMatchObject({ name: 'codemode-how-to-logsink', kind: 'skill', pinned: true });
    expect(logsink).not.toHaveProperty('when');
    expect(await logsink.read()).toContain('logsink.agentIssues');
    expect(help).toMatchObject({ name: 'help-how-to-log', kind: 'skill', when: PO_HELP_WHEN });
    const llms = await readFile(new URL('../../../llms.txt', import.meta.url), 'utf8');
    const manifest = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8')) as {
      files: string[];
    };
    expect(llms).toContain('./src/prompts/codemode-how-to-logsink/SKILL.md');
    expect(llms).toContain('./src/prompts/help-how-to-log/SKILL.md');
    expect(manifest.files).toEqual(expect.arrayContaining(['src/prompts', 'llms.txt']));
  });
});
