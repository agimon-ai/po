import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createScaffoldLibrary, createScaffoldTemplates } from '@agimon-ai/po-scaffold';
import { Schema as S } from 'effect';
import { Effect } from 'effect';
import { Check } from 'typebox/value';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { ScaffoldWorkflowSchema } from '../../../src/schemas/scaffoldWorkflow';
import { WorkflowSchema } from '../../../src/schemas/workflowEngine';
import {
  createWorkflowSkeleton,
  scaffoldWorkflow,
  workflowTemplatePin,
  workflowTemplateSet,
} from '../../../src/services/scaffoldWorkflow';
import { createWorkflowAdminNamespace } from '../../../src/services/workflowAdminNamespace';
import { findWorkflowPaths } from '../../../src/services/workflowDiscovery';
import { diagnoseWorkflow } from '../../../src/services/WorkflowDoctorService';
import { createWorkflowTracker } from '../../../src/services/workflowTracker';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const testPath = createNodePlatform().path;

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { force: true, recursive: true })));
});

async function setup() {
  const cwd = await mkdtemp(join(tmpdir(), 'po-scaffold-'));
  directories.push(cwd);
  const runtime = createTestWorkflowRuntime({ cwd, homeDirectory: cwd, temporaryDirectory: cwd, baseEnvironment: {} });
  return { ...runtime, path: testPath, workflowHost: { ...runtime.workflowHost } };
}

function withTemplates(runtime: Awaited<ReturnType<typeof setup>>) {
  return {
    ...runtime,
    templates: createScaffoldLibrary({
      path: testPath,
      fs: runtime.fs,
      invocation: { runExit: Effect.runPromiseExit },
      workspaceRoot: runtime.cwd,
      packaged: () => [{ source: workflowTemplateSet, origin: 'plugin', owner: '@agimon-ai/po-workflow' }],
    }),
  };
}

async function writeOverride(runtime: ReturnType<typeof withTemplates>, content: string) {
  await runtime.templates.save(
    {
      scope: 'workspace',
      id: 'workflows',
      label: 'Workflows',
      description: 'Workspace workflow override',
      files: {
        'scaffold.yaml': String(await workflowTemplateSet.readTemplate('scaffold.yaml')),
        'dag.yaml': content,
        'child-review.yaml': String(await workflowTemplateSet.readTemplate('child-review.yaml')),
        'dynamic-fanout.yaml': String(await workflowTemplateSet.readTemplate('dynamic-fanout.yaml')),
      },
    },
    new AbortController().signal,
  );
}

describe('workflow scaffold', () => {
  it.each(['dag', 'child-review', 'dynamic-fanout'] as const)(
    'renders the exact %s bytes with an optional name',
    async (preset) => {
      const runtime = await setup();
      const templates = createScaffoldTemplates({
        path: testPath,
        fs: runtime.fs,
        workspaceRoot: runtime.cwd,
        readTemplate: workflowTemplateSet.readTemplate,
      });
      const plan = await templates.plan({ boilerplate: preset, variables: {} }, new AbortController().signal);
      expect(plan.files).toEqual([
        { path: `automations/${preset}.workflow.yaml`, content: createWorkflowSkeleton(preset) },
      ]);
    },
  );

  it('uses the effective workspace template and refuses the disabled set', async () => {
    const runtime = withTemplates(await setup());
    await writeOverride(runtime, 'name: {{ name }}\n');
    const path = await scaffoldWorkflow(runtime, 'automations/override.workflow.yaml');
    expect(await readFile(path, 'utf8')).toBe('name: override\n');
    await writeFile(join(runtime.cwd, '.po/scaffolds/settings.json'), JSON.stringify({ disabled: ['workflows'] }));
    await expect(scaffoldWorkflow(runtime, 'automations/disabled.workflow.yaml')).rejects.toThrow(
      /turned off|disabled/,
    );
  });

  it('discovers both workflows created from the set', async () => {
    const runtime = withTemplates(await setup());
    await scaffoldWorkflow(runtime, 'automations/check.workflow.yaml');
    await scaffoldWorkflow(runtime, 'automations/review.workflow.yaml', { preset: 'child-review' });
    expect((await findWorkflowPaths(runtime, 'automations')).sort()).toEqual([
      'check.workflow.yaml',
      'review.workflow.yaml',
    ]);
  });

  it('does not overwrite another concurrent stored create', async () => {
    const runtime = await setup();
    const stored = { ...runtime, library: [{ source: 'personal', directory: join(runtime.cwd, 'stored') }] };
    const name = 'race.workflow.yaml';
    const presets = ['dag', 'child-review'] as const;
    const results = await Promise.allSettled(
      presets.map((preset) => scaffoldWorkflow(stored, name, { source: 'personal', preset })),
    );
    const winner = results.findIndex((result) => result.status === 'fulfilled');
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results[1 - winner]).toMatchObject({
      status: 'rejected',
      reason: expect.objectContaining({ message: expect.stringContaining('already exists') }),
    });
    expect(await readFile(join(stored.library[0]!.directory, name), 'utf8')).toBe(
      createWorkflowSkeleton(presets[winner]),
    );
  });

  it('binds force approval to the override origin and digest', async () => {
    const runtime = withTemplates(await setup());
    const input = { path: 'existing.workflow.yaml', force: true };
    const output = join(runtime.cwd, input.path);
    await writeFile(output, 'original');
    await writeOverride(runtime, 'name: first\n');
    const namespace = createWorkflowAdminNamespace({
      sessionId: 'help-session',
      scaffold: (path, options) => scaffoldWorkflow(runtime, path, options),
      scaffoldApproval: async (path, options) => workflowTemplatePin(runtime, path, options),
      assertAvailable: () => {},
    });
    const policy = namespace.approval!.scaffold!;
    const args = await policy.resolve!([input]);
    const card = await policy.describe(args[0], { arguments: args });
    expect(card.details).toContainEqual({ label: 'Template from', value: 'workspace' });
    expect(card.details).toContainEqual({
      label: 'Template digest (SHA-256)',
      value: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    const admin = namespace.bind({
      sessionId: 'help-session',
      caller: 'main',
      signal: new AbortController().signal,
      onDispose() {},
      approvedCall: { approvalId: 'approval' },
    }) as { scaffold(...input: readonly unknown[]): Promise<unknown> };
    await writeOverride(runtime, 'name: changed\n');
    await expect(admin.scaffold(...args)).rejects.toThrow('The approved workflow template changed');
    expect(await readFile(output, 'utf8')).toBe('original');
    await expect(admin.scaffold(...(await policy.resolve!([input])))).resolves.toEqual({ path: output });
    expect(await readFile(output, 'utf8')).toBe('name: changed\n');
  });

  it('retains the valid documented skeleton', () => {
    const skeleton = createWorkflowSkeleton();
    expect(() => S.decodeUnknownSync(WorkflowSchema)(parseYaml(skeleton))).not.toThrow();
    for (const group of [
      'on',
      'env',
      'run-directory',
      'artifacts',
      'pre',
      'post',
      'repair',
      'preJob',
      'postJob',
      'isolation',
      'strategy',
      'interactiveRun',
      'uses',
      'with',
    ]) {
      expect(skeleton).toContain(`# ${group}:`);
    }
  });

  it.each(['dag', 'child-review', 'dynamic-fanout'] as const)('creates and validates the %s preset', async (preset) => {
    const runtime = await setup();
    const input = { path: `${preset}.workflow.yml`, preset };
    expect(Check(ScaffoldWorkflowSchema, input)).toBe(true);
    await scaffoldWorkflow(runtime, input.path, input);
    const source = await readFile(join(runtime.cwd, input.path), 'utf8');
    expect(source).toBe(createWorkflowSkeleton(preset));
    const workflow = S.decodeUnknownSync(WorkflowSchema)(parseYaml(source));
    const report = await diagnoseWorkflow(join(runtime.cwd, input.path), { runtime, runConfigKeys: ['preset'] });
    expect(report.diagnostics.filter((diagnostic) => diagnostic.level === 'error')).toEqual([]);
    if (preset === 'child-review') {
      expect(Object.keys(workflow.jobs)).toEqual(['producer']);
      expect(workflow.jobs.producer.children).toEqual(['content-review', 'quality-review']);
      expect(workflow.jobs.producer['acceptance-criteria']).toMatchObject({
        accurate: { 'verified-by': 'content-review', artifacts: ['result.md'] },
        useful: { 'verified-by': 'quality-review', artifacts: ['result.md'] },
      });
      expect(workflow.jobs.producer.completion).toEqual({ 'max-continuations': 3 });
      expect(Object.keys(workflow['child-jobs'] ?? {})).toEqual(['content-review', 'quality-review']);
      expect(source).toContain('workflow.reviewArtifacts()');
      expect(source).toContain('workflow.reportCriteria');
    } else if (preset === 'dynamic-fanout') {
      expect(workflow.jobs.process.steps[0].artifacts).toEqual(['results.md']);
      expect(source).toContain('.foreach(item, { concurrency: 3 })');
      expect(source).not.toContain('acceptance-criteria:');
    }
  });

  it.each(['completed', 'failed'] as const)(
    'runs the generated fan-out script with a %s child without model requests',
    async (status) => {
      const workflow = S.decodeUnknownSync(WorkflowSchema)(parseYaml(createWorkflowSkeleton('dynamic-fanout')));
      const prompt = (workflow.jobs.process.steps[0].customRun as { prompt: string }).prompt;
      const source = /```ts\n([\s\S]*?)\n```/u.exec(prompt)?.[1];
      if (!source) throw new Error('Missing runnable fan-out example');
      const trackerPlatform = createNodePlatform();
      const tracker = await createWorkflowTracker({
        sessionId: 'scaffold-test',
        asyncContext: trackerPlatform.asyncContext,
        moduleLoader: trackerPlatform.moduleLoader,
      });
      onTestFinished(() => tracker.dispose());
      const api = tracker.namespace(new AbortController().signal).bind({
        sessionId: 'scaffold-test',
        source,
        signal: new AbortController().signal,
        onDispose() {},
      });
      const run = vi.fn(async ({ task }: { task: string }) => ({ status, output: `Checked ${task}` }));
      const execute = runInNewContext(`(async (dynamicWorkflow, team) => {${source}\n})`) as (
        dynamicWorkflow: unknown,
        team: { run: typeof run },
      ) => Promise<unknown>;
      if (status === 'completed') {
        await expect(execute(api, { run })).resolves.toEqual(['Checked first item', 'Checked second item']);
        expect(run).toHaveBeenCalledTimes(2);
      } else {
        await expect(execute(api, { run })).rejects.toThrow('Item fan-out failed');
      }
    },
  );

  it('accepts only a nonempty path, known preset and optional boolean force', () => {
    expect(Check(ScaffoldWorkflowSchema, { path: 'workflow.yml' })).toBe(true);
    for (const input of [
      { path: '' },
      {},
      { path: 'a', force: 'yes' },
      { path: 'a', extra: true },
      { path: 'a', preset: 'unknown' },
    ]) {
      expect(Check(ScaffoldWorkflowSchema, input)).toBe(false);
    }
  });

  it('rejects unknown presets before creating directories', async () => {
    const runtime = await setup();
    const mkdir = vi.spyOn(runtime.fs, 'createDir');
    await expect(scaffoldWorkflow(runtime, 'invalid.yml', { preset: 'unknown' as never })).rejects.toThrow(
      'Unknown workflow preset',
    );
    expect(mkdir).not.toHaveBeenCalled();
  });

  it('creates parent directories relative to the admitted cwd using exclusive create', async () => {
    const runtime = await setup();
    const exclusive = vi.spyOn(runtime.workflowHost, 'writeExclusive');
    const path = join(runtime.cwd, 'nested/example.yml');
    await expect(scaffoldWorkflow(runtime, 'nested/example.yml')).resolves.toBe(path);
    expect(exclusive).toHaveBeenCalledWith(path, createWorkflowSkeleton());
    expect(await readFile(path, 'utf8')).toBe(createWorkflowSkeleton());
  });

  it('refuses existing files without force and overwrites through po/fs with force', async () => {
    const runtime = await setup();
    const path = join(runtime.cwd, 'existing.yml');
    await writeFile(path, 'original');
    await expect(scaffoldWorkflow(runtime, path)).rejects.toThrow('Pass --force to overwrite it.');
    expect(await readFile(path, 'utf8')).toBe('original');
    const write = vi.spyOn(runtime.fs, 'writeFile');
    await scaffoldWorkflow(runtime, path, { force: true, preset: 'child-review' });
    expect(write).toHaveBeenCalledWith(path, createWorkflowSkeleton('child-review'), runtime.ioContext);
    expect(await readFile(path, 'utf8')).toBe(createWorkflowSkeleton('child-review'));
  });

  it('has exactly one concurrent exclusive-create winner', async () => {
    const runtime = await setup();
    const results = await Promise.allSettled([
      scaffoldWorkflow(runtime, 'race.yml'),
      scaffoldWorkflow(runtime, 'race.yml'),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
  });

  it('preserves filesystem failures', async () => {
    const runtime = await setup();
    vi.spyOn(runtime.workflowHost, 'writeExclusive').mockRejectedValueOnce(new Error('permission denied'));
    await expect(scaffoldWorkflow(runtime, 'denied.yml')).rejects.toThrow('permission denied');
  });

  it.each([false, true])('does not write after cancellation during parent creation (force %s)', async (force) => {
    const runtime = await setup();
    const controller = new AbortController();
    vi.spyOn(runtime.fs, 'createDir').mockImplementationOnce(async () => {
      controller.abort(new Error('cancelled'));
      return { ok: true, value: undefined };
    });
    const write = vi.spyOn(runtime.fs, 'writeFile');
    const exclusive = vi.spyOn(runtime.workflowHost, 'writeExclusive');
    await expect(scaffoldWorkflow(runtime, 'cancel.yml', { force, signal: controller.signal })).rejects.toThrow(
      'cancelled',
    );
    expect(write).not.toHaveBeenCalled();
    expect(exclusive).not.toHaveBeenCalled();
  });

  it('checks cancellation before creating directories', async () => {
    const runtime = await setup();
    const mkdir = vi.spyOn(runtime.fs, 'createDir');
    await expect(
      scaffoldWorkflow(runtime, 'cancel.yml', { signal: AbortSignal.abort(new Error('cancelled')) }),
    ).rejects.toThrow('cancelled');
    expect(mkdir).not.toHaveBeenCalled();
  });

  it('scaffolds through workflowAdmin only while available, for its own session, with valid input', async () => {
    const runtime = await setup();
    let help = true;
    const namespace = createWorkflowAdminNamespace({
      sessionId: 'help-session',
      scaffold: (path, options) => scaffoldWorkflow(runtime, path, options),
      assertAvailable: () => {
        if (!help) throw new Error('workflowAdmin needs Help mode.');
      },
    });
    const controller = new AbortController();
    const bind = (caller: 'main' | 'child', sessionId = 'help-session') =>
      namespace.bind({ sessionId, caller, signal: controller.signal, onDispose: () => {} }) as Record<
        string,
        (input?: unknown) => Promise<unknown>
      >;
    expect(() => bind('main', 'other')).toThrow(/another session/);
    const child = bind('child');
    await expect(child.scaffold!({ path: 'child.yml' })).rejects.toThrow(/needs the main agent/);
    const admin = bind('main');
    await expect(admin.scaffold!({ path: 'help.yml' })).resolves.toEqual({ path: join(runtime.cwd, 'help.yml') });
    expect(await readFile(join(runtime.cwd, 'help.yml'), 'utf8')).toBe(createWorkflowSkeleton());
    const policy = namespace.approval!.scaffold!;
    expect(policy.requirement).toBe('human');
    expect(await policy.applies!({ path: 'help.yml' })).toBe(false);
    expect(await policy.applies!({ path: 'help.yml', force: true })).toBe(true);
    const card = await policy.describe({ path: 'help.yml', source: 'personal', force: true });
    expect(card.title).toContain('help.yml');
    expect(card.summary).toContain('personal');
    expect(card.details).toContainEqual({ label: 'Path', value: 'help.yml' });
    await expect(admin.scaffold!({ path: '' })).rejects.toThrow(/takes \{ path/);
    await expect(admin.read!()).rejects.toThrow(/keeps no workflow recovery settings/);
    help = false;
    await expect(admin.scaffold!({ path: 'off.yml' })).rejects.toThrow(/needs Help mode/);
    help = true;
    controller.abort(new Error('run cancelled'));
    await expect(admin.scaffold!({ path: 'cancel.yml' })).rejects.toThrow('run cancelled');
  });

  it('gates stored-set creates with Create copy and a fail-closed digest, leaving repo creates ungated', async () => {
    const runtime = withTemplates(await setup());
    const stored = { ...runtime, library: [{ source: 'personal', directory: join(runtime.cwd, 'stored') }] };
    await writeOverride(runtime, 'name: first\n');
    const namespace = createWorkflowAdminNamespace({
      sessionId: 'help-session',
      scaffold: (path, options) => scaffoldWorkflow(stored, path, options),
      scaffoldApproval: async (path, options) => workflowTemplatePin(stored, path, options),
      assertAvailable: () => {},
    });
    const policy = namespace.approval!.scaffold!;
    expect(await policy.applies!({ path: 'repo.yml', source: 'repo' })).toBe(false);
    expect(await policy.applies!({ path: 'repo.yml', source: 'repo', force: true })).toBe(true);
    const input = { path: 'new.workflow.yaml', source: 'personal' };
    expect(await policy.applies!(input)).toBe(true);
    const args = await policy.resolve!([input]);
    const card = await policy.describe(args[0], { arguments: args });
    expect(card.title).toBe('Create workflow new.workflow.yaml in stored set "personal"');
    expect(card.details?.some((detail) => detail.label === 'Force')).toBe(false);
    const overwrite = await policy.describe({ ...input, force: true });
    expect(overwrite.title).toBe('Overwrite workflow new.workflow.yaml');
    expect(overwrite.details).toContainEqual({ label: 'Force', value: 'yes, replace the existing file' });
    const bind = (approvedCall?: { approvalId: string }) =>
      namespace.bind({
        sessionId: 'help-session',
        caller: 'main',
        signal: new AbortController().signal,
        onDispose() {},
        ...(approvedCall ? { approvedCall } : {}),
      }) as { scaffold(...input: readonly unknown[]): Promise<unknown> };
    await expect(bind().scaffold(input)).rejects.toThrow('required to create a stored workflow');
    await expect(bind().scaffold({ path: 'repo.yml', source: 'repo' })).resolves.toEqual({
      path: join(runtime.cwd, 'repo.yml'),
    });
    const admin = bind({ approvalId: 'approval' });
    await writeOverride(runtime, 'name: changed\n');
    await expect(admin.scaffold(...args)).rejects.toThrow('before creating the stored workflow');
    await expect(admin.scaffold(...(await policy.resolve!([input])))).resolves.toEqual({
      path: join(runtime.cwd, 'stored', input.path),
    });
  });
});
