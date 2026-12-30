import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { PO_PERSON_TIME_ZONE_SERVICE } from '@agimon-ai/po-core/personTimeZone';
import { PO_FS_SERVICE } from '@agimon-ai/po-core/platform';
import { PO_HOST_PROCESS_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { Check } from 'typebox/value';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DelegationManager } from '../src/exports/delegationManager';
import { TaskStore } from '../src/exports/storeTaskStore';
import { DEFAULT_PROMPT_GUIDELINES } from '../src/exports/toolPromptGuidelines';
import { TaskAssignmentSchema, TaskParamsSchema } from '../src/exports/toolSchema';
import taskMcp from '../src/extensions/workspaces/sessions/(backend)/tool/task.mcp';
import { RemoteTaskParamsSchema } from '../src/schemas/task';
import { DEFAULT_MAX_TASKS } from '../src/services/config';
import { STORE_PATH_ENV } from '../src/services/paths';
import { createTaskService } from '../src/services/taskService';
import { createHeadlessTaskTool } from '../src/services/taskTool';
import { createTimeboxWakeProvider } from '../src/services/timeboxWake';
import { testPath } from './testPath';

let directory: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-task-tool-'));
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

async function harness(outcome = { ok: false, message: '#1 is blocked by #2' }, maxTasks?: number) {
  const store = new TaskStore({
    fileSystem: createNodePlatform().env(directory),
    hostProcess: process,
    path: testPath,
    storePath: path.join(directory, 'tasks.json'),
    invocation: { runExit: Effect.runPromiseExit },
  });
  await store.readAsync();
  const delegation = {
    assign: vi.fn().mockResolvedValue(outcome),
    cancel: vi.fn().mockResolvedValue(outcome),
  } as unknown as DelegationManager;
  const tool = createHeadlessTaskTool(store, delegation, maxTasks ?? DEFAULT_MAX_TASKS);
  return { store, delegation, tool };
}

/** Concatenated result text, which is the only channel the model reads. */
function text(result: { content: readonly unknown[] }): string {
  return result.content.map((block) => (block as { text?: string }).text ?? '').join('');
}

type Tool = ReturnType<typeof createHeadlessTaskTool>;

function run(
  tool: Tool,
  params: Record<string, unknown>,
  onUpdate?: (update: unknown) => void,
  caller: 'main' | 'child' | 'none' = 'main',
) {
  const context = caller === 'none' ? {} : { caller };
  return tool.execute('call-1', params as never, undefined, onUpdate, context as never);
}

/** The server tool reports a failed call as an error result rather than a throw. */
async function failure(result: ReturnType<Tool['execute']>): Promise<string> {
  const settled = await result;
  expect(settled.isError).toBe(true);
  return text(settled);
}

describe('standing review surfaces', () => {
  it('never certifies or dumps definitions from list, and pages a large board', async () => {
    const { store } = await harness();
    const tool = createHeadlessTaskTool(store, undefined, 2000, undefined, () => 'work:one');
    await run(tool, {
      action: 'upsert',
      tasks: [
        {
          subject: 'Routine',
          description: 'Verify it',
          timebox: { window: '1d', target: 1 },
          metadata: { objectiveId: 'example' },
        },
      ],
    });
    const full = await run(tool, { action: 'list' });
    expect(text(full)).toContain('Routine');
    expect(text(full)).not.toContain('Verify it');
    expect(full.details).not.toHaveProperty('reviewToken');
    const doc = store.snapshot;
    const rows = Array.from({ length: 1000 }, (_, i) => ({
      id: i + 2,
      subject: 'other task',
      status: 'pending',
      description: 'not for cards',
    }));
    fs.writeFileSync(store.storePath, JSON.stringify({ ...doc, tasks: [...doc.tasks, ...rows], nextId: 1002 }));
    const result = await run(tool, { action: 'list' });
    expect(result.details).not.toHaveProperty('reviewToken');
    expect(result.details).toMatchObject({ total: 1001, shown: 15, omitted: 986, continuation: expect.any(String) });
    expect(text(result)).toContain('Showing 1-15 of 1001 open');
    expect(text(result)).toContain('Next: continuation "');
    expect(Buffer.byteLength(text(result))).toBeLessThan(16000);
    expect(JSON.stringify(result.details)).not.toContain('not for cards');
    const changed = await run(tool, { action: 'upsert', tasks: [{ id: 1001, description: 'private'.repeat(4000) }] });
    expect(changed.details).toMatchObject({ tasks: [{ id: 1001 }], upsert: { applied: [1001] } });
    expect(JSON.stringify(changed).length).toBeLessThan(1000);
    const deletion = await run(tool, { action: 'delete', id: 1000 });
    expect(deletion.details).toMatchObject({ tasks: [{ id: 1000 }] });
    const cleared = await run(tool, { action: 'clear', force: true });
    expect(cleared.details).toMatchObject({ tasks: [] });
  });
  it('keeps review reads available to children, never certifies a filtered list, and pages large definitions without clipping', async () => {
    const { store } = await harness();
    const tool = createHeadlessTaskTool(store, undefined, 100, undefined, () => 'work:one');
    const description = 'a'.repeat(16000);
    await run(tool, {
      action: 'upsert',
      tasks: [{ subject: 'daily', description, timebox: { window: '1d', target: 2 } }],
    });
    const filtered = await run(tool, { action: 'list', status: 'pending' });
    expect(filtered.details).not.toHaveProperty('reviewToken');
    const full = await run(tool, { action: 'list' });
    const action = 'reviewStanding';
    expect(Check(RemoteTaskParamsSchema, { action })).toBe(true);
    await failure(run(tool, { action, status: 'pending' }));
    await failure(run(tool, { action, continuation: 'bad' }));
    let continuation: string | undefined;
    let json = '';
    do {
      const result = await run(tool, { action, continuation }, undefined, 'child');
      const page = JSON.parse(text(result));
      expect(Buffer.byteLength(text(result))).toBeLessThan(16000);
      expect(page.fragment.offset).toBe(json.length);
      json += page.fragment.json;
      continuation = page.continuation;
      if (continuation) expect(page.reviewToken).toBeUndefined();
      else expect(page.reviewToken).toMatch(/^review-v1:/);
    } while (continuation);
    expect(JSON.parse(json)).toMatchObject({ description });
    expect(full.isError).not.toBe(true);
    expect(full.details).not.toHaveProperty('reviewToken');
    await run(tool, { action: 'upsert', tasks: [{ id: 1, description: 'complete brief' }] });
    const complete = await run(tool, { action: 'list' });
    const { reviewToken } = JSON.parse(text(await run(tool, { action })));
    expect(reviewToken).toMatch(/^review-v1:/);
    expect(text(complete)).not.toContain('complete brief');
    expect(complete.details).not.toHaveProperty('reviewToken');
  });
  it('cannot reconcile a corrupt board as an empty one', async () => {
    const { store } = await harness();
    const tool = createHeadlessTaskTool(store, undefined, 100, undefined, () => 'work:one');
    const { reviewToken } = JSON.parse(text(await run(tool, { action: 'reviewStanding' })));
    fs.writeFileSync(store.storePath, '{broken');
    await failure(run(tool, { action: 'list' }));
    await failure(run(tool, { action: 'reviewStanding' }));
    await expect(
      run(tool, { action: 'upsert', tasks: [], reconcile: { reviewToken, sufficient: true } }),
    ).rejects.toThrow(/unreadable/);
    expect(fs.readFileSync(store.storePath, 'utf8')).toBe('{broken');
  });
  it('uses the applied profile at invocation in MCP', async () => {
    const { store } = await harness();
    let hash = 'a';
    const context = {
      path: testPath,
      execution: { cwd: directory, environment: { [STORE_PATH_ENV]: store.storePath }, sessionId: 'mcp' },
      services: {
        get: (name: string) => {
          if (name === PO_FS_SERVICE) return createNodePlatform().env(directory);
          if (name === PO_HOST_PROCESS_CONTRACT.name) return process;
          return name === 'po/profile-runtime'
            ? { readApplied: () => ({ profileName: 'work', playbookHash: hash }) }
            : undefined;
        },
      },
    } as unknown as PoMcpPluginContext;
    if (typeof taskMcp !== 'function') throw new Error('Expected MCP factory');
    const tool = taskMcp(context) as unknown as Tool;
    const result = await run(tool, { action: 'reviewStanding' }, undefined, 'none');
    const { reviewToken } = JSON.parse(text(result));
    expect(reviewToken).toBeDefined();
    const params = { action: 'upsert', tasks: [], reconcile: { reviewToken, sufficient: true } };
    hash = 'b';
    await expect(run(tool, params, undefined, 'none')).rejects.toThrow(/reviewToken/);
    hash = 'a';
    expect((await run(tool, params, undefined, 'none')).isError).not.toBe(true);
  });
});

describe('day-indexed task search', () => {
  it('walks all 1,001 hits with bounded pages, keyset ties, midnight, restart and an unrelated write', async () => {
    const { store, tool } = await harness(undefined, 2000);
    const tasks = Array.from({ length: 1001 }, (_, index) => ({
      id: index + 1,
      status: 'pending',
      subject: index === 1000 ? 'X'.repeat(50000) : 'Work',
      description: 'FIRST',
      updatedAt: index === 1000 ? '2026-05-01T23:59:59Z' : '2026-05-01T00:00:00Z',
    }));
    fs.writeFileSync(store.storePath, JSON.stringify({ rev: 2, tasks }));
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-05-01T23:59:59Z'));
    try {
      const params = { action: 'search', query: 'first' };
      expect(Check(RemoteTaskParamsSchema, params)).toBe(true);
      const first = await run(tool, params, undefined, 'child');
      let page = JSON.parse(text(first)) as Awaited<ReturnType<TaskStore['search']>>;
      expect(first.details).toEqual(page);
      expect(page).toMatchObject({ zone: 'UTC', date: '2026-05-01', total: 1001, changed: false });
      expect(page.tasks[0]?.id).toBe(1001);
      expect(page.continuation).toBeDefined();
      expect(page).not.toHaveProperty('reviewToken');
      const filter = { query: 'first', continuation: page.continuation };
      for (const changed of [
        { query: 'second' },
        { ready: false },
        { owner: 'me' },
        { status: 'failed' as const },
        { date: '2026-05-02' },
      ]) {
        await expect(store.search({ ...filter, ...changed })).rejects.toThrow('continuation');
      }
      await expect(store.search(filter, () => 'Australia/Sydney')).rejects.toThrow('continuation');
      await expect(
        new TaskStore({
          fileSystem: createNodePlatform().env(path.dirname(store.storePath)),
          hostProcess: process,
          path: testPath,
          storePath: store.storePath + '.other',
        }).search(filter),
      ).rejects.toThrow('continuation');
      now.mockReturnValue(Date.parse('2026-05-02T00:00:01Z'));
      await run(tool, { action: 'upsert', tasks: [{ subject: 'unrelated' }] });
      const restarted = new TaskStore({
        fileSystem: createNodePlatform().env(path.dirname(store.storePath)),
        hostProcess: process,
        path: testPath,
        storePath: store.storePath,
      });
      const ids: number[] = [];
      for (;;) {
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(16000);
        expect(page.tasks.length).toBeGreaterThan(0);
        ids.push(...page.tasks.map((task) => task.id));
        expect(page.omitted).toBe(1001 - ids.length);
        if (!page.continuation) break;
        page = await restarted.search({ query: 'first', continuation: page.continuation });
        expect(page).toMatchObject({
          total: 1001,
          date: '2026-05-01',
          changed: true,
          refresh: expect.stringContaining('Repeat'),
        });
      }
      expect(ids).toEqual([1001, ...tasks.slice(0, -1).map((task) => task.id)]);
      expect((await restarted.readFresh()).tasks[1000]?.subject.length).toBe(50000);
    } finally {
      now.mockRestore();
    }
  });

  it('serves the same search and get from MCP using the current person zone', async () => {
    const { store } = await harness();
    const task = { id: 1, subject: 'MCP', status: 'pending', createdAt: '2026-04-04T15:30:00Z' };
    fs.writeFileSync(store.storePath, JSON.stringify({ tasks: [task] }));
    let timeZone = 'Australia/Sydney';
    const context = {
      path: testPath,
      execution: { cwd: directory, environment: { [STORE_PATH_ENV]: store.storePath }, sessionId: 'mcp' },
      services: {
        get: (name: string) => {
          if (name === PO_FS_SERVICE) return createNodePlatform().env(directory);
          if (name === PO_HOST_PROCESS_CONTRACT.name) return process;
          return name === PO_PERSON_TIME_ZONE_SERVICE ? { read: () => ({ timeZone }) } : undefined;
        },
      },
    } as unknown as PoMcpPluginContext;
    if (typeof taskMcp !== 'function') throw new Error('Expected MCP factory');
    const tool = taskMcp(context) as unknown as Tool;
    const params = { action: 'search', date: '2026-04-05' };
    await expect(run(tool, params, undefined, 'none')).resolves.toMatchObject({
      structuredContent: { total: 1, tasks: [{ id: 1 }] },
    });
    timeZone = 'UTC';
    await expect(run(tool, params, undefined, 'none')).resolves.toMatchObject({ structuredContent: { total: 0 } });
    await expect(run(tool, { action: 'get', id: 1 }, undefined, 'none')).resolves.toMatchObject({
      structuredContent: { tasks: [task] },
    });
  });

  it('handles the Sydney DST repeat, failed blockers on another day and same-revision reloads', async () => {
    const { store } = await harness();
    const zone = () => 'Australia/Sydney';
    const filter = { date: '2026-04-05', owner: 'me', query: 'fInD' };
    const tasks = [
      { id: 1, subject: 'other', status: 'failed', createdAt: '2026-04-04T12:59:59Z' },
      { id: 2, subject: 'Find', owner: 'me', status: 'pending', blockedBy: [1], createdAt: '2026-04-04T15:30:00Z' },
      {
        id: 3,
        subject: 'find',
        owner: 'me',
        status: 'pending',
        blockedBy: [4, 5, 99],
        createdAt: '2026-04-04T16:30:00Z',
      },
      { id: 4, subject: 'x', status: 'deleted', createdAt: '2026-04-05T13:59:59Z' },
      { id: 5, subject: 'x', status: 'completed', createdAt: '2026-04-05T14:00:00Z' },
    ];
    fs.writeFileSync(store.storePath, JSON.stringify({ tasks }));
    expect((await store.search({ date: filter.date }, zone)).tasks.map((t) => t.id)).toEqual([4, 3, 2]);
    expect((await store.search({ ...filter, ready: true }, zone)).tasks.map((t) => t.id)).toEqual([3]);
    expect((await store.search({ ...filter, ready: false }, zone)).tasks.map((t) => t.id)).toEqual([2]);
    expect((await store.search(filter, () => 'invalid/zone')).total).toBe(0);
    expect((await store.search(filter, zone)).total).toBe(2);
    Object.assign(tasks[2], { updatedAt: '2026-04-05T14:00:00Z' });
    fs.writeFileSync(store.storePath, JSON.stringify({ tasks }));
    expect((await store.search(filter, zone)).tasks.map((t) => t.id)).toEqual([2]);
    const tool = createHeadlessTaskTool(store, undefined, 15, zone);
    expect((await run(tool, { action: 'get', id: 2 })).details).toMatchObject({ tasks: [{ id: 2 }] });
    expect((await run(tool, { action: 'search', ...filter, status: 'pending' })).details).toMatchObject({
      total: 1,
      tasks: [{ id: 2 }],
    });
  });
});

describe('task upsert boundary', () => {
  it('returns a bare single-entry line rather than a bulk report', async () => {
    const { tool } = await harness();

    const result = await run(tool, { action: 'upsert', tasks: [{ subject: 'brand new' }] });

    expect(text(result)).toBe('Created #1: brand new (pending)');
  });

  it('commits the entries that pass and reports the failures without throwing', async () => {
    const { tool, store } = await harness();

    const result = await run(tool, {
      action: 'upsert',
      tasks: [{ subject: 'a' }, { id: 99, status: 'completed' }, { subject: 'b' }],
    });

    const rendered = text(result);
    expect(rendered).toContain('Upsert applied 2/3 entries; 1 failed.');
    expect(rendered).toContain('- [1] Failed #99: #99 not found');
    expect(rendered).toContain('Resend only the failed entries, corrected');
    expect((await store.readAsync()).tasks.map((task) => task.subject)).toEqual(['a', 'b']);
  });

  it('does not mark a partial batch as an error, so the applied rows still render', async () => {
    const { tool } = await harness();

    const result = await run(tool, { action: 'upsert', tasks: [{ subject: 'a' }, { id: 99 }] });

    expect((result.details as { error?: string }).error).toBeUndefined();
    expect((result.details as { upsert?: unknown }).upsert).toEqual({ applied: [1], failed: 1 });
  });

  it('reports the committed rev rather than the pre-write one', async () => {
    const { tool } = await harness();

    const result = await run(tool, { action: 'upsert', tasks: [{ subject: 'a' }] });

    expect((result.details as { rev: number }).rev).toBe(1);
  });

  it('rejects an upsert with no tasks array', async () => {
    const { tool } = await harness();

    await expect(run(tool, { action: 'upsert' })).rejects.toThrow(/requires a non-empty tasks array/);
  });

  it('reports the configured board limit and writes nothing past it', async () => {
    const { tool, store } = await harness(undefined, 2);
    await run(tool, { action: 'upsert', tasks: [{ subject: 'first' }, { subject: 'second' }] });

    expect(text(await run(tool, { action: 'upsert', tasks: [{ subject: 'third' }] }))).toMatch(
      /task limit of 2 reached; delete completed tasks first/,
    );
    expect((await store.readAsync()).tasks).toHaveLength(2);
  });
});

describe('task timebox time zone', () => {
  it('captures the zone the session reads when the timebox is set', async () => {
    const store = new TaskStore({
      fileSystem: createNodePlatform().env(directory),
      hostProcess: process,
      path: testPath,
      storePath: path.join(directory, 'tasks.json'),
    });
    await store.readAsync();
    let zone: string | undefined = 'Pacific/Kiritimati';
    const tool = createHeadlessTaskTool(store, undefined, DEFAULT_MAX_TASKS, () => zone);

    await run(tool, { action: 'upsert', tasks: [{ subject: 'Check inbox', timebox: { window: '1d', target: 1 } }] });
    expect(store.snapshot.tasks[0].timebox?.zone).toBe('Pacific/Kiritimati');

    zone = undefined;
    await run(tool, { action: 'upsert', tasks: [{ subject: 'Ship', timebox: '2h' }] });
    expect(store.snapshot.tasks[1].timebox?.zone).toBe('UTC');
    await run(tool, { action: 'upsert', tasks: [{ id: 1, status: 'in_progress' }] });
    const result = await run(tool, { action: 'upsert', tasks: [{ id: 1, status: 'completed' }] });
    expect(text(result)).toBe('Recorded a run of standing task #1 (back to pending)');
    expect(store.snapshot.tasks[0].runs).toMatchObject({ total: 1, count: 1 });
    store.dispose();
  });
});

describe('task tool delegation boundary', () => {
  it('refuses an oversized assignment receipt before any handoff', async () => {
    const { tool, delegation } = await harness();
    const assignments = Array.from({ length: 101 }, (_, i) => ({ id: i + 1, agent: 'reviewer' }));
    expect(await failure(run(tool, { action: 'assign', assignments }))).toContain('at most 100');
    expect(delegation.assign).not.toHaveBeenCalled();
  });

  it('returns only the affected rows for handoff and cancellation', async () => {
    const { tool } = await harness({ ok: true, message: 'done' });
    await run(tool, { action: 'upsert', tasks: [{ subject: 'Task one' }, { subject: 'Task two' }] });
    const assignment = await run(tool, {
      action: 'assign',
      assignments: [{ id: 2, agent: 'reviewer', instructions: 'private' }],
    });
    expect(assignment.details).toMatchObject({ tasks: [{ id: 2 }] });
    expect(JSON.stringify(assignment.details)).not.toContain('private');
    const cancelled = await run(tool, { action: 'cancel', id: 2 });
    expect(cancelled.details).toMatchObject({ tasks: [{ id: 2 }] });
  });
  it('exposes assign-time fields only inside assignments[]', () => {
    expect(TaskParamsSchema.properties).not.toHaveProperty('agent');
    expect(TaskParamsSchema.properties).not.toHaveProperty('model');
    expect(TaskAssignmentSchema.properties).toHaveProperty('agent');
    expect(TaskAssignmentSchema.properties).toHaveProperty('model');
  });

  it('surfaces reducer failures to the host', async () => {
    const { tool } = await harness();

    await expect(run(tool, { action: 'get', id: 99 })).rejects.toThrow(/#99 not found/);
  });

  it('reports delegation progress and rejects unsuccessful outcomes', async () => {
    const { tool } = await harness();
    const onUpdate = vi.fn();

    expect(
      await failure(run(tool, { action: 'assign', assignments: [{ id: 1, agent: 'reviewer' }] }, onUpdate)),
    ).toMatch(/#1 is blocked by #2/);

    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ content: [{ type: 'text', text: 'Delegating 1 task...' }] }),
    );
  });

  it('forwards the assign-time context pack to the delegation manager', async () => {
    const { tool, delegation } = await harness({ ok: true, message: 'Delegated #1 to worker' });

    await run(tool, {
      action: 'assign',
      assignments: [{ id: 1, agent: 'worker', relevantFiles: ['src/a.ts'], priorFindings: 'the parser lives in a.ts' }],
    });

    expect(delegation.assign).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ relevantFiles: ['src/a.ts'], priorFindings: 'the parser lives in a.ts' }),
    );
  });

  it('batches independent assignments in one indexed result', async () => {
    const { tool, delegation } = await harness({ ok: true, message: 'delegated' });
    const assign = vi.mocked(delegation.assign);
    assign
      .mockResolvedValueOnce({ ok: true, message: 'first started' })
      .mockResolvedValueOnce({ ok: false, message: '#2 is blocked by #4' })
      .mockResolvedValueOnce({ ok: true, message: 'third started' });
    const onUpdate = vi.fn();

    const result = await run(
      tool,
      {
        action: 'assign',
        assignments: [
          {
            id: 1,
            agent: 'architect',
            relevantFiles: ['src/index.ts'],
            model: 'openai-codex/child:high',
          },
          { id: 2, agent: 'reviewer' },
          { id: 3, agent: 'experience' },
        ],
      },
      onUpdate,
    );

    expect(text(result)).toBe(
      [
        'Assigned 2/3 tasks; 1 failed.',
        '- [0] Delegated #1 to architect',
        '- [1] Failed #2 → reviewer: #2 is blocked by #4',
        '- [2] Delegated #3 to experience',
        '',
        'Successful assignments are already running. Retry only the failed entries after correcting their task state or arguments; do not resend successful entries.',
      ].join('\n'),
    );
    expect((result.details as { assignment?: unknown }).assignment).toEqual({ assigned: [1, 3], failed: 1 });
    expect(assign).toHaveBeenCalledTimes(3);
    expect(assign).toHaveBeenNthCalledWith(
      1,
      1,
      expect.objectContaining({
        agent: 'architect',
        relevantFiles: ['src/index.ts'],
        model: 'openai-codex/child:high',
      }),
    );
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ content: [{ type: 'text', text: 'Delegating 3 tasks...' }] }),
    );
  });

  it('throws when no entry in an assignment batch starts', async () => {
    const { tool, delegation } = await harness();

    expect(
      await failure(
        run(tool, {
          action: 'assign',
          assignments: [
            { id: 1, agent: 'architect' },
            { id: 2, agent: 'reviewer' },
          ],
        }),
      ),
    ).toMatch(/Assigned 0\/2 tasks; 2 failed[\s\S]*Failed #2 → reviewer/);
    expect(delegation.assign).toHaveBeenCalledTimes(2);
  });

  it('keeps a partial batch result when one delegation call throws unexpectedly', async () => {
    const { tool, delegation } = await harness({ ok: true, message: 'delegated' });
    vi.mocked(delegation.assign)
      .mockResolvedValueOnce({ ok: true, message: 'first started' })
      .mockRejectedValueOnce(new Error('store unavailable'));

    const result = await run(tool, {
      action: 'assign',
      assignments: [
        { id: 1, agent: 'architect' },
        { id: 2, agent: 'reviewer' },
      ],
    });

    expect(text(result)).toContain('Assigned 1/2 tasks; 1 failed.');
    expect(text(result)).toContain('Failed #2 → reviewer');
    expect(text(result)).toContain('store unavailable');
    expect(text(result)).toContain('do not resend successful entries');
  });

  it('rejects the removed top-level single-assignment form', async () => {
    const { tool, delegation } = await harness();

    expect(
      await failure(run(tool, { action: 'assign', id: 1, agent: 'architect', model: 'openai-codex/child:high' })),
    ).toMatch(/Invalid task parameters: \/agent|assign requires a non-empty assignments\[\]/);
    expect(delegation.assign).not.toHaveBeenCalled();
  });

  it('requires a non-empty assignments batch', async () => {
    const { tool, delegation } = await harness();

    expect(await failure(run(tool, { action: 'assign' }))).toMatch(/assign requires a non-empty assignments\[\]/);
    expect(delegation.assign).not.toHaveBeenCalled();
  });

  it('returns a successful cancellation', async () => {
    const { tool } = await harness({ ok: true, message: 'Cancelling delegation for #1' });

    const result = await run(tool, { action: 'cancel', id: 1 });

    expect(result.content[0]).toEqual({ type: 'text', text: 'Cancelling delegation for #1' });
  });
});

describe('task tool caller gate', () => {
  it('keeps delegation with the main agent and refuses every child write while allowing reads', async () => {
    const { tool, delegation } = await harness({ ok: true, message: 'started' });
    await run(tool, { action: 'upsert', tasks: [{ subject: 'Ship' }] });
    for (const caller of ['child', 'none'] as const) {
      for (const params of [
        { action: 'assign', assignments: [{ id: 1, agent: 'worker' }] },
        { action: 'cancel', id: 1 },
      ]) {
        expect(await failure(run(tool, params, undefined, caller))).toContain('Only the main agent');
      }
    }
    expect(delegation.assign).not.toHaveBeenCalled();
    for (const params of [
      { action: 'upsert', tasks: [{ id: 1, status: 'in_progress' }] },
      { action: 'delete', id: 1 },
      { action: 'clear' },
    ]) {
      expect(await failure(run(tool, params, undefined, 'child'))).toContain('Only the main agent');
    }
    expect(text(await run(tool, { action: 'list' }, undefined, 'child'))).toContain('[pending] #1 Ship');
    expect(text(await run(tool, { action: 'get', id: 1 }, undefined, 'child'))).toContain('#1 [pending] Ship');
  });

  it('wires the cross-call guidelines onto the direct tool', async () => {
    const { tool } = await harness();
    expect(tool.promptGuidelines).toBe(DEFAULT_PROMPT_GUIDELINES);
  });
});
describe('remote task tool', () => {
  it('tracks tasks but refuses delegation without a manager', async () => {
    const store = new TaskStore({
      fileSystem: createNodePlatform().env(directory),
      hostProcess: process,
      path: testPath,
      storePath: path.join(directory, 'tasks.json'),
    });
    await store.readAsync();
    const tool = createHeadlessTaskTool(store, undefined, 50);
    const created = await tool.execute(
      'c1',
      { action: 'upsert', tasks: [{ subject: 'Write plan' }] },
      undefined,
      undefined,
      {} as never,
    );
    expect(created.isError).not.toBe(true);
    for (const params of [
      { action: 'assign', assignments: [{ id: 1, agent: 'worker' }] },
      { action: 'cancel', id: 1 },
    ]) {
      // No caller, as remote MCP calls arrive: the missing manager is reported first.
      const result = await tool.execute('c2', params as never, undefined, undefined, {} as never);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('Delegation is not available');
    }
  });

  it('advertises only tracking actions', () => {
    expect(Check(RemoteTaskParamsSchema, { action: 'list' })).toBe(true);
    expect(Check(RemoteTaskParamsSchema, { action: 'assign' })).toBe(false);
    expect(RemoteTaskParamsSchema.properties).not.toHaveProperty('assignments');
  });
});

it('does not commit a cancelled update and releases the lock for the next caller', async () => {
  const store = new TaskStore({
    fileSystem: createNodePlatform().env(directory),
    hostProcess: process,
    path: testPath,
    storePath: path.join(directory, 'tasks.json'),
    invocation: { runExit: Effect.runPromiseExit },
  });
  const tool = createHeadlessTaskTool(store, undefined, DEFAULT_MAX_TASKS);
  const params = { action: 'upsert', tasks: [{ subject: 'cancelled' }] };
  const controller = new AbortController();
  const pending = tool.execute('cancel', params as never, controller.signal, undefined, { caller: 'main' } as never);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect((await store.readFresh()).tasks).toHaveLength(0);
  await run(tool, { action: 'upsert', tasks: [{ subject: 'next' }] });
  expect((await store.readFresh()).tasks.map((task) => task.subject)).toEqual(['next']);
});

it('rechecks protected completion under lock and retains evidence across restart', async () => {
  const { store, tool } = await harness();
  const service = createTaskService(store, 10, () => true);
  const binding = { key: 'x', definition: 'v1', subject: 'Review', description: 'X', target: 2, timezone: 'UTC' };
  const changed = vi.fn();
  store.onExternalChange(changed);
  await service.reconcile([binding], () => true);
  await service.reconcile([binding], () => true);
  expect(changed).toHaveBeenCalledOnce();
  const start = { action: 'upsert', tasks: [{ id: 1, status: 'in_progress' }] };
  const done = { action: 'upsert', tasks: [{ id: 1, status: 'completed', evidence: ['call-123'] }] };
  await run(tool, start);
  if (typeof taskMcp !== 'function') throw new Error('Expected MCP factory');
  const remote = taskMcp({
    path: testPath,
    execution: { cwd: directory, environment: { [STORE_PATH_ENV]: store.storePath }, sessionId: 'mcp' },
    services: {
      get: (name: string) => {
        if (name === PO_FS_SERVICE) return createNodePlatform().env(directory);
        if (name === PO_HOST_PROCESS_CONTRACT.name) return process;
        return undefined;
      },
    },
  } as unknown as PoMcpPluginContext) as unknown as Tool;
  expect(text(await run(remote, done, undefined, 'none'))).toContain('session reviewer');
  const hook = async () => ({ evidenceIds: ['record'], isCurrent: () => true });
  const stop = service.registerCompletionHook(async () => {
    await service.reconcile([{ ...binding, definition: 'v2' }], () => true);
    return hook();
  });
  await run(tool, done);
  stop();
  expect((await service.inspect())[0].credits).toBeUndefined();
  await run(tool, start);
  service.registerCompletionHook(hook);
  await Promise.all([run(tool, done), run(tool, done)]);
  const wake = (board: TaskStore) =>
    createTimeboxWakeProvider({ tasks: () => board.snapshot.tasks }).records(Date.now(), 0);
  const before = await wake(store);
  expect(before).toMatchObject([{ due: true, deliveryKey: expect.any(String) }]);
  const restart = new TaskStore({
    fileSystem: createNodePlatform().env(path.dirname(store.storePath)),
    hostProcess: process,
    path: testPath,
    storePath: store.storePath,
    invocation: { runExit: Effect.runPromiseExit },
  });
  await restart.readAsync();
  expect(restart.snapshot.tasks[0].runs?.count).toBe(1);
  expect(restart.snapshot.tasks[0].credits).toHaveLength(1);
  expect(await wake(restart)).toEqual(before);
  createTaskService(restart, 10, () => true).registerCompletionHook(hook);
  const next = createHeadlessTaskTool(restart, undefined, 10);
  await run(next, start);
  expect(text(await run(next, done))).toContain('already credited');
  expect(restart.snapshot.tasks[0].runs?.count).toBe(1);
});

it('refuses missing, rejected or expired proof and protects the standing definition', async () => {
  const { store, tool } = await harness();
  const service = createTaskService(store, 10, () => true);
  await service.reconcile(
    [{ key: 'x', definition: 'v1', subject: 'Review', description: 'X', target: 1, timezone: 'UTC' }],
    () => true,
  );
  const review = vi.fn(async () => {
    throw new Error('Review rejected: no execution');
  });
  service.registerCompletionHook(review);
  const update = (item: Record<string, unknown>) => run(tool, { action: 'upsert', tasks: [{ id: 1, ...item }] });
  expect(text(await update({ timebox: '2d' }))).toContain('Protected');
  expect(text(await update({ status: 'deleted' }))).toContain('Protected');
  await update({ status: 'in_progress' });
  expect(text(await update({ status: 'completed' }))).toContain('Cite current');
  const done = { status: 'completed', evidence: ['record'] };
  expect(text(await update(done))).toContain('Review rejected');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86400000);
  try {
    expect(text(await update(done))).toContain('expired');
  } finally {
    clock.mockRestore();
  }
  expect(review).toHaveBeenCalledOnce();
  expect((await service.inspect())[0].runs).toBeUndefined();
});

it('uses session coverage until unregistered, then restores playbook setup', async () => {
  const { store } = await harness();
  const service = createTaskService(store, 10, () => true);
  const provider = createTimeboxWakeProvider({
    tasks: () => store.snapshot.tasks,
    coverage: (tasks) => store.coverageHook?.(tasks),
  });
  const read = () => provider.readState!(Date.now(), 3600000);
  const original = await read();
  const unregister = service.registerCoverageHook(() => ({ fallbackCovered: true }));
  expect(await read()).toEqual({ fallbackCovered: true });
  unregister();
  expect(await read()).toEqual(original);
});
