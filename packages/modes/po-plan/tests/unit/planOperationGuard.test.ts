import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type {
  PoHeadlessExecutionContext,
  PoHeadlessHook,
  PoHeadlessHostService,
  PoHeadlessSelection,
  PoHeadlessToolRestriction,
} from '@agimon-ai/po-core/headless';
import { PO_SESSION_TEMP_DIR } from '@agimon-ai/po-core/platform';
import { PO_MODE_CATALOG_CONTRACT } from '@agimon-ai/po-mode';
import { describe, expect, it, vi } from 'vitest';

import { installPlan } from '../_lib/installPlan';

/** Mounts the generated po-plan plugin in Plan mode with a minimal headless host, as headlessPlugin.test.ts does. */
async function mountPlan(options: { cwd?: string; tempDir?: string; undeclaredEffect?: 'observe' | 'enforce' } = {}) {
  const selection: PoHeadlessSelection = {
    preset: 'copilot',
    activeLayers: [],
    domains: [],
    state: { mode: ['plan'] },
  };
  const hooks: PoHeadlessHook[] = [];
  const restrictions: PoHeadlessToolRestriction[] = [];
  const registration = () => ({ dispose: vi.fn() });
  const cwd = options.cwd ?? '/fixture-repository';
  const execution = {
    cwd,
    repoRoot: cwd,
    environment: {
      HOME: '/fixture-home',
      ...(options.tempDir === undefined ? {} : { [PO_SESSION_TEMP_DIR]: options.tempDir }),
      ...(options.undeclaredEffect === undefined ? {} : { PO_PLAN_UNDECLARED_EFFECT: options.undeclaredEffect }),
    },
    session: { entries: async () => [], appendCustomEntry: async () => undefined },
    client: { request: vi.fn(), notify: vi.fn(), setStatus: vi.fn() },
    selection,
  } as unknown as PoHeadlessExecutionContext;
  const host = {
    context: execution,
    changeSelection: async () => undefined,
    assertActive: vi.fn(),
    subscribeSelection: vi.fn(() => () => undefined),
    registerToolRestriction: (restriction: PoHeadlessToolRestriction) => {
      restrictions.push(restriction);
      return registration();
    },
    registerResource: registration,
    registerTool: registration,
    registerHook: (hook: PoHeadlessHook) => {
      hooks.push(hook);
      return registration();
    },
    registerCommand: registration,
    registerActivity: (activity: { start(): (() => void) | void }) => {
      const stop = activity.start();
      return { dispose: () => stop?.() };
    },
    forOwner() {
      return this;
    },
  } as unknown as PoHeadlessHostService;
  const registerOwner = vi.fn(() => ({ publish: vi.fn(), dispose: vi.fn() }));
  const plan = await installPlan({
    level: 'session',
    cwd,
    environment: execution.environment as Readonly<Record<string, string>>,
    agent: host,
    bind: async (scope) => {
      await scope.bind(PO_MODE_CATALOG_CONTRACT, { registerOwner } as never);
    },
  });
  await vi.waitFor(() => expect(registerOwner).toHaveBeenCalled());
  const policy = hooks.find((hook) => hook.event === 'operation_before')!;
  const check = (
    name: string,
    args: readonly unknown[] = [],
    kind: 'codemode' | 'tool' = 'codemode',
    host: {
      effect?: 'read' | 'session' | 'write';
      outputs?: readonly object[];
      argsLossy?: boolean;
      caller?: 'main' | 'child';
    } = {},
  ) =>
    policy.handle(
      { operation: { kind, name }, args, argsLossy: false, callId: 'guard', ...host } as Parameters<
        typeof policy.handle
      >[0],
      execution,
    );
  const planRestriction = () => restrictions.find((entry) => entry.when?.state?.mode === 'plan');
  return { check, hooks, policy, planRestriction, close: () => plan.close() };
}

describe('planReadOnly.server.ts tool restriction', () => {
  it('excludes write and edit when no session temporary folder is configured', async () => {
    const test = await mountPlan();
    try {
      expect(test.planRestriction()).toEqual({ when: { state: { mode: 'plan' } }, excludedTools: ['write', 'edit'] });
    } finally {
      await test.close();
    }
  });

  it('excludes nothing when an absolute session temporary folder and po/fs are available', async () => {
    const base = await realpath(await mkdtemp(path.join(tmpdir(), 'po-plan-guard-')));
    const tempDir = path.join(base, 'temp');
    await mkdir(tempDir, { recursive: true });
    const test = await mountPlan({ cwd: base, tempDir });
    try {
      expect(test.planRestriction()).toEqual({ when: { state: { mode: 'plan' } }, excludedTools: [] });
    } finally {
      await test.close();
      await rm(base, { recursive: true, force: true });
    }
  });
});

describe('planServerSession operation_before guard', () => {
  const FS_WRITE = { effect: 'write', outputs: [{ key: 0 }] } as const;
  const FILES_WRITE = { effect: 'write', outputs: [{ key: 'path' }] } as const;
  const DESIGN_CHECK = { effect: 'write', outputs: [{ key: 'reportPath', optional: true }] } as const;
  const CANVAS_WRITE = { effect: 'write', outputs: [{ key: 'path', format: 'temporary-canvas' }] } as const;

  async function withTemp(run: (test: Awaited<ReturnType<typeof mountPlan>>, tempDir: string) => Promise<void>) {
    const base = await realpath(await mkdtemp(path.join(tmpdir(), 'po-plan-guard-')));
    const tempDir = path.join(base, 'temp');
    await mkdir(tempDir, { recursive: true });
    const test = await mountPlan({ cwd: base, tempDir });
    try {
      await run(test, tempDir);
    } finally {
      await test.close();
      await rm(base, { recursive: true, force: true });
    }
  }

  it('declares failure block so a throwing guard refuses the call', async () => {
    const test = await mountPlan();
    try {
      expect(test.policy.failure).toBe('block');
      const input = Object.defineProperty({}, 'path', {
        enumerable: true,
        get() {
          throw new Error('boom');
        },
      });
      await expect(test.check('files.write', [input], 'codemode', FILES_WRITE)).rejects.toThrow();
    } finally {
      await test.close();
    }
  });

  it('blocks known write operations outside the temporary folder', async () => {
    const test = await mountPlan();
    try {
      expect(await test.check('files.write', [{ path: 'src/a.ts' }], 'codemode', FILES_WRITE)).toMatchObject({
        block: { code: 'plan/read-only' },
      });
      expect(await test.check('write', [{ path: 'src/a.ts' }], 'tool')).toMatchObject({
        block: { code: 'plan/read-only' },
      });
      expect(await test.check('fs.writeFile', ['src/a.ts', 'x'], 'codemode', FS_WRITE)).toMatchObject({
        block: { code: 'plan/read-only' },
      });
    } finally {
      await test.close();
    }
  });

  it('blocks host-declared writes outside the temporary folder or without outputs', async () => {
    const test = await mountPlan();
    try {
      expect(
        await test.check('design.check', [{ targetPath: 'src', reportPath: 'src/a.json' }], 'codemode', DESIGN_CHECK),
      ).toMatchObject({ block: { code: 'plan/read-only' } });
      expect(
        await test.check('spreadsheet.setCells', [{ path: 'src/a.xlsx', cells: [] }], 'codemode', { effect: 'write' }),
      ).toMatchObject({ block: { code: 'plan/read-only' } });
      expect(await test.check('mcp.srv.mutate', [{}], 'codemode', { effect: 'write' })).toMatchObject({
        block: { code: 'plan/read-only' },
      });
    } finally {
      await test.close();
    }
  });

  it('blocks missing, non-object, lossy, and placeholder outputs', async () => {
    await withTemp(async (test, tempDir) => {
      const inside = path.join(tempDir, 'x.txt');
      expect(await test.check('fs.writeFile', [], 'codemode', FS_WRITE)).toMatchObject({ block: {} });
      expect(await test.check('canvas.create', ['temporary:a.canvas.json'], 'codemode', CANVAS_WRITE)).toMatchObject({
        block: {},
      });
      expect(
        await test.check('fs.writeFile', [inside, 'x'], 'codemode', { ...FS_WRITE, argsLossy: true }),
      ).toMatchObject({
        block: {},
      });
      expect(await test.check('fs.writeFile', ['[operation:truncated]', 'x'], 'codemode', FS_WRITE)).toMatchObject({
        block: {},
      });
    });
  });

  it('allows read, session, and temp-bounded writes', async () => {
    await withTemp(async (test, tempDir) => {
      expect(await test.check('files.read', [{ path: 'src/a.ts' }], 'codemode', { effect: 'read' })).toBeUndefined();
      expect(await test.check('tasks.upsert', [{}], 'codemode', { effect: 'session' })).toBeUndefined();
      expect(await test.check('mcp.srv.read', [], 'codemode', { effect: 'read' })).toBeUndefined();
      expect(await test.check('mcp.call', ['srv', 'read', {}], 'codemode', { effect: 'read' })).toBeUndefined();
      expect(await test.check('design.check', [{ targetPath: 'src' }], 'codemode', DESIGN_CHECK)).toBeUndefined();
      expect(
        await test.check('files.write', [{ path: path.join(tempDir, 'x.txt'), content: 'x' }], 'codemode', FILES_WRITE),
      ).toBeUndefined();
      expect(
        await test.check('canvas.create', [{ path: 'temporary:a.canvas.json' }], 'codemode', CANVAS_WRITE),
      ).toBeUndefined();
      expect(
        await test.check('fs.mkdir', [tempDir], 'codemode', {
          effect: 'write',
          outputs: [{ key: 0, allowRoot: true }],
        }),
      ).toBeUndefined();
    });
  });

  it('allows native read tools, the code-mode carrier, and main-agent bash, but not child bash', async () => {
    const test = await mountPlan();
    try {
      for (const name of ['read', 'grep', 'find', 'ls', 'discover', 'exec', 'bash'])
        expect(await test.check(name, [{}], 'tool')).toBeUndefined();
      expect(await test.check('shell.bash', [{}], 'codemode')).toBeUndefined();
      expect(await test.check('bash', [{}], 'tool', { effect: 'write', caller: 'child' })).toMatchObject({
        block: {},
      });
    } finally {
      await test.close();
    }
  });

  it('observes undeclared operations with a note under the observe override', async () => {
    const test = await mountPlan({ undeclaredEffect: 'observe' });
    try {
      const result = await test.check('unknownNamespace.mutate', [{}]);
      expect(result).toMatchObject({ notes: [expect.stringContaining('[note]')] });
      expect(result).not.toHaveProperty('block');
    } finally {
      await test.close();
    }
  });

  it('blocks undeclared operations by default', async () => {
    const test = await mountPlan();
    try {
      expect(await test.check('unknownNamespace.mutate', [{}])).toMatchObject({ block: { code: 'plan/read-only' } });
      expect(await test.check('some_unknown_tool', [{ path: 'src/a.ts' }], 'tool')).toMatchObject({
        block: { code: 'plan/read-only' },
      });
    } finally {
      await test.close();
    }
  });

  it('lets the run_script carrier through so its members are checked one by one', async () => {
    const test = await mountPlan();
    try {
      expect(await test.check('run_script', [{ path: 'session:exec-1' }], 'tool')).toBeUndefined();
    } finally {
      await test.close();
    }
  });

  it('registers the Plan operation guard in the guard stage with fail-closed blocking', async () => {
    const test = await mountPlan();
    try {
      const guard = test.hooks.find((hook) => hook.event === 'operation_before');
      expect(guard).toMatchObject({
        name: 'guard-plan-codemode-operations',
        stage: 'guard',
        failure: 'block',
      });
      const context = test.hooks.find((hook) => hook.event === 'context');
      expect(context).toMatchObject({
        name: 'project-plan-state-context',
        after: ['project-autocompact-context'],
      });
    } finally {
      await test.close();
    }
  });
});
