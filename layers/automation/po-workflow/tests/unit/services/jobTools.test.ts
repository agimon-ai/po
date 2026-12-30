import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeNamespace, PoCodemodeRun, PoCodemodeService } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessResource } from '@agimon-ai/po-core/headless';
import type { PoWorkflowContextService } from '@agimon-ai/po-core/workflow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadJobTools, mountJobTools, selectJobTools } from '../../../src/services/jobTools';
import type { WorkflowJobToolsOptions } from '../../../src/services/jobTools/type';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const MODULE = `
export const approval = { increment: { requirement: 'human', describe: input => ({ title: 'Increment', summary: String(input.by) }) } };
export default context => {
  let count = 0;
  const shared = { value: 1 };
  return {
    name: 'jobTools', summary: 'Count for this job.',
    declarations: 'declare const jobTools: { increment(input: { by: number }): Promise<{ count: number; sessionId: string; cwd: string; job: string }>; snapshot(): Promise<{ value: number }>; mutate(input: { value: number }): Promise<{ value: number }>; wait(): Promise<never>; invalidResult(): Promise<never> };',
    approval,
    bind(run) {
      return {
        async increment(input) {
          if (!input || typeof input.by !== 'number') throw new Error('by must be a number');
          run.signal.throwIfAborted();
          count += input.by;
          return { count, sessionId: context.sessionId, cwd: context.cwd, job: context.workflow.job };
        },
        async snapshot() { return shared; },
        async mutate(input) { input.value = 99; return input; },
        async wait() {
          return new Promise((resolve, reject) => {
            run.signal.addEventListener('abort', () => reject(run.signal.reason), { once: true });
          });
        },
        async invalidResult() { return { value: undefined }; }
      };
    }
  };
};`;

type Methods = Record<string, (...args: unknown[]) => Promise<unknown>>;
let directory: string;
let runtime: ReturnType<typeof createTestWorkflowRuntime>;
let cleanups: (() => void | Promise<void>)[];

function workflowContext(
  workflow: Record<string, unknown> = {},
  phase = 'job',
  job = 'build',
): PoWorkflowContextService {
  return {
    run: { runId: 'run-id', ownerSessionId: 'owner', runKey: 'run-key', registryWorkspace: '/registry' },
    job,
    step: 'build-step',
    attempt: 1,
    config: {
      definition: { source: 'local', key: 'workflow.yml' },
      revision: 'revision-1',
      workflow: { jobs: {}, ...workflow },
    },
    jobEnvironment: { WORKFLOW_PHASE: phase, TOOLS_PATH: '/untrusted-job-path' },
    stepEnvironment: { WORKFLOW_PHASE: phase, TOOLS_PATH: '/untrusted-step-path' },
    state: { readConfig: async () => undefined, readState: async () => undefined, subscribe: () => () => {} },
  };
}

function options(folder = directory, sessionId = 'session-a'): WorkflowJobToolsOptions {
  return {
    directory: folder,
    sessionId,
    cwd: directory,
    workflow: workflowContext(),
    fs: runtime.fs,
    shell: runtime.shell,
    workflowHost: runtime.workflowHost,
    signal: new AbortController().signal,
  };
}

function execution(sessionId = 'session-a') {
  const controller = new AbortController();
  const disposers: (() => void | Promise<void>)[] = [];
  const run: PoCodemodeRun = { sessionId, signal: controller.signal, onDispose: (dispose) => disposers.push(dispose) };
  const dispose = async () => {
    for (const cleanup of disposers.splice(0).reverse()) await cleanup();
  };
  cleanups.push(dispose);
  return { run, controller, dispose };
}

async function fixture(folder = directory, source = MODULE, skill = '# Job tools\nUse increment for this job only.') {
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'index.mjs'), source);
  await writeFile(join(folder, 'SKILL.md'), skill);
}

async function load(input = options()) {
  const tools = await loadJobTools(input);
  cleanups.push(() => tools.dispose());
  return tools;
}

function registry() {
  const namespaces: PoCodemodeNamespace[] = [];
  const dispose = vi.fn(() => namespaces.splice(0));
  const codemode: PoCodemodeService = {
    register: vi.fn((_source, namespace) => {
      namespaces.push(namespace);
      return { dispose };
    }),
    list: () => namespaces,
    registerScripts: vi.fn(() => ({ dispose: vi.fn() })),
    listScripts: () => [],
    subscribe: () => () => {},
  };
  return { codemode, namespaces, dispose };
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'workflow-job-tools-'));
  runtime = createTestWorkflowRuntime({
    cwd: directory,
    homeDirectory: directory,
    temporaryDirectory: directory,
    baseEnvironment: {},
  });
  cleanups = [];
});
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  await rm(directory, { recursive: true, force: true });
});

it('checks discovery for a loaded job module', async () => {
  await fixture();
  const tools = await load();
  assertCodemodeContract({
    namespace: tools.namespace,
    run: execution().run,
    examples: `
 const count: number = (await jobTools.increment({by:2})).count;
 // @ts-expect-error increments require a number
 await jobTools.increment({by:'2'});
 `,
  });
});
describe('workflow jobTools', () => {
  it('passes runtime acceptance only to trusted consumer factories and refuses missing/stale authority', async () => {
    const source = `export default context => ({
      name: 'jobTools', summary: 'Create only from accepted artifacts.',
      declarations: 'declare const jobTools: { accepted(input: { job: string }): Promise<{ revision: string; artifacts: Record<string,string> }> };',
      bind: () => ({ async accepted(input) {
        if (!context.acceptedArtifacts) throw new Error('Acceptance capability unavailable');
        return await context.acceptedArtifacts(input);
      } })
    });`;
    await fixture(directory, source);
    const acceptedArtifacts = vi.fn(async () => ({
      revision: 'reviewed',
      artifacts: { 'BRIEFS.md': 'accepted bytes' },
    }));
    const consumer = options();
    const tools = await load({
      ...consumer,
      workflow: { ...consumer.workflow, children: { role: 'consumer', acceptedArtifacts } },
    });
    const methods = tools.namespace.bind(execution().run) as Methods;
    assertCodemodeContract({ namespace: tools.namespace, run: execution().run });
    expect(await methods.accepted({ job: 'brief' })).toEqual({
      revision: 'reviewed',
      artifacts: { 'BRIEFS.md': 'accepted bytes' },
    });
    expect(acceptedArtifacts).toHaveBeenCalledWith({ job: 'brief' });
    await expect(methods.accepted({ job: 'brief', accepted: true })).rejects.toThrow();
    acceptedArtifacts.mockRejectedValueOnce(new Error('Artifact revision changed'));
    await expect(methods.accepted({ job: 'brief' })).rejects.toThrow('Artifact revision changed');
    const ordinary = await load();
    await expect((ordinary.namespace.bind(execution().run) as Methods).accepted({ job: 'brief' })).rejects.toThrow(
      'capability unavailable',
    );
    const lead = options();
    const leadTools = await load({
      ...lead,
      workflow: { ...lead.workflow, children: { role: 'lead', acceptedArtifacts } },
    });
    await expect((leadTools.namespace.bind(execution().run) as Methods).accepted({ job: 'brief' })).rejects.toThrow(
      'capability unavailable',
    );
  });
  it('runs shell-free JSON processes with verbatim input and the bound exec cancellation signal', async () => {
    await fixture(
      directory,
      `export default () => ({
      name: 'jobTools', summary: 'Run a bounded JSON process.',
      declarations: 'type JobJson = null | string | boolean | number | JobJson[] | { [key: string]: JobJson }; declare const jobTools: { invoke(input: { command: string; args?: string[]; input?: JobJson }): Promise<{ exitCode: 0; output: JobJson; stderr: string }> };',
      bind: run => ({ invoke: input => run.runJson(input) })
    });`,
    );
    const tools = await load();
    const run = execution();
    const methods = tools.namespace.bind(run.run) as Methods;
    assertCodemodeContract({ namespace: tools.namespace, run: execution().run });
    const payload = { text: '$(touch forbidden) \\" quotes', value: 7 };
    const result = await methods.invoke({
      command: runtime.workflowHost.executablePath,
      args: ['-e', 'process.stdin.on("data", data => process.stdout.write(data))'],
      input: payload,
    });
    expect(result).toMatchObject({ exitCode: 0, output: payload, stderr: '' });
    await run.dispose();
    await expect(methods.invoke({ command: runtime.workflowHost.executablePath, input: payload })).rejects.toThrow(
      'exec is disposed',
    );
  });

  it('imports native .mjs with per-session factory state and distinct folder methods', async () => {
    await fixture();
    const otherFolder = join(directory, 'other');
    await fixture(otherFolder, MODULE.replaceAll('increment', 'advance'));
    const [first, second, other] = await Promise.all([
      load(),
      load(options(directory, 'session-b')),
      load(options(otherFolder)),
    ]);
    const firstMethods = first.namespace.bind(execution().run) as Methods;
    const secondMethods = second.namespace.bind(execution('session-b').run) as Methods;
    const otherMethods = other.namespace.bind(execution().run) as Methods;
    expect(await firstMethods.increment({ by: 2 })).toEqual({
      count: 2,
      sessionId: 'session-a',
      cwd: directory,
      job: 'build',
    });
    expect(await firstMethods.increment({ by: 1 })).toMatchObject({ count: 3 });
    expect(await secondMethods.increment({ by: 1 })).toMatchObject({ count: 1, sessionId: 'session-b' });
    expect(otherMethods.increment).toBeUndefined();
    expect(await otherMethods.advance({ by: 4 })).toMatchObject({ count: 4 });
    expect(first.skill).toMatchObject({
      name: 'workflow-job-tools',
      kind: 'skill',
      pinned: true,
      path: join(directory, 'SKILL.md'),
    });
    expect(await first.skill.read({} as Parameters<typeof first.skill.read>[0])).toContain('Use increment');
  });

  it('captures skill content and keeps native module caching separate from fresh factories', async () => {
    await fixture();
    const first = await load();
    await fixture(directory, 'export default () => { throw new Error("edited module"); };', '# Changed skill');
    const second = await load();
    expect(await first.skill.read({} as Parameters<typeof first.skill.read>[0])).toContain('Use increment');
    expect(await second.skill.read({} as Parameters<typeof second.skill.read>[0])).toBe('# Changed skill');
    expect(await (second.namespace.bind(execution().run) as Methods).increment({ by: 1 })).toMatchObject({ count: 1 });
  });

  it('detaches inputs and results while preserving author validation and approval metadata', async () => {
    await fixture();
    const tools = await load();
    const module = (await runtime.workflowHost.importJobTools(join(directory, 'index.mjs'))) as { approval: unknown };
    expect(tools.namespace.approval).toBe(module.approval);
    expect(tools.namespace.approval?.increment.requirement).toBe('human');
    const methods = tools.namespace.bind(execution().run) as Methods;
    const input = { value: 1 };
    expect(await methods.mutate(input)).toEqual({ value: 99 });
    expect(input.value).toBe(1);
    const snapshot = (await methods.snapshot()) as { value: number };
    snapshot.value = 42;
    expect(await methods.snapshot()).toEqual({ value: 1 });
    await expect(methods.increment({ by: 'invalid' })).rejects.toThrow('by must be a number');
    await expect(methods.increment({ by: Number.NaN })).rejects.toThrow('JSON values only');
    await expect(methods.invalidResult()).rejects.toThrow('JSON values only');
  });

  it('refuses foreign sessions, aborted runs, ended execs and disposed sessions', async () => {
    await fixture();
    const tools = await load();
    expect(() => tools.namespace.bind(execution('foreign').run)).toThrow('another session');
    const aborted = execution();
    aborted.controller.abort(new Error('cancelled exec'));
    expect(() => tools.namespace.bind(aborted.run)).toThrow('cancelled exec');
    const ended = execution();
    const methods = tools.namespace.bind(ended.run) as Methods;
    await ended.dispose();
    await expect(methods.increment({ by: 1 })).rejects.toThrow('exec is disposed');
    const active = tools.namespace.bind(execution().run) as Methods;
    tools.dispose();
    await expect(active.increment({ by: 1 })).rejects.toThrow('session is disposed');
    expect(() => tools.namespace.bind(execution().run)).toThrow('session is disposed');
  });

  it('gives the factory and each run a call context that fs accepts and that carries the run signal', async () => {
    await fixture(
      directory,
      `export default ({ fs, context }) => {
        const read = async (ctx) => { const r = await fs.readTextFile('SKILL.md', ctx); return r.ok ? r.value : r.error.code; };
        const atLoad = read(context);
        return {
          name: 'jobTools', summary: 'Read.', declarations: 'declare const jobTools: {};',
          bind: (run) => ({
            atLoad: async () => atLoad,
            read: async () => read(run.context),
            carriesRunSignal: async () => run.context.abortSignal === run.signal,
          }),
        };
      };`,
    );
    const tools = await load();
    const exec = execution();
    const methods = tools.namespace.bind(exec.run) as Methods;
    expect(await methods.atLoad()).toContain('Use increment');
    expect(await methods.read()).toContain('Use increment');
    expect(await methods.carriesRunSignal()).toBe(true);
  });

  it('propagates run and session cancellation to an in-flight author method', async () => {
    await fixture();
    const controller = new AbortController();
    const tools = await load({ ...options(), signal: controller.signal });
    const exec = execution();
    const running = (tools.namespace.bind(exec.run) as Methods).wait();
    exec.controller.abort(new Error('cancelled method'));
    await expect(running).rejects.toThrow('cancelled method');
    const another = (tools.namespace.bind(execution().run) as Methods).wait();
    controller.abort(new Error('cancelled session'));
    await expect(another).rejects.toThrow('cancelled session');
  });

  it('mounts and disposes the namespace and pinned skill together', async () => {
    await fixture();
    const { codemode, namespaces, dispose: disposeNamespace } = registry();
    const disposeResource = vi.fn();
    const registerResource = vi.fn((_resource: PoHeadlessResource) => ({ dispose: disposeResource }));
    const dispose = await mountJobTools(options(), codemode, { registerResource });
    expect(codemode.register).toHaveBeenCalledWith(
      '@agimon-ai/po-workflow',
      expect.objectContaining({ name: 'jobTools' }),
    );
    expect(registerResource).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'workflow-job-tools', pinned: true }),
    );
    const methods = namespaces[0].bind(execution().run) as Methods;
    dispose();
    expect(disposeNamespace).toHaveBeenCalledOnce();
    expect(disposeResource).toHaveBeenCalledOnce();
    expect(codemode.list()).toEqual([]);
    await expect(methods.increment({ by: 1 })).rejects.toThrow('session is disposed');
  });

  it('rolls namespace registration back when skill registration fails', async () => {
    await fixture();
    const { codemode, namespaces, dispose } = registry();
    let bound: Methods | undefined;
    const registerResource = vi.fn(() => {
      bound = namespaces[0].bind(execution().run) as Methods;
      throw new Error('resource registration failed');
    });
    await expect(mountJobTools(options(), codemode, { registerResource })).rejects.toThrow(
      'resource registration failed',
    );
    expect(dispose).toHaveBeenCalledOnce();
    expect(namespaces).toEqual([]);
    await expect(bound!.increment({ by: 1 })).rejects.toThrow('session is disposed');
  });

  it.each([
    ['missing skill', undefined, undefined],
    ['empty skill', MODULE, '  \n'],
    ['missing module', undefined, '# Job tools'],
    ['missing factory', 'export const tool = {};', '# Job tools'],
    ['invalid namespace', 'export default () => ({ name: "wrong" });', '# Job tools'],
    ['throwing factory', 'export default () => { throw new Error("factory failed"); };', '# Job tools'],
  ])('rejects %s before registration', async (_label, source, skill) => {
    if (source) await writeFile(join(directory, 'index.mjs'), source);
    if (skill !== undefined) await writeFile(join(directory, 'SKILL.md'), skill);
    const { codemode } = registry();
    const registerResource = vi.fn();
    await expect(mountJobTools(options(), codemode, { registerResource })).rejects.toThrow(
      'Cannot load workflow jobTools',
    );
    expect(codemode.register).not.toHaveBeenCalled();
    expect(registerResource).not.toHaveBeenCalled();
  });

  it('rejects unresolved folders and non-flat members', async () => {
    await expect(load({ ...options(), directory: './tools' })).rejects.toThrow('parser-resolved');
    await fixture(
      directory,
      `export default () => ({ name: 'jobTools', summary: 'Nested.', declarations: 'declare const jobTools: {};', bind: () => ({ nested: { call: async () => null } }) });`,
    );
    const tools = await load();
    expect(() => tools.namespace.bind(execution().run)).toThrow('flat named async methods');
  });

  it('selects only captured config using trusted phase, never step cwd or environment paths', () => {
    const config = {
      tools: '/declared/default',
      jobs: { build: { tools: '/declared/job' }, 'repair-triage': { tools: '/declared/named-job' } },
      repair: { tools: '/declared/repair' },
    };
    expect(selectJobTools(workflowContext(config))).toBe('/declared/job');
    expect(selectJobTools(workflowContext(config, 'job', 'repair-triage'))).toBe('/declared/named-job');
    expect(selectJobTools(workflowContext(config, 'repair-triage', 'repair-triage'))).toBe('/declared/repair');
    for (const phase of ['pre', 'post', 'trigger']) {
      expect(selectJobTools(workflowContext(config, phase))).toBe('/declared/default');
    }
    const captured = workflowContext(config, 'pre');
    const reparsed = { ...config, tools: '/reparsed/default' };
    expect(selectJobTools(workflowContext(reparsed))).toBe('/declared/job');
    expect(selectJobTools(captured)).toBe('/declared/default');
    expect(selectJobTools(workflowContext({ tools: '/default' }, 'job', 'missing'))).toBe('/default');
    expect(selectJobTools(workflowContext({ tools: '/default' }, 'repair-triage'))).toBe('/default');
    expect(selectJobTools(workflowContext())).toBeUndefined();
  });
});
