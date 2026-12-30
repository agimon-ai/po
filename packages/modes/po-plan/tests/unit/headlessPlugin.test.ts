import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type {
  PoHeadlessExecutionContext,
  PoHeadlessHostService,
  PoHeadlessHook,
  PoHeadlessResource,
  PoHeadlessSelection,
  PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { PO_SESSION_TEMP_DIR } from '@agimon-ai/po-core/platform';
import { PO_MODE_CATALOG_CONTRACT } from '@agimon-ai/po-mode';
import type { PoHeadlessMode } from '@agimon-ai/po-mode';
import { Effect, Logger } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import {
  PO_SUBAGENT_POLICY_CONTRACT,
  type PoSubagentPolicyService,
  type SubagentPolicy,
} from '../../src/services/optionalTeamServices';
import { installPlan } from '../_lib/installPlan';

interface FixtureOptions {
  modes?: string[];
  policy?: PoSubagentPolicyService;
  cwd?: string;
  tempDir?: string;
  telemetry?: Parameters<typeof installPlan>[0]['telemetry'];
}

async function fixture(options: FixtureOptions = {}) {
  let selection: PoHeadlessSelection = {
    preset: 'copilot',
    activeLayers: [],
    domains: [],
    state: { mode: options.modes ?? ['retained'] },
  };
  let mode!: PoHeadlessMode;
  const resources: PoHeadlessResource[] = [];
  const hooks: PoHeadlessHook<'before_agent_start'>[] = [];
  const tools: PoHeadlessTool[] = [];
  const publish = vi.fn();
  const dispose = vi.fn();
  const selectionListeners = new Set<(next: PoHeadlessSelection) => void | Promise<void>>();
  const notifySelection = async (): Promise<void> => {
    for (const listener of selectionListeners) await listener(selection);
  };
  const registration = () => ({ dispose });
  const registerToolRestriction = vi.fn(
    (_restriction: Parameters<PoHeadlessHostService['registerToolRestriction']>[0]) => registration(),
  );
  const request = vi.fn(async () => 'continue');
  const execution = {
    cwd: options.cwd ?? '/fixture-repository',
    repoRoot: options.cwd ?? '/fixture-repository',
    environment: {
      HOME: '/fixture-home',
      ...(options.tempDir === undefined ? {} : { [PO_SESSION_TEMP_DIR]: options.tempDir }),
    },
    session: { entries: async () => [], appendCustomEntry: async () => undefined },
    client: { request, notify: vi.fn(), setStatus: vi.fn() },
    get selection() {
      return selection;
    },
  } as unknown as PoHeadlessExecutionContext;
  const registerOwner = vi.fn((value: PoHeadlessMode) => {
    mode = value;
    return { publish, dispose };
  });
  const host = {
    context: execution,
    changeSelection: async (change: { axis: 'state'; key: string; values: string[] }) => {
      selection = { ...selection, state: { ...selection.state, [change.key]: change.values } };
      await notifySelection();
    },
    assertActive: vi.fn(),
    subscribeSelection: vi.fn((listener: (next: PoHeadlessSelection) => void | Promise<void>) => {
      selectionListeners.add(listener);
      return () => selectionListeners.delete(listener);
    }),
    registerToolRestriction,
    registerResource: (value: PoHeadlessResource) => {
      resources.push(value);
      return registration();
    },
    registerTool: (value: PoHeadlessTool) => {
      tools.push(value);
      return registration();
    },
    registerHook: (value: PoHeadlessHook) => {
      hooks.push(value as PoHeadlessHook<'before_agent_start'>);
      return registration();
    },
    registerCommand: () => ({ dispose: () => undefined }),
    // Session APIs mount as activities; their own disposal is not one of the counted registrations.
    registerActivity: (activity: { start(): (() => void) | void }) => {
      const stop = activity.start();
      return { dispose: () => stop?.() };
    },
    forOwner() {
      return this;
    },
  } as unknown as PoHeadlessHostService;
  const close = await mountPlugin(host, execution, registerOwner, options);
  const action = (id: string, args: Record<string, string> = {}, signal = new AbortController().signal) =>
    mode.handleAction(id, args, { signal, context: execution } as Parameters<PoHeadlessMode['handleAction']>[2]);
  const setModes = async (modes: string[]): Promise<void> => {
    selection = { ...selection, state: { ...selection.state, mode: modes } };
    await notifySelection();
  };
  return {
    mode,
    action,
    setModes,
    execution,
    resources,
    hooks,
    tools,
    publish,
    dispose,
    close,
    registerToolRestriction,
    request,
  };
}

describe('headless planning resources and selection', () => {
  it('restricts UI review during autonomous Voice, withholds writes during Plan, and never falls back to UI input', async () => {
    const test = await fixture({ modes: ['plan', 'voice-auto'] });
    try {
      expect(test.registerToolRestriction).toHaveBeenCalledTimes(2);
      expect(test.registerToolRestriction).toHaveBeenCalledWith({
        when: { state: { mode: 'voice-auto' } },
        excludedTools: ['complete_plan'],
      });
      const restriction = test.registerToolRestriction.mock.calls
        .map(([entry]) => entry)
        .find((entry) => entry.when?.state?.mode === 'plan');
      expect(restriction?.allowedTools).toBeUndefined();
      expect(restriction?.excludedTools).toEqual(['write', 'edit']);
      const write = test.tools.find((tool) => tool.name === 'write_plan')!;
      await expect(write.execute('voice-test', {}, undefined, undefined, test.execution)).resolves.toMatchObject({
        isError: true,
      });
      const review = test.tools.find((tool) => tool.name === 'complete_plan')!;
      await expect(review.approval!.resolve!([{}])).rejects.toThrow('autonomous Voice');
      await expect(review.execute('voice-test', {}, undefined, undefined, test.execution)).rejects.toThrow(
        'requires approval in Po',
      );
      expect(test.request).not.toHaveBeenCalled();
      expect(test.execution.selection.state?.['mode']).toContain('plan');
    } finally {
      await test.close?.();
    }
  });
  it('reads the shipped skill and registers only mode-gated tools and hooks', async () => {
    const test = await fixture();
    expect(await test.resources.find(({ name }) => name === 'po-use-plan')!.read(test.execution)).toBe(
      await readFile(new URL('../../src/prompts/po-use-plan/SKILL.md', import.meta.url), 'utf8'),
    );
    expect(await test.resources.find(({ name }) => name === 'codemode-how-to-plan')!.read(test.execution)).toBe(
      await readFile(new URL('../../src/prompts/codemode-how-to-plan/SKILL.md', import.meta.url), 'utf8'),
    );
    expect(test.tools.map(({ name }) => name).sort()).toEqual(['complete_plan', 'write_plan']);
    // The two tools that ask the person never reach a subagent, since nobody can answer it.
    expect(
      test.tools
        .filter(({ mainAgentOnly }) => mainAgentOnly)
        .map(({ name }) => name)
        .sort(),
    ).toEqual(['complete_plan', 'write_plan']);
    expect(test.mode.descriptor.actions.find(({ id }) => id === 'activate')?.parameters).toEqual([
      {
        name: 'flavor',
        label: 'Flavor',
        labelKey: 'mode.plan.flavor',
        kind: 'string',
        required: true,
        maxLength: 32,
      },
    ]);
    // The planAdmin guide is gated on Help, not Plan.
    expect(test.resources.find(({ name }) => name === 'codemode-how-to-plan-admin')?.when).toEqual(PO_HELP_WHEN);
    for (const contribution of [
      ...test.resources.filter(({ name }) => name !== 'codemode-how-to-plan-admin'),
      ...test.tools,
      ...test.hooks.filter((hook) => hook.event === 'before_agent_start'),
    ]) {
      expect(contribution.when).toEqual({
        state: { mode: 'plan' },
        attribution: { kind: 'mode', name: 'plan' },
      });
    }
    const hooks: readonly PoHeadlessHook[] = test.hooks;
    expect(hooks.find((hook) => hook.event === 'context')?.when).toBeUndefined();
    const policy = hooks.find((hook) => hook.event === 'operation_before')!;
    const check = (name: string, args: readonly unknown[] = [], kind: 'codemode' | 'tool' = 'codemode') =>
      policy.handle(
        { operation: { kind, name }, args, argsLossy: false, callId: 'test', ...hostAccess(name) } as Parameters<
          typeof policy.handle
        >[0],
        test.execution,
      );
    expect(await check('fs.writeFile')).toBeUndefined();
    await test.setModes(['plan']);
    expect(await check('imagegen.generate', ['Plan sketch'])).toBeUndefined();
    expect(await check('imagegen', [{ prompt: 'Plan sketch' }], 'tool')).toBeUndefined();
    expect(await check('imagegen.export')).toMatchObject({ block: { code: 'plan/read-only' } });
    // Declared reads and session-only changes remain allowed while planning; declared writes block.
    for (const name of ['shell.run', 'runner.input', 'mcp.call', 'browser.live.click', 'worktrees.spawn']) {
      expect(await check(name)).toMatchObject({ block: { code: 'plan/read-only' } });
    }
    expect(await check('objectives', [{ action: 'record' }], 'tool')).toMatchObject({
      block: { code: 'plan/read-only' },
    });
    for (const name of [
      'shell.bash',
      'autocompact.status',
      'tasks.assign',
      'team.agents',
      'team.start',
      'plan.writePlan',
      'canvas.read',
      'canvas.outline',
      'canvas.preview',
      'brain.graph',
      'brain.related',
    ]) {
      expect((await check(name))?.block).toBeUndefined();
    }
    // Without a session temporary folder, write/edit/fs/canvas mutations fail closed.
    expect(await check('write', [{ path: '/tmp/notes.md' }], 'tool')).toMatchObject({
      block: { code: 'plan/read-only' },
    });
    expect(await check('edit', [{ path: '/tmp/notes.md' }], 'tool')).toMatchObject({
      block: { code: 'plan/read-only' },
    });
    expect(await check('files.write', [{ path: '/tmp/notes.md' }])).toMatchObject({
      block: { code: 'plan/read-only' },
    });
    expect(await check('files.edit', [{ path: '/tmp/notes.md' }])).toMatchObject({
      block: { code: 'plan/read-only' },
    });
    expect(await check('fs.writeFile')).toMatchObject({ block: { code: 'plan/read-only' } });
    expect(await check('canvas.create', [{ path: 'temporary:plan.canvas.json' }])).toMatchObject({
      block: { code: 'plan/read-only' },
    });
    // Read-only canvas.exportImage (no outputPath) is still allowed.
    expect(await check('canvas.exportImage', [{ path: 'docs/map.canvas.json' }])).toBeUndefined();
    expect(
      await check('canvas.exportImage', [{ path: 'docs/map.canvas.json', outputPath: 'temporary:map.png' }]),
    ).toMatchObject({ block: { code: 'plan/read-only' } });
    expect((await check('fs.writeFile'))?.block?.reason).toContain(
      'fs.writeFile is unavailable while planning because no session temporary folder is configured.',
    );
    await test.close?.();
    expect(test.dispose).toHaveBeenCalledTimes(12);
  });

  it('allows write, edit, fs.*, and canvas.* strictly inside PO_SESSION_TEMP_DIR while blocking workspace and artifacts', async () => {
    const base = await realpath(await mkdtemp(path.join(tmpdir(), 'po-plan-headless-')));
    const cwd = path.join(base, 'workspace');
    const tempDir = path.join(base, 'temp', 'session-1');
    const outside = path.join(base, 'outside');
    await mkdir(cwd, { recursive: true });
    await mkdir(tempDir, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, 'secret.txt'), 'secret');
    await symlink(path.join(outside, 'secret.txt'), path.join(tempDir, 'escape.md'));
    const subagentPolicy: PoSubagentPolicyService = {
      register: vi.fn(() => ({ update: vi.fn(), dispose: vi.fn() })),
    };
    const test = await fixture({ modes: ['plan'], cwd, tempDir, policy: subagentPolicy });
    try {
      // Mount-time tool restriction exposes write and edit when tempDir + po/fs are available so operation_before can scope them to tempDir.
      const restriction = test.registerToolRestriction.mock.calls
        .map(([entry]) => entry)
        .find((entry) => entry.when?.state?.mode === 'plan');
      expect(restriction?.allowedTools).toBeUndefined();
      expect(restriction?.excludedTools).toEqual([]);

      // Subagents remain strictly read-only even when tempDir is available.
      await vi.waitFor(() => expect(subagentPolicy.register).toHaveBeenCalledOnce());
      expect(subagentPolicy.register).toHaveBeenCalledWith({
        owner: '@agimon-ai/po-plan',
        allowedTools: ['read', 'grep', 'find', 'ls'],
        effects: ['read', 'session'],
        allowMcpTools: false,
        denyExtensions: true,
      });

      const policy = (test.hooks as readonly PoHeadlessHook[]).find((hook) => hook.event === 'operation_before')!;
      const checkTool = (name: string, args: readonly unknown[]) =>
        policy.handle(
          { operation: { kind: 'tool', name }, args, argsLossy: false, callId: 'tool-call' },
          test.execution,
        );
      const checkCode = (name: string, args: readonly unknown[]) =>
        policy.handle(
          {
            operation: { kind: 'codemode', name },
            args,
            argsLossy: false,
            callId: 'code-call',
            ...hostAccess(name),
          } as Parameters<typeof policy.handle>[0],
          test.execution,
        );

      // Direct write/edit tools
      expect(await checkTool('write', [{ path: path.join(tempDir, 'notes.md'), content: 'ok' }])).toBeUndefined();
      expect(await checkTool('edit', [{ path: path.join(tempDir, 'notes.md') }])).toBeUndefined();
      expect(await checkTool('write', [{ path: 'README.md', content: 'no' }])).toMatchObject({
        block: { code: 'plan/read-only' },
      });
      expect(await checkTool('edit', [{ path: path.join(cwd, 'src/a.ts') }])).toMatchObject({
        block: { code: 'plan/read-only' },
      });
      expect(await checkTool('write', [{ path: path.join(tempDir, 'escape.md') }])).toMatchObject({
        block: { code: 'plan/read-only' },
      });
      expect(await checkTool('write', [{ path: '[operation:limit]' }])).toMatchObject({
        block: { code: 'plan/read-only' },
      });

      for (const name of ['files.read', 'files.grep', 'files.find', 'files.ls']) {
        expect(await checkCode(name, [{ path: cwd }])).toBeUndefined();
      }
      for (const name of ['files.write', 'files.edit']) {
        expect(await checkCode(name, [{ path: path.join(tempDir, 'notes.md') }])).toBeUndefined();
        for (const file of [tempDir, 'README.md', path.join(tempDir, 'escape.md'), undefined]) {
          expect(await checkCode(name, [{ path: file }])).toMatchObject({ block: { code: 'plan/read-only' } });
        }
      }
      expect((await checkCode('shell.bash', []))?.block).toBeUndefined();
      for (const name of ['shell.run', 'runner.input']) {
        expect(await checkCode(name, [])).toMatchObject({ block: { code: 'plan/read-only' } });
      }

      // Code-mode fs.* operations
      expect(await checkCode('fs.writeFile', [path.join(tempDir, 'scratch.txt'), 2])).toBeUndefined();
      expect(await checkCode('fs.appendFile', [path.join(tempDir, 'scratch.txt'), 2])).toBeUndefined();
      expect(await checkCode('fs.mkdir', [tempDir, true])).toBeUndefined();
      expect(await checkCode('fs.mkdir', [path.join(tempDir, 'sub'), true])).toBeUndefined();
      expect(await checkCode('fs.rm', [path.join(tempDir, 'scratch.txt'), false, true])).toBeUndefined();
      expect(await checkCode('fs.unlink', [path.join(tempDir, 'scratch.txt')])).toBeUndefined();
      expect(await checkCode('fs.rename', [path.join(tempDir, 'a.txt'), path.join(tempDir, 'b.txt')])).toBeUndefined();
      expect(
        await checkCode('fs.copyFile', [path.join(cwd, 'README.md'), path.join(tempDir, 'copy.md')]),
      ).toBeUndefined();

      expect(await checkCode('fs.writeFile', [path.join(cwd, 'README.md'), 2])).toMatchObject({
        block: { code: 'plan/read-only' },
      });
      expect(await checkCode('fs.rm', [tempDir, true, true])).toMatchObject({ block: { code: 'plan/read-only' } });
      expect(await checkCode('fs.rename', [path.join(cwd, 'a.txt'), path.join(tempDir, 'b.txt')])).toMatchObject({
        block: { code: 'plan/read-only' },
      });
      expect(await checkCode('fs.rename', [path.join(tempDir, 'a.txt'), path.join(cwd, 'b.txt')])).toMatchObject({
        block: { code: 'plan/read-only' },
      });
      expect(await checkCode('fs.copyFile', [path.join(tempDir, 'a.txt'), path.join(cwd, 'b.txt')])).toMatchObject({
        block: { code: 'plan/read-only' },
      });

      // Code-mode canvas.* operations
      for (const op of [
        'canvas.create',
        'canvas.addNodes',
        'canvas.updateNode',
        'canvas.removeNodes',
        'canvas.connect',
        'canvas.disconnect',
        'canvas.reply',
      ]) {
        expect(await checkCode(op, [{ path: 'temporary:maps/plan.canvas.json' }])).toBeUndefined();
        expect(await checkCode(op, [{ path: 'artifact:maps/plan.canvas.json' }])).toMatchObject({
          block: { code: 'plan/read-only' },
        });
        expect(await checkCode(op, [{ path: 'docs/plan.canvas.json' }])).toMatchObject({
          block: { code: 'plan/read-only' },
        });
      }

      // canvas.exportImage: read-only, temporary:.png, artifact blocked, extra-key & placeholder bypasses blocked
      expect(await checkCode('canvas.exportImage', [{ path: 'temporary:maps/plan.canvas.json' }])).toBeUndefined();
      expect(
        await checkCode('canvas.exportImage', [
          { path: 'temporary:maps/plan.canvas.json', outputPath: 'temporary:shots/plan.png', overwrite: true },
        ]),
      ).toBeUndefined();
      expect(
        await checkCode('canvas.exportImage', [
          { path: 'temporary:maps/plan.canvas.json', outputPath: 'artifact:shots/plan.png' },
        ]),
      ).toMatchObject({ block: { code: 'plan/read-only' } });
      expect(
        await checkCode('canvas.exportImage', [
          { path: 'temporary:maps/plan.canvas.json', outputPath: '[operation:limit]' },
        ]),
      ).toMatchObject({ block: { code: 'plan/read-only' } });
      expect(
        await checkCode('canvas.exportImage', [{ path: 'temporary:maps/plan.canvas.json', extraKey: 'padding' }]),
      ).toMatchObject({ block: { code: 'plan/read-only' } });
      expect(await checkCode('canvas.exportImage', [{ path: '[operation:limit]' }])).toMatchObject({
        block: { code: 'plan/read-only' },
      });
    } finally {
      await test.close?.();
      await rm(base, { recursive: true, force: true });
    }
  });

  it('publishes normal activation and restores other modes on exit', async () => {
    const flavor = 'normal';
    const test = await fixture();
    expect(test.mode.initialState).toMatchObject({ activation: 'inactive' });
    await test.action('activate', { flavor });
    expect(test.execution.selection.state?.['mode']).toEqual(['retained', 'plan']);
    expect(test.publish).toHaveBeenLastCalledWith(
      expect.objectContaining({ activation: 'active', modelContextVariant: flavor }),
    );
    await test.action('deactivate');
    expect(test.execution.selection.state?.['mode']).toEqual(['retained']);
    expect(test.publish).toHaveBeenLastCalledWith(expect.objectContaining({ activation: 'inactive' }));
  });

  it('rejects invalid flavors, unknown actions and aborted activation without changing selection', async () => {
    const test = await fixture();
    await expect(test.action('activate', { flavor: 'invalid' })).rejects.toThrow('valid plan flavor');
    await expect(test.action('activate', { flavor: 'fable' })).rejects.toThrow('valid plan flavor');
    await expect(test.action('activate', { flavor: 'debug' })).rejects.toThrow('valid plan flavor');
    await expect(test.action('unknown')).rejects.toThrow('Unknown plan mode action');
    await expect(test.action('activate', { flavor: 'normal' }, AbortSignal.abort())).rejects.toThrow();
    expect(test.execution.selection.state?.['mode']).toEqual(['retained']);
    // A served scope binds po/fs, so a flavor lookup rereads the custom plan modes and may republish the
    // list; no rejected action may publish Plan as active.
    for (const [state] of test.publish.mock.calls as [{ activation?: string }][])
      expect(state.activation).not.toBe('active');
  });

  it('preserves a supplied system prompt and handles missing prompt text', async () => {
    const test = await fixture();
    expect(await promptHook(test).handle({ systemPrompt: 'Original' }, test.execution)).toMatchObject({
      systemPrompt: expect.stringContaining('Original\n\n[PLAN MODE ACTIVE]'),
    });
    expect(await promptHook(test).handle({}, test.execution)).toMatchObject({
      systemPrompt: expect.stringMatching(/^\[PLAN MODE ACTIVE\]/),
    });
  });

  it('restricts new and restored Plan subagents to exploration tools', async () => {
    const handles: Array<{ update: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }> = [];
    const policy: PoSubagentPolicyService = {
      register: vi.fn((_value: SubagentPolicy) => {
        const handle = { update: vi.fn(), dispose: vi.fn() };
        handles.push(handle);
        return handle;
      }),
    };
    const test = await fixture({ policy });
    expect(policy.register).not.toHaveBeenCalled();

    await test.action('activate', { flavor: 'normal' });
    expect(policy.register).toHaveBeenCalledWith({
      owner: '@agimon-ai/po-plan',
      allowedTools: ['read', 'grep', 'find', 'ls'],
      effects: ['read', 'session'],
      allowMcpTools: false,
      denyExtensions: true,
    });
    await test.action('deactivate');
    expect(handles[0]!.dispose).toHaveBeenCalledOnce();

    await test.setModes(['retained', 'plan']);
    expect(policy.register).toHaveBeenCalledTimes(2);
    await test.setModes(['retained']);
    expect(handles[1]!.dispose).toHaveBeenCalledOnce();

    await test.close?.();
  });

  it('registers the child ceiling for an initially restored Plan selection', async () => {
    const policy: PoSubagentPolicyService = { register: vi.fn(() => ({ update: vi.fn(), dispose: vi.fn() })) };
    const test = await fixture({ modes: ['retained', 'plan'], policy });
    await vi.waitFor(() => expect(policy.register).toHaveBeenCalledOnce());
    await test.close?.();
  });
});

/** The effect and outputs the real host resolves for a call, mirroring FS_ACCESS, FILES_ACCESS and CANVAS_ACCESS. */
function hostAccess(name: string): { effect?: 'read' | 'session' | 'write'; outputs?: readonly object[] } {
  const fsOutputs: Record<string, readonly object[]> = {
    'fs.writeFile': [{ key: 0 }],
    'fs.appendFile': [{ key: 0 }],
    'fs.mkdir': [{ key: 0, allowRoot: true }],
    'fs.rm': [{ key: 0 }],
    'fs.unlink': [{ key: 0 }],
    'fs.rename': [{ key: 0 }, { key: 1 }],
    'fs.copyFile': [{ key: 1 }],
  };
  if (fsOutputs[name]) return { effect: 'write', outputs: fsOutputs[name] };
  if (name === 'files.write' || name === 'files.edit') return { effect: 'write', outputs: [{ key: 'path' }] };
  if (name.startsWith('files.')) return { effect: 'read' };
  if (name === 'canvas.exportImage')
    return { effect: 'write', outputs: [{ key: 'outputPath', optional: true, format: 'temporary-canvas-png' }] };
  if (/^canvas\.(create|addNodes|updateNode|removeNodes|connect|disconnect|reply)$/.test(name))
    return { effect: 'write', outputs: [{ key: 'path', format: 'temporary-canvas' }] };
  if (name.startsWith('canvas.')) return { effect: 'read' };
  if (name.startsWith('plan.') || name.startsWith('tasks.') || name === 'team.start') return { effect: 'session' };
  if (name.startsWith('brain.') || name === 'autocompact.status' || name === 'team.agents') return { effect: 'read' };
  if (/^(shell|runner|mcp|browser|worktrees|imagegen)./.test(name) || name === 'objectives') return { effect: 'write' };
  return {};
}

/** The planning prompt hook; hosts register a package's hooks in no promised order. */
function promptHook(test: { hooks: PoHeadlessHook<'before_agent_start'>[] }): PoHeadlessHook<'before_agent_start'> {
  const hook = test.hooks.find((candidate) => candidate.event === 'before_agent_start');
  if (!hook) throw new Error('po-plan registered no before_agent_start hook');
  return hook;
}

it('logs a fixed plan write outcome without changing the mounted tool result if telemetry fails', async () => {
  const record = vi.fn();
  const test = await fixture({
    telemetry: {
      tracer: Effect.runSync(Effect.tracer),
      logger: Logger.make(({ message }) => {
        record(message);
        throw new Error('fixture exporter unavailable');
      }),
      endpointSource: 'none',
      flush: async () => undefined,
    },
  });
  const diagnostic = vi.spyOn(Logger.defaultLogger, 'log').mockImplementation(() => undefined);
  try {
    const write = test.tools.find((tool) => tool.name === 'write_plan')!;
    const result = await write.execute('invalid-plan', { markdown: ' ' }, undefined, undefined, test.execution);
    expect(result).toMatchObject({
      isError: true,
      content: [{ text: 'No implementation plan content was supplied.' }],
    });
    expect(record.mock.calls).toEqual([[['po_plan.write_plan_failed']]]);
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: ['Plan write telemetry could not be recorded.'] }),
    );
  } finally {
    diagnostic.mockRestore();
    await test.close();
  }
});

async function mountPlugin(
  host: PoHeadlessHostService,
  execution: PoHeadlessExecutionContext,
  registerOwner: ReturnType<typeof vi.fn>,
  options: FixtureOptions,
) {
  // The session's own served scope, as a hub-less host opens it; `po/fs` is rooted at the session cwd.
  const plan = await installPlan({
    level: 'session',
    cwd: execution.cwd,
    environment: execution.environment as Readonly<Record<string, string>>,
    agent: host,
    telemetry: options.telemetry,
    bind: async (scope) => {
      await scope.bind(PO_MODE_CATALOG_CONTRACT, { registerOwner } as never);
      if (options.policy) await scope.bind(PO_SUBAGENT_POLICY_CONTRACT, options.policy);
    },
  });
  await vi.waitFor(() => expect(registerOwner).toHaveBeenCalled());
  return () => plan.close();
}
