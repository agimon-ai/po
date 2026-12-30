import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin as planServerPlugin } from '../../../generated/server';
import { PLAN_MODES_CONTRACT } from '../../../src/services/planModes';
import { WorkspaceEngine } from '../../../src/services/workspaceEngine';
import { installPlan, type InstalledPlan } from '../../_lib/installPlan';

const installed: InstalledPlan[] = [];
afterEach(async () => {
  for (const plan of installed.splice(0).reverse()) await plan.close();
});

function agent(): PoHeadlessHostService {
  return {
    context: {
      sessionId: 'plan-plugin-test',
      repoRoot: '/repo',
      environment: {},
      selection: { preset: 'p', activeLayers: [], domains: [], state: {} },
      session: { entries: async () => [], appendCustomEntry: async () => undefined },
      client: { request: vi.fn(), notify: vi.fn(), setStatus: vi.fn() },
    },
    assertActive: vi.fn(),
    forOwner() {
      return this;
    },
    subscribeSelection: () => () => undefined,
    registerToolRestriction: () => ({ dispose: () => undefined }),
    registerResource: () => ({ dispose: () => undefined }),
    registerTool: () => ({ dispose: () => undefined }),
    registerHook: () => ({ dispose: () => undefined }),
    registerActivity(activity: { start(): (() => void) | void }) {
      const stop = activity.start();
      return { dispose: () => stop?.() };
    },
    registerCommand: () => ({ dispose: () => undefined }),
  } as unknown as PoHeadlessHostService;
}

async function install(...args: Parameters<typeof installPlan>) {
  const plan = await installPlan(...args);
  installed.push(plan);
  return plan;
}

describe('planServerPlugin', () => {
  it('waits for the headless host at session scope only', () => {
    expect(planServerPlugin.injects.session).toContain(PoHeadlessHost);
    expect(planServerPlugin.injects.host ?? []).not.toContain(PoHeadlessHost);
  });

  it('registers the plan API and the plan modes API in a hub-less session scope', async () => {
    const plan = await install({ level: 'session', agent: agent() });
    expect(plan.registered.map((candidate) => candidate.basePath).sort()).toEqual(['plan-modes', 'plans']);
  });

  it('leases one workspace reader across sessions and keeps it after sibling close', async () => {
    const workspace = await install({ level: 'workspace' });
    const engine = workspace.scope.resolve(WorkspaceEngine)!;
    const read = vi.spyOn(engine.repository, 'current');
    const open = () => install({ level: 'session', parent: workspace.scope, agent: agent() });
    const first = await open();
    const second = await open();
    const get = async (plan: InstalledPlan, sessionId: string) => {
      const handler = plan.registered
        .find((api) => api.basePath === 'plans')!
        .start({ scope: 'session', homeDirectory: '/home/test', sessionId, onNotice: () => undefined });
      try {
        const response = await handler.fetch(new Request('http://host/current'));
        await response.text();
        return response;
      } finally {
        handler.close();
      }
    };
    expect((await get(first, 'first')).status).toBe(404);
    await first.uninstall();
    expect((await get(second, 'second')).status).toBe(404);
    expect(read.mock.calls.map(([options]) => options.sessionId)).toEqual(['first', 'second']);
  });

  it('unregisters both APIs on disposal', async () => {
    const plan = await install({ level: 'session', agent: agent() });
    await plan.uninstall();
    expect(plan.disposed.count).toBe(2);
    expect(plan.registered).toEqual([]);
  });

  it('mounts only the plan modes API in host scope and shares the host plan modes', async () => {
    const plan = await install({ level: 'host' });
    expect(plan.registered.map((candidate) => candidate.basePath)).toEqual(['plan-modes']);
    expect(plan.scope.resolve(PLAN_MODES_CONTRACT)?.shared).toBe(true);
    await plan.uninstall();
    expect(plan.scope.resolve(PLAN_MODES_CONTRACT)).toBeUndefined();
  });
});
