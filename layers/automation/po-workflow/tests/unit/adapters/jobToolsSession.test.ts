import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessHostService, PoHeadlessResource } from '@agimon-ai/po-core/headless';
import type { PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { PO_WORKFLOW_CONTEXT_CONTRACT, type PoWorkflowContextService } from '@agimon-ai/po-core/workflow';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { openWorkflowSession } from '../../helpers/workflowScopes';

vi.mock('../../../src/services/serverRuntime', async () => {
  const { Layer } = await import('effect');
  const { WorkflowSessionRuntime } = await import('../../../src/services/workflowLayers');
  return {
    WorkflowSessionRuntimeLayer: () =>
      Layer.succeed(WorkflowSessionRuntime, {
        attach: async () => async () => {},
        onDispose: async () => {},
        onStart: async () => {},
        activities: [],
        api: [],
        tools: [],
        commands: [],
        hooks: [],
        resources: [],
      }),
  };
});
vi.mock(import('../../../src/services/workflowTracker'), async (original) => ({
  ...(await original()),
  mountWorkflowTracker: async () => async () => {},
}));

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(managed = true, codeMode = true) {
  const directory = await mkdtemp(join(tmpdir(), 'workflow-tools-session-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'SKILL.md'), '# Session tools\nUse jobTools.current.');
  await writeFile(
    join(directory, 'index.mjs'),
    `
    export default ({ workflow }) => ({
      name: 'jobTools', summary: 'Read the managed job.',
      declarations: 'declare const jobTools: { current(): Promise<string> };',
      bind: () => ({ current: async () => workflow.job })
    });
  `,
  );
  const namespaces = new Map<string, PoCodemodeNamespace>();
  const codemode: PoCodemodeService = {
    register: (_source, namespace) => {
      namespaces.set(namespace.name, namespace);
      return { dispose: () => namespaces.delete(namespace.name) };
    },
    list: () => [...namespaces.values()],
    subscribe: () => () => {},
    registerScripts: () => ({ dispose: () => {} }),
    listScripts: () => [],
  };
  const resources: PoHeadlessResource[] = [];
  const registration = () => ({ dispose: () => {} });
  const agent = {
    forOwner: () => agent,
    context: { sessionId: 'managed-step', session: {} },
    registerResource: (resource: PoHeadlessResource) => {
      resources.push(resource);
      return { dispose: () => resources.splice(resources.indexOf(resource), 1) };
    },
    registerTool: registration,
    registerCommand: registration,
    registerHook: registration,
    registerToolRestriction: registration,
    registerActivity: registration,
  } as unknown as PoHeadlessHostService;
  const serverHost = {
    scope: 'session',
    context: {
      scope: 'session',
      cwd: directory,
      homeDirectory: directory,
      environment: { HOME: directory, WORKFLOW_PHASE: 'job', WORKFLOW_TOOLS: directory },
      onNotice: () => undefined,
    },
    registerApi: () => ({ mounted: true, dispose: () => {} }),
    registerChannel: () => ({ mounted: true, dispose: () => {} }),
    registerMethod: () => ({ mounted: true, dispose: () => {} }),
    mounted: () => [],
    mountedChannels: () => [],
  } as unknown as PoServerHostService;
  const scopes = await openWorkflowSession({
    serverHost,
    directory,
    agent,
    bind: async (session) => {
      if (codeMode) await session.bind(PO_CODEMODE_CONTRACT, codemode);
      if (managed)
        await session.bind(PO_WORKFLOW_CONTEXT_CONTRACT, {
          config: { workflow: { jobs: { report: { tools: directory, steps: [] } } } },
          job: 'report',
          jobEnvironment: { WORKFLOW_PHASE: 'job' },
          stepEnvironment: {},
        } as unknown as PoWorkflowContextService);
    },
  });
  cleanups.push(() => scopes.dispose());
  // Only the job-tools skill is under test; the package's static guides mount in every session.
  const jobResources = () => resources.filter(({ name }) => name === 'workflow-job-tools');
  return { scopes, directory, namespaces, resources: { list: jobResources } };
}

describe('managed workflow step tools', () => {
  it('awaits native tools and skill before returning the session root and withdraws both on disposal', async () => {
    const test = await fixture();
    await test.scopes.install();
    const namespace = test.namespaces.get('jobTools');
    expect(namespace?.declarations).toContain('current');
    expect(test.resources.list()).toMatchObject([{ name: 'workflow-job-tools', pinned: true }]);
    const signal = new AbortController().signal;
    const methods = namespace!.bind({ sessionId: 'managed-step', signal, onDispose: () => {} });
    const current = methods.current as () => Promise<string>;
    expect(await current()).toBe('report');
    await test.scopes.session.dispose();
    expect(test.namespaces.size).toBe(0);
    expect(test.resources.list()).toHaveLength(0);
    await expect(current()).rejects.toThrow(/aborted|disposed/);
  });

  it('does not mount tools from an ordinary session or spoofed environment', async () => {
    const test = await fixture(false);
    await test.scopes.install();
    expect(test.namespaces.size).toBe(0);
    expect(test.resources.list()).toHaveLength(0);
  });

  it('fails the managed root clearly when selected tools lack code mode', async () => {
    const test = await fixture(true, false);
    await expect(test.scopes.install()).rejects.toThrow('requires code mode');
    expect(test.resources.list()).toHaveLength(0);
  });

  it('propagates native module errors instead of returning a root without its selected tools', async () => {
    const test = await fixture();
    await rm(join(test.directory, 'index.mjs'));
    const error = await test.scopes.install().catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('Cannot load workflow jobTools');
    expect(message).toMatch(/Cannot find module|ERR_MODULE_NOT_FOUND|ENOENT/);
    expect(message).not.toMatch(/WORKFLOW_HOST_UNSUPPORTED|admitted ModuleLoader/);
    expect(test.namespaces.size).toBe(0);
    expect(test.resources.list()).toHaveLength(0);
  });
});
