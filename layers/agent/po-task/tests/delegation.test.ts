import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoChildSessionService } from '@agimon-ai/po-core/childSession';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { PoServerEvent, PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import {
  type DelegationAccepted,
  type DelegationCancel,
  type DelegationResult,
  type DelegationRequest,
  type DelegationStarted,
  type DelegationUpdate,
  PO_DELEGATION_ACCEPTED_EVENT,
  PO_DELEGATION_CANCELLED_EVENT,
  PO_DELEGATION_FINISHED_EVENT,
  PO_DELEGATION_REQUESTED_EVENT,
  PO_DELEGATION_STARTED_EVENT,
  PO_DELEGATION_UPDATED_EVENT,
  type PoDelegationService,
} from '@agimon-ai/po-session/delegation';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import {
  DelegationManager,
  type DelegationManagerOptions,
  type DelegationNotifier,
  type DelegationPlatform,
  ERR_CANCEL_UNACKNOWLEDGED,
  ERR_CHILD_SESSION,
  ERR_NO_RUNTIME,
  MAX_BRIEF_FILES,
} from '../src/exports/delegationManager';
import { TASK_EVENT, type TaskErrorSink, type TaskEventSink } from '../src/exports/logSinkTelemetry';
import { resolveSessionKey, resolveStorePath } from '../src/exports/storePaths';
import { applyTaskMutation } from '../src/exports/storeReducer';
import { TaskStore } from '../src/exports/storeTaskStore';
import type { Task } from '../src/exports/storeTypes';
import { DEFAULT_PROMPT_GUIDELINES } from '../src/exports/toolPromptGuidelines';
import { TaskParamsSchema } from '../src/schemas/task';
import { makeDeliveryCoordination } from '../src/services/delegation';
import { createTaskObligationService } from '../src/services/taskObligation';
import { MSG_ALL_COMPLETE_CLEAR } from '../src/services/taskResult';
import { createTaskService } from '../src/services/taskService';
import { TaskPersistence } from '../src/services/taskStore/sync';
import { transcriptDrain } from '../src/services/transcriptDrain';
import { testPath } from './testPath';

/** The slice of the server scope the manager listens through. */
class EventRoot implements Pick<PoServerScopeService, 'on'> {
  private readonly listeners = new Map<string, Set<(payload: unknown) => void>>();

  on<T>(event: PoServerEvent<T>, listener: (payload: T) => void): () => void {
    const set = this.listeners.get(event.name) ?? new Set();
    this.listeners.set(event.name, set);
    const entry = listener as (payload: unknown) => void;
    set.add(entry);
    return () => set.delete(entry);
  }

  emit<T>(event: PoServerEvent<T>, payload: T): void {
    for (const listener of Array.from(this.listeners.get(event.name) ?? [])) listener(payload);
  }
}

/** Minimal Team service mounted on a scope event root. */
class FakeBus {
  readonly emitted: Array<{ channel: unknown; data: unknown }> = [];
  readonly root = new EventRoot();
  readonly service: PoDelegationService = {
    sessionId: 'session-1',
    generation: 'test-generation',
    request: async (request) => {
      this.emitted.push({ channel: PO_DELEGATION_REQUESTED_EVENT, data: request });
    },
    cancel: (request) => {
      this.emitted.push({ channel: PO_DELEGATION_CANCELLED_EVENT, data: request });
    },
  };

  bind(manager: DelegationManager): void {
    manager.bind(this.root, this.service);
  }

  emit(channel: unknown, data: unknown): void {
    const payload = this.normalizePayload(data);
    if (channel === PO_DELEGATION_ACCEPTED_EVENT) {
      delete payload.runId;
      this.root.emit(PO_DELEGATION_ACCEPTED_EVENT, payload as unknown as DelegationAccepted);
    } else if (channel === PO_DELEGATION_STARTED_EVENT) {
      this.root.emit(PO_DELEGATION_STARTED_EVENT, payload as unknown as DelegationStarted);
    } else if (channel === PO_DELEGATION_UPDATED_EVENT) {
      this.root.emit(PO_DELEGATION_UPDATED_EVENT, payload as unknown as DelegationUpdate);
    } else if (channel === PO_DELEGATION_FINISHED_EVENT) {
      this.root.emit(PO_DELEGATION_FINISHED_EVENT, payload as unknown as DelegationResult);
    } else if (channel === PO_DELEGATION_CANCELLED_EVENT) {
      this.service.cancel(payload as unknown as DelegationCancel);
    }
  }

  lastRequest(): DelegationRequest {
    const entry = [...this.emitted].reverse().find((item) => item.channel === PO_DELEGATION_REQUESTED_EVENT);
    return entry?.data as DelegationRequest;
  }

  private normalizePayload(data: unknown): Record<string, unknown> {
    const payload = { ...(data as Record<string, unknown>) };
    delete payload.version;
    if (typeof payload.requestId === 'string' && typeof payload.runId !== 'string') {
      payload.runId = `run:${payload.requestId}`;
    }
    return payload;
  }
}

const SUBAGENT_DELEGATION_ACCEPTED_EVENT = PO_DELEGATION_ACCEPTED_EVENT;
const SUBAGENT_DELEGATION_CANCEL_EVENT = PO_DELEGATION_CANCELLED_EVENT;
const SUBAGENT_DELEGATION_RESPONSE_EVENT = PO_DELEGATION_FINISHED_EVENT;
const SUBAGENT_DELEGATION_STARTED_EVENT = PO_DELEGATION_STARTED_EVENT;
const SUBAGENT_DELEGATION_UPDATE_EVENT = PO_DELEGATION_UPDATED_EVENT;

let directory: string;
let storePath: string;
let store: TaskStore;
let bus: FakeBus;
let notify: Mock<DelegationNotifier>;
let report: { error: Mock<TaskErrorSink>; warn: Mock<TaskErrorSink>; event: Mock<TaskEventSink> };
let manager: DelegationManager;
let nextRequestId = 0;

function createTestPlatform(environment: Readonly<Record<string, string | undefined>>): DelegationPlatform {
  return {
    environment,
    processId: process.pid,
    createRequestId: () => `request-${++nextRequestId}`,
    formatBriefPath: (entry, cwd) => {
      if (!path.isAbsolute(entry)) return path.normalize(entry);
      const relative = path.relative(cwd, entry);
      return relative && !relative.startsWith('..') ? relative : entry;
    },
  };
}

function flush(ms = 30): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function seed(subject: string, blockedBy?: number[]): Promise<Task> {
  const { value } = await store.mutate((document) => {
    const result = applyTaskMutation(document, 'upsert', {
      tasks: [{ subject, ...(blockedBy ? { blockedBy } : {}) }],
    });
    return { document: result.document, value: result.document.tasks.at(-1)! };
  });
  return value;
}

async function taskById(id: number): Promise<Task | undefined> {
  return (await store.readAsync()).tasks.find((task) => task.id === id);
}

async function waitForStarted(taskId: number): Promise<void> {
  await vi.waitFor(async () => expect((await taskById(taskId))?.delegation?.state).toBe('running'));
}

async function waitForSettled(): Promise<void> {
  await vi.waitFor(() => expect(manager.listActiveWork()).toEqual([]));
}

function makeManager(
  env: NodeJS.ProcessEnv = {},
  overrides: Partial<DelegationManagerOptions> = {},
): DelegationManager {
  const created = new DelegationManager({
    store,
    cwd: directory,
    platform: createTestPlatform(env),
    notify,
    getSessionId: () => 'session-1',
    // Generous so a loaded run never trips it; tests that need it to fire pass their own.
    startedTimeoutMs: 2_000,
    onNotifyError: vi.fn(),
    report,
    ...overrides,
  });
  bus.bind(created);
  return created;
}

beforeEach(() => {
  nextRequestId = 0;
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-task-delegation-'));
  storePath = path.join(directory, 'tasks.json');
  store = new TaskStore({
    fileSystem: createNodePlatform().env(directory),
    hostProcess: process,
    path: testPath,
    storePath,
  });
  bus = new FakeBus();
  notify = vi.fn();
  report = { error: vi.fn(), warn: vi.fn(), event: vi.fn() };
  manager = makeManager();
});

afterEach(async () => {
  vi.restoreAllMocks();
  manager.dispose();
  store.dispose();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('prompt-led allocation guidance', () => {
  it('requires discovery, tracked fan-out, dependency follow-up, and explicit recovery', () => {
    const guidelines = DEFAULT_PROMPT_GUIDELINES.join('\n');

    expect(guidelines).toContain('call subagent {"action":"agents"}');
    expect(guidelines).toContain('use an exact discovered name');
    expect(guidelines).toContain('Prefer a general-purpose write-capable agent such as delegate or worker');
    expect(guidelines).toContain('focused inlineAgent only for read-only work');
    expect(guidelines).toContain('Apply the session delegation criteria before choosing what to delegate');
    expect(guidelines).toContain('Assign through assignments[] even for a single task');
    expect(guidelines).toContain('Put independent ready tasks in one batch');
    expect(guidelines).toContain('"assignments":[{"id":1,"agent":"researcher"}');
    expect(guidelines).toContain('rather than repeated calls or multi_tool');
    expect(guidelines).toContain('do not start a direct subagent run for work already on the task list');
    expect(guidelines).toContain('Successful entries keep running when another entry fails');
    expect(guidelines).toContain('retry only the failures');
    expect(guidelines).toContain('reconsider it promptly');
    expect(guidelines).toContain('If a child asks for a decision');
    expect(guidelines).toContain('an assignment fails to start');
  });

  /** The single-entry form is a schema rule, so it is pinned where it is stated. */
  it('states the assignments[] entry rule on the parameters, not in the guidelines', () => {
    const parameters = JSON.stringify(TaskParamsSchema);

    expect(parameters).toContain('Required for assign, one entry per task, including when there is only one');
    expect(parameters).toContain('Not accepted by upsert or assign');
  });

  it('documents Task-specific context fields without repeating Team handoff policy', () => {
    const guidelines = DEFAULT_PROMPT_GUIDELINES.join('\n');

    expect(guidelines).toContain('Fill relevantFiles only with files you actually read or located');
    expect(guidelines).toContain('priorFindings only with verified facts');
    expect(guidelines).toContain('guessed path costs more than an omitted one');
    expect(guidelines).toContain('in a few lines, not directives');
    expect(guidelines).toContain('extended at assign time by instructions, relevantFiles and priorFindings');
    expect(guidelines).toContain('do not repeat one in the other');
    expect(guidelines).not.toContain('A fresh-context child starts with none of your context');
    expect(guidelines).not.toContain('reads known paths directly');
    expect(guidelines).not.toContain('widens discovery only for a concrete missing dependency');
  });

  it('leaves general delegation behavior to the Team orchestrator prompt', () => {
    const guidelines = DEFAULT_PROMPT_GUIDELINES.join('\n');

    expect(guidelines).not.toContain('Assign every unblocked pending task');
    expect(guidelines).not.toContain('After assigning work, continue non-overlapping parent work or end your turn');
    expect(guidelines).not.toContain('Do not poll in a loop');
    expect(guidelines).not.toContain('Completion notifications wake the parent session');
    expect(guidelines).not.toContain('Read the completion or failure result before deciding what to do next');
    expect(guidelines).toContain('Po Task records delegated lifecycle and results on the task itself');
  });

  it('permits batching a plan while still forbidding batched progress', () => {
    const guidelines = DEFAULT_PROMPT_GUIDELINES.join('\n');

    expect(guidelines).toContain('Batch the whole plan in one upsert');
    expect(guidelines).toContain('Report progress one call at a time');
    expect(guidelines).toContain('never batched at the end of a turn');
    expect(guidelines).toContain('delegated tasks run in parallel and do not count');
    expect(guidelines).toContain('Resend only the corrected failures');
    expect(guidelines).toContain('resending an applied entry with no id creates a duplicate task');
  });
});

describe('assign context pack', () => {
  function assignedEvent(): Record<string, unknown> {
    const call = report.event.mock.calls.find(([event]) => event === TASK_EVENT.delegationAssigned);
    return (call?.[1] ?? {}) as Record<string, unknown>;
  }

  function completedEvent(): Record<string, unknown> {
    const call = report.event.mock.calls.find(([event]) => event === TASK_EVENT.delegationCompleted);
    return (call?.[1] ?? {}) as Record<string, unknown>;
  }

  it('renders located files and prior findings ahead of the coordination line', async () => {
    const task = await seed('Fix the reducer');

    await manager.assign(task.id, {
      agent: 'worker',
      relevantFiles: ['src/store/reducer.ts', 'tests/reducer.test.ts'],
      priorFindings: 'applyTaskMutation owns the ref resolution',
    });

    const { prompt } = bus.lastRequest();
    expect(prompt).toContain('Parent context — consume before repository discovery:');
    expect(prompt).toContain(
      '- Parent-verified files (read these first with direct reads): src/store/reducer.ts, tests/reducer.test.ts',
    );
    expect(prompt).toContain(
      '- Established facts (do not re-derive unless direct evidence contradicts them): applyTaskMutation owns the ref resolution',
    );
    expect(prompt).toContain('This pack satisfies initial repository/context exploration.');
    expect(prompt).toContain('Do not begin with repository-wide listing, find, or grep.');
    expect(prompt).toContain('naming a concrete missing dependency or invalid path');
    expect(prompt).not.toContain('the list may be incomplete');
    expect(prompt.indexOf('Parent context')).toBeLessThan(prompt.indexOf('Coordination:'));
  });

  it('relativizes paths inside cwd, keeps outside paths absolute, and drops blanks and repeats', async () => {
    const task = await seed('Trace the handler');
    const outside = path.join(path.sep, 'elsewhere', 'vendor.ts');

    await manager.assign(task.id, {
      agent: 'worker',
      relevantFiles: [path.join(directory, 'src/a.ts'), './src/a.ts', '  ', 'src/a.ts', outside],
    });

    const { prompt } = bus.lastRequest();
    expect(prompt).toContain(`- Parent-verified files (read these first with direct reads): src/a.ts, ${outside}`);
    expect(prompt).not.toContain('..');
  });

  it('renders an established-facts-only pack without an empty file line', async () => {
    const task = await seed('Use a known invariant');

    await manager.assign(task.id, {
      agent: 'worker',
      priorFindings: 'parseConfig already rejects unknown keys',
    });

    const { prompt } = bus.lastRequest();
    expect(prompt).toContain('Parent context — consume before repository discovery:');
    expect(prompt).toContain(
      '- Established facts (do not re-derive unless direct evidence contradicts them): parseConfig already rejects unknown keys',
    );
    expect(prompt).not.toContain('Parent-verified files');
  });

  it('caps the file list and truncates prior findings', async () => {
    const task = await seed('Audit everything');
    const files = Array.from({ length: MAX_BRIEF_FILES + 4 }, (_, index) => `src/file-${index}.ts`);

    await manager.assign(task.id, { agent: 'worker', relevantFiles: files, priorFindings: 'x'.repeat(2000) });

    const { prompt } = bus.lastRequest();
    expect(prompt).toContain(`src/file-${MAX_BRIEF_FILES - 1}.ts`);
    expect(prompt).not.toContain(`src/file-${MAX_BRIEF_FILES}.ts`);
    expect(prompt).toContain('… (truncated)');
    expect(assignedEvent()['delegation.context_file_count']).toBe(MAX_BRIEF_FILES);
  });

  it('records the pack shape and a larger brief on the assignment event', async () => {
    const bare = await seed('Bare assign');
    await manager.assign(bare.id, { agent: 'worker' });
    const bareEvent = assignedEvent();

    expect(bareEvent['delegation.context_present']).toBe(false);
    expect(bareEvent['delegation.context_file_count']).toBe(0);
    expect(bareEvent['delegation.context_notes_length']).toBe(0);
    expect(bareEvent['delegation.agent_name']).toBe('worker');

    report.event.mockClear();
    const packed = await seed('Packed assign');
    await manager.assign(packed.id, {
      agent: 'worker',
      relevantFiles: ['src/a.ts'],
      priorFindings: 'the parser is in a.ts',
    });
    const packedEvent = assignedEvent();

    expect(packedEvent['delegation.context_present']).toBe(true);
    expect(packedEvent['delegation.context_file_count']).toBe(1);
    expect(packedEvent['delegation.context_notes_length']).toBe('the parser is in a.ts'.length);
    expect(packedEvent['delegation.brief_length']).toBeGreaterThan(bareEvent['delegation.brief_length'] as number);
  });

  it('carries the pack shape and the child cost onto the completion event', async () => {
    const task = await seed('Ship it');
    await manager.assign(task.id, { agent: 'worker', relevantFiles: ['src/a.ts'] });
    const { requestId } = bus.lastRequest();

    // An update lands first in a real run: the pack shape must survive it.
    bus.emit(SUBAGENT_DELEGATION_STARTED_EVENT, { version: 1, requestId });
    await waitForStarted(task.id);
    bus.emit(SUBAGENT_DELEGATION_UPDATE_EVENT, { version: 1, requestId, toolCount: 3, durationMs: 400 });
    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
      version: 1,
      requestId,
      status: 'completed',
      toolCount: 9,
      durationMs: 1234,
    });
    await waitForSettled();

    const event = completedEvent();
    expect(event['delegation.outcome']).toBe('completed');
    expect(event['delegation.context_present']).toBe(true);
    expect(event['delegation.context_file_count']).toBe(1);
    expect(event['delegation.tool_count']).toBe(9);
    expect(event['delegation.duration_ms']).toBe(1234);
  });

  it('reports a failed outcome without cost metrics when the run never starts', async () => {
    manager.dispose();
    manager = makeManager({}, { startedTimeoutMs: 60 });
    const task = await seed('Never starts');
    await manager.assign(task.id, { agent: 'worker' });
    await vi.waitFor(() => expect(completedEvent()['delegation.outcome']).toBe('failed'));

    const event = completedEvent();
    expect(event['delegation.context_present']).toBe(false);
    expect(event).not.toHaveProperty('delegation.tool_count');
    expect(event).not.toHaveProperty('delegation.duration_ms');
  });
});

describe('assign', () => {
  it('uses the active session pwd after switching sessions', async () => {
    manager.setCwd('/external/worktree/subdir');
    const task = await seed('Inspect the checkout');
    await manager.assign(task.id, { agent: 'reviewer' });
    expect(bus.lastRequest().cwd).toBe('/external/worktree/subdir');
  });

  it('emits a v1 delegation request carrying the task brief', async () => {
    const task = await seed('Add reducer tests');

    const outcome = await manager.assign(task.id, { agent: 'reviewer', instructions: 'focus on edge cases' });

    expect(outcome.ok).toBe(true);
    const request = bus.lastRequest();
    expect(request.requestId).toBe('request-1');
    expect(request.agent).toBe('reviewer');
    expect(request.context).toBeUndefined();
    expect(request.cwd).toBe(directory);
    expect(request.prompt).toContain('Add reducer tests');
    expect(request.prompt).toContain('focus on edge cases');
    expect(request.prompt).toContain('Coordination: work directly without changing the task record');
    expect(request.prompt).toContain('ask main through intercom only for blockers or decisions');
    expect(request.prompt).toContain('report changed files and verification when done');
    expect(request.prompt).not.toContain('Delegation coordination:');
    // The child works the task, it does not write the task record.
    expect(request.prompt).not.toContain('"action":"upsert"');
    expect(request.prompt).not.toContain('status":"in_progress"');
    // No pack supplied means no section headers at all: the brief is the child's
    // whole context, so an empty header would be pure token cost.
    expect(request.prompt).not.toContain('Parent context — consume before repository discovery');
    expect(request.prompt).not.toContain('Parent-verified files');
    expect(request.prompt).not.toContain('Established facts');
    expect(outcome.message).toContain('runs independently of this turn');
    expect(outcome.message).toContain('Continue non-overlapping work, or end your turn');
  });

  it('forwards an explicit fork context without changing it', async () => {
    const task = await seed('Review the current plan');

    await manager.assign(task.id, { agent: 'planner', context: 'fork' });

    expect(bus.lastRequest().context).toBe('fork');
  });

  it('records the delegation on the task and claims ownership', async () => {
    const task = await seed('Add reducer tests');

    await manager.assign(task.id, { agent: 'reviewer', model: 'claude-opus-5' });

    const stored = await taskById(task.id);
    expect(stored?.owner).toBe('reviewer');
    expect(stored?.delegation).toMatchObject({ agent: 'reviewer', state: 'requested', model: 'claude-opus-5' });
    expect(stored?.delegation?.pid).toBe(process.pid);
  });

  it('passes a one-shot inline agent through the typed delegation request', async () => {
    const task = await seed('Inspect schemas');

    await manager.assign(task.id, {
      agent: 'schema-explorer',
      inlineAgent: { systemPrompt: 'Inspect schema boundaries without writing files.' },
    });

    expect(bus.lastRequest()).toMatchObject({
      agent: 'schema-explorer',
      inlineAgent: { systemPrompt: 'Inspect schema boundaries without writing files.' },
    });
    expect((await taskById(task.id))?.owner).toBe('schema-explorer');
  });

  it('requires an agent name', async () => {
    const task = await seed('Add reducer tests');

    expect(await manager.assign(task.id, {})).toEqual({ ok: false, message: 'agent required for assign' });
  });

  it('refuses a blocked task and names the blockers', async () => {
    const blocker = await seed('First');
    const dependent = await seed('Second', [blocker.id]);

    const outcome = await manager.assign(dependent.id, { agent: 'reviewer' });

    expect(outcome.ok).toBe(false);
    expect(outcome.message).toContain(`#${blocker.id}`);
  });

  it('refuses a task that is already delegated', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });

    const outcome = await manager.assign(task.id, { agent: 'other' });

    expect(outcome.ok).toBe(false);
    expect(outcome.message).toContain('already delegated');
  });

  it('refuses a missing task', async () => {
    expect((await manager.assign(42, { agent: 'reviewer' })).ok).toBe(false);
  });

  it('is unavailable inside a subagent child session', async () => {
    manager.dispose();
    manager = makeManager({ PI_SUBAGENT_CHILD: '1' });
    const task = await seed('Add reducer tests');

    expect(await manager.assign(task.id, { agent: 'reviewer' })).toEqual({ ok: false, message: ERR_CHILD_SESSION });
  });
});

describe('delegation lifecycle', () => {
  it('requests detached execution and persists the acknowledged run id and named identity', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });
    const request = bus.lastRequest() as DelegationRequest & {
      runMode?: string;
      teamTask?: { id: string; subject: string };
    };

    expect(request.runMode).toBe('detached');
    expect(request.teamTask).toEqual({ id: String(task.id), subject: task.subject });
    bus.emit(SUBAGENT_DELEGATION_STARTED_EVENT, {
      version: 1,
      requestId: request.requestId,
      runId: 'async-task-run',
      identity: 'nadia-reviewer-1',
    });
    await waitForStarted(task.id);

    expect((await taskById(task.id))?.status).toBe('in_progress');
    expect((await taskById(task.id))?.delegation).toMatchObject({
      agent: 'reviewer',
      identity: 'nadia-reviewer-1',
      state: 'running',
      runId: 'async-task-run',
    });
  });

  it('tracks live progress without writing it to the store', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });
    const { requestId } = bus.lastRequest();
    bus.emit(SUBAGENT_DELEGATION_STARTED_EVENT, { version: 1, requestId });
    await waitForStarted(task.id);
    const revBefore = (await store.readAsync()).rev;

    bus.emit(SUBAGENT_DELEGATION_UPDATE_EVENT, {
      version: 1,
      requestId,
      currentTool: 'bash',
      toolCount: 3,
      tokens: 0,
    });

    expect(manager.progressFor((await taskById(task.id))!)).toMatchObject({
      currentTool: 'bash',
      toolCount: 3,
      tokens: 0,
    });
    expect((await store.readAsync()).rev).toBe(revBefore);
    expect(JSON.stringify(await store.readAsync())).not.toContain('"tokens"');
  });

  it('rebases elapsed runtime monotonically and merges cumulative tokens', async () => {
    let clock = 1000;
    manager.dispose();
    manager = makeManager({}, { nowMs: () => clock });
    const task = await seed('Measure delegated runtime');
    await manager.assign(task.id, { agent: 'reviewer' });
    const { requestId } = bus.lastRequest();
    bus.emit(SUBAGENT_DELEGATION_STARTED_EVENT, { version: 1, requestId });
    await waitForStarted(task.id);

    expect(manager.progressFor((await taskById(task.id))!)).toMatchObject({ durationMs: 0, durationObservedAt: 1000 });

    clock = 2000;
    bus.emit(SUBAGENT_DELEGATION_UPDATE_EVENT, { version: 1, requestId, durationMs: 0, tokens: 0 });
    const first = manager.progressFor((await taskById(task.id))!)!;
    expect(first).toMatchObject({ durationMs: 1000, durationObservedAt: 2000, tokens: 0 });
    expect(DelegationManager.elapsedMs(first, 2500)).toBe(1500);

    clock = 3000;
    bus.emit(SUBAGENT_DELEGATION_UPDATE_EVENT, { version: 1, requestId, durationMs: 100, tokens: 1200 });
    const second = manager.progressFor((await taskById(task.id))!)!;
    expect(second.tokens).toBe(1200);
    expect(second.durationMs).toBe(2000);
    expect(second.durationObservedAt).toBe(3000);

    clock = 3500;
    bus.emit(SUBAGENT_DELEGATION_UPDATE_EVENT, { version: 1, requestId, durationMs: 1500, tokens: 900 });
    const delayed = manager.progressFor((await taskById(task.id))!)!;
    expect(delayed.tokens).toBe(1200);
    expect(DelegationManager.elapsedMs(delayed, 3500)).toBeGreaterThanOrEqual(2000);
  });

  it('holds the task for verification and notifies the model on success', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });
    const { requestId } = bus.lastRequest();

    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
      version: 1,
      requestId,
      status: 'completed',
      output: 'all tests pass',
      durationMs: 1200,
    });
    await waitForSettled();

    const stored = await taskById(task.id);
    expect(stored?.status).toBe('in_progress');
    expect(stored?.delegation).toMatchObject({ state: 'completed' });
    expect(stored?.delegation?.result?.output).toBe('all tests pass');
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ customType: 'po-task-notify' }), {
      triggerTurn: true,
      deliverAs: 'steer',
      transcriptQueued: true,
      requestId: expect.stringMatching(/^task-notice:/),
    });
    expect(notify.mock.calls[0][0].content).toContain('Verify the outcome');
    expect(notify.mock.calls[0][0].content).not.toContain('then clear the task list');
  });

  it('tags the wake as the canonical result and the transcript copy as its journal, with launch provenance', async () => {
    manager.dispose();
    let modes = ['plan'];
    manager = makeManager({}, { getPlanContext: () => ({ modes, planFlavor: 'debug' }) });
    const task = await seed('Explore the store');
    await manager.assign(task.id, { agent: 'po-scout' });
    // A later mode switch does not change where the work was launched.
    modes = [];
    const { requestId } = bus.lastRequest();
    expect((await taskById(task.id))?.delegation).toMatchObject({ originModes: ['plan'], planFlavor: 'debug' });
    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, { version: 1, requestId, status: 'completed', output: 'found it' });
    await waitForSettled();
    const wake = notify.mock.calls[0]![0];
    expect(wake.metadata).toMatchObject({
      source: 'po-task',
      tags: expect.arrayContaining(['subagent:result', 'subagent:task', 'agent:po-scout', 'mode:plan', 'plan:debug']),
      attrs: expect.objectContaining({ taskId: task.id, requestId, status: 'completed' }),
    });
    const copy = await store.peekTranscript();
    expect(copy?.metadata?.tags).toContain('subagent:journal');
    expect(copy?.metadata?.tags).not.toContain('subagent:result');
  });

  it('warns and continues delegation when getPlanContext throws', async () => {
    manager.dispose();
    const failure = new Error('plan context unreadable');
    manager = makeManager(
      {},
      {
        getPlanContext: () => {
          throw failure;
        },
      },
    );
    const task = await seed('Continue without provenance');
    const outcome = await manager.assign(task.id, { agent: 'po-scout' });
    expect(outcome.ok).toBe(true);
    expect(report.warn).toHaveBeenCalledWith(TASK_EVENT.delegationRequestFailed, failure, { source: 'plan_origin' });
    const delegation = (await taskById(task.id))?.delegation;
    expect(delegation?.originModes).toBeUndefined();
    expect(delegation?.planFlavor).toBeUndefined();
  });

  it('makes the transcript copy canonical when the host cannot wake the agent', async () => {
    manager.dispose();
    manager = makeManager({}, { canWake: () => false });
    const task = await seed('Explore offline');
    await manager.assign(task.id, { agent: 'po-scout' });
    const { requestId } = bus.lastRequest();
    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, { version: 1, requestId, status: 'completed' });
    await waitForSettled();
    expect((await store.peekTranscript())?.metadata?.tags).toContain('subagent:result');
  });

  it('keeps the list open when another visible task is unfinished', async () => {
    const task = await seed('Add reducer tests');
    await seed('Run typecheck');
    await manager.assign(task.id, { agent: 'reviewer' });
    const { requestId } = bus.lastRequest();

    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, { version: 1, requestId, status: 'completed' });
    await waitForSettled();

    expect(notify.mock.calls[0][0].content).not.toContain('All tasks are completed');
  });

  it('owns the wake despite stale announced hints', async () => {
    const task = await seed('Add reducer tests');
    await seed('Run typecheck');
    await manager.assign(task.id, { agent: 'reviewer' });
    const first = bus.lastRequest();
    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
      version: 1,
      requestId: first.requestId,
      status: 'completed',
      announced: true,
    });
    await waitForSettled();
    expect((await taskById(task.id))?.status).toBe('in_progress');
    expect(notify.mock.calls[0][1]).toEqual({
      triggerTurn: true,
      deliverAs: 'steer',
      transcriptQueued: true,
      requestId: expect.stringMatching(/^task-notice:/),
    });

    const other = await seed('Fix lint');
    await manager.assign(other.id, { agent: 'reviewer' });
    const second = bus.lastRequest();
    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
      version: 1,
      requestId: second.requestId,
      status: 'failed',
      error: 'boom',
      announced: true,
    });
    await waitForSettled();
    expect(notify.mock.calls[1][1]).toEqual({
      triggerTurn: true,
      deliverAs: 'steer',
      transcriptQueued: true,
      requestId: expect.stringMatching(/^task-notice:/),
    });
  });

  async function seedRoutine(subject: string): Promise<Task> {
    const { value } = await store.mutate((document) => {
      const result = applyTaskMutation(document, 'upsert', {
        tasks: [{ subject, timebox: { window: '1d', target: 1 } }],
      });
      return { document: result.document, value: result.document.tasks.at(-1)! };
    });
    return value;
  }

  it('records one run and reopens a routine when its delegation succeeds', async () => {
    manager.dispose();
    manager = makeManager({}, { now: () => '2026-07-31T14:30:00.000Z' });
    const task = await seedRoutine('Check inbox');
    await manager.assign(task.id, { agent: 'reviewer' });
    const { requestId } = bus.lastRequest();

    // No started event: settlement alone must record the run.
    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, { version: 1, requestId, status: 'completed', output: 'inbox empty' });
    await waitForSettled();
    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, { version: 1, requestId, status: 'completed' });
    await flush();

    const stored = await taskById(task.id);
    expect(stored?.status).toBe('pending');
    expect(stored?.runs).toEqual({
      total: 1,
      lastStartedAt: '2026-07-31T14:30:00.000Z',
      lastDoneAt: '2026-07-31T14:30:00.000Z',
      window: 1,
      count: 1,
    });
    expect(stored?.delegation).toMatchObject({ state: 'completed', result: { output: 'inbox empty' } });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0].content).toContain('finished a run of standing task #1: Check inbox');
    expect(notify.mock.calls[0][0].content).not.toContain('All tasks are completed');
  });

  it('records nothing when a routine delegation fails or is cancelled', async () => {
    const task = await seedRoutine('Check inbox');
    await manager.assign(task.id, { agent: 'reviewer' });
    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
      version: 1,
      requestId: bus.lastRequest().requestId,
      status: 'failed',
      error: 'boom',
    });
    await waitForSettled();

    const stored = await taskById(task.id);
    expect(stored?.status).toBe('failed');
    expect(stored?.runs).toBeUndefined();
  });

  it('marks the task failed when the run reports an error', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });
    const { requestId } = bus.lastRequest();

    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
      version: 1,
      requestId,
      status: 'timed_out',
      error: 'budget exhausted',
    });
    await waitForSettled();

    const stored = await taskById(task.id);
    expect(stored?.status).toBe('failed');
    expect(stored?.delegation?.result?.error).toBe('budget exhausted');
  });

  it('returns a cancelled task to pending', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });
    const { requestId } = bus.lastRequest();

    const outcome = await manager.cancel(task.id);

    expect(outcome.ok).toBe(true);

    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, { version: 1, requestId, status: 'cancelled' });
    await waitForSettled();

    expect(bus.emitted.some((entry) => entry.channel === SUBAGENT_DELEGATION_CANCEL_EVENT)).toBe(true);
    expect((await taskById(task.id))?.status).toBe('pending');
    expect((await taskById(task.id))?.delegation?.state).toBe('cancelled');
  });

  it('keeps delegated work running after parent abort and wakes the agent on completion', async () => {
    const task = await seed('Add reducer tests');
    const controller = new AbortController();
    await manager.assign(task.id, { agent: 'reviewer', signal: controller.signal });
    const { requestId } = bus.lastRequest();

    controller.abort();
    await flush();

    expect(
      bus.emitted.some(
        (entry) =>
          entry.channel === SUBAGENT_DELEGATION_CANCEL_EVENT &&
          (entry.data as { requestId?: string }).requestId === requestId,
      ),
    ).toBe(false);
    expect((await taskById(task.id))?.delegation?.state).toBe('requested');

    bus.emit(PO_DELEGATION_STARTED_EVENT, { version: 1, requestId, runId: 'run-after-abort' });
    await waitForStarted(task.id);
    bus.emit(PO_DELEGATION_FINISHED_EVENT, {
      version: 1,
      requestId,
      runId: 'run-after-abort',
      status: 'completed',
      output: 'finished independently',
    });
    await waitForSettled();
    expect((await taskById(task.id))?.status).toBe('in_progress');
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ customType: 'po-task-notify' }), {
      triggerTurn: true,
      deliverAs: 'steer',
      transcriptQueued: true,
      requestId: expect.stringMatching(/^task-notice:/),
    });
  });

  it('rejects cancelling a task with no running delegation', async () => {
    const task = await seed('Add reducer tests');

    expect((await manager.cancel(task.id)).ok).toBe(false);
  });

  it('ignores responses for delegations it does not own', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });

    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, { version: 1, requestId: 'someone-else', status: 'completed' });
    await flush();

    expect((await taskById(task.id))?.status).toBe('pending');
    expect(notify).not.toHaveBeenCalled();
  });

  it('refuses to cancel when the subagents runtime is unbound', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });
    manager.unbind();

    const outcome = await manager.cancel(task.id);

    expect(outcome).toEqual({ ok: false, message: `Cannot cancel #${task.id}: ${ERR_NO_RUNTIME}` });
    expect(bus.emitted.some((entry) => entry.channel === SUBAGENT_DELEGATION_CANCEL_EVENT)).toBe(false);
  });

  it('records a result that lands after reset without notifying', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });
    const { requestId } = bus.lastRequest();
    manager.reset();

    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, { version: 1, requestId, status: 'completed', output: 'late' });
    await vi.waitFor(async () => expect((await taskById(task.id))?.status).toBe('in_progress'));

    expect((await taskById(task.id))?.delegation?.state).toBe('completed');
    expect(notify).not.toHaveBeenCalled();
  });

  it('warns once for a failed run with a localizable warning notice', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });

    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
      version: 1,
      requestId: bus.lastRequest().requestId,
      status: 'failed',
      error: 'boom',
    });
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());

    expect(report.warn).toHaveBeenCalledOnce();
    expect(report.warn).toHaveBeenCalledWith(
      TASK_EVENT.delegationFailed,
      expect.any(Error),
      expect.objectContaining({ 'task.id': task.id }),
    );
    expect(notify.mock.calls[0]?.[0].notice).toMatchObject({
      level: 'warning',
      taskId: task.id,
      key: 'task.notify.failed',
    });
  });

  it('warns with the timed-out event once when the run times out', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });

    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
      version: 1,
      requestId: bus.lastRequest().requestId,
      status: 'timed_out',
      error: 'budget exhausted',
    });
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());

    expect(report.warn).toHaveBeenCalledOnce();
    expect(report.warn.mock.calls[0]?.[0]).toBe(TASK_EVENT.delegationTimedOut);
    expect(notify.mock.calls[0]?.[0].notice).toMatchObject({ level: 'warning', key: 'task.notify.timedOut' });
  });

  it('does not warn for a cancelled run', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });

    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
      version: 1,
      requestId: bus.lastRequest().requestId,
      status: 'cancelled',
    });
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());

    expect(report.warn).not.toHaveBeenCalled();
    expect(notify.mock.calls[0]?.[0].notice).toMatchObject({ level: 'info', key: 'task.notify.cancelled' });
  });

  it('keeps a task deleted while its run was settling', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });
    await store.mutate((document) => ({
      document: {
        ...document,
        tasks: document.tasks.map((entry) => (entry.id === task.id ? { ...entry, status: 'deleted' as const } : entry)),
      },
      value: undefined,
    }));

    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
      version: 1,
      requestId: bus.lastRequest().requestId,
      status: 'failed',
      error: 'boom',
    });
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());

    expect((await taskById(task.id))?.status).toBe('deleted');
  });

  it('recovers a failed receipt lock without repeating admission or publication', async () => {
    manager.dispose();
    const onTranscriptQueued = vi.fn();
    manager = makeManager({}, { onTranscriptQueued });
    const task = await seed('Review');
    await manager.assign(task.id, { agent: 'worker' });
    const lock = vi.spyOn(TaskPersistence.prototype, 'acquireLock');
    notify.mockImplementationOnce(async () => {
      lock.mockRejectedValueOnce(new Error('lock timeout'));
      return 'admitted' as const;
    });
    bus.emit(PO_DELEGATION_FINISHED_EVENT, {
      requestId: bus.lastRequest().requestId,
      status: 'completed',
      output: 'answer',
    });
    await vi.waitFor(() => expect(store.snapshot.tasks[0]?.delegation?.delivery).toBe('admitted'));
    lock.mockRestore();
    await manager.reconcile();
    expect(notify).toHaveBeenCalledOnce();
    expect(onTranscriptQueued).toHaveBeenCalledOnce();
  });

  it('reports a failed publication without waking or losing the saved result, then retries on reconcile', async () => {
    manager.dispose();
    const onNotifyError = vi.fn();
    const onTranscriptQueued = vi.fn();
    manager = makeManager({}, { onNotifyError, onTranscriptQueued });
    const task = await seed('Review');
    await manager.assign(task.id, { agent: 'worker' });
    const write = TaskPersistence.prototype.write;
    const failure = vi.spyOn(TaskPersistence.prototype, 'write').mockImplementation(async function (
      this: TaskPersistence,
      file,
      content,
    ) {
      if (file !== storePath) throw new Error('disk full: sensitive notice');
      return write.call(this, file, content);
    });
    bus.emit(PO_DELEGATION_FINISHED_EVENT, {
      requestId: bus.lastRequest().requestId,
      status: 'completed',
      output: 'answer',
    });
    await vi.waitFor(() => expect(manager.listActiveWork()).toEqual([]));
    expect(onNotifyError).toHaveBeenCalledWith(
      new Error('Could not save the notification for task #' + task.id + '. Delivery remains pending.'),
      task.id,
    );
    expect(notify).not.toHaveBeenCalled();
    expect(onTranscriptQueued).not.toHaveBeenCalled();
    expect((await taskById(task.id))?.delegation).toMatchObject({ delivery: 'pending', result: { output: 'answer' } });
    failure.mockRestore();
    await manager.reconcile();
    expect(onTranscriptQueued).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledOnce();
    expect((await taskById(task.id))?.delegation?.delivery).toBe('admitted');
  });

  it('renders the claim from the locked task, not the preceding settlement snapshot', async () => {
    manager.dispose();
    let conversationId = 'before';
    manager = makeManager(
      {},
      {
        getConversationId: () => conversationId,
        delivery: {
          isSettled: async () => true,
          claim: async (send) => {
            await store.mutate((document) => ({
              document: { ...document, tasks: document.tasks.map((task) => ({ ...task, subject: 'Edited' })) },
              value: undefined,
            }));
            await seed('Follow-up');
            conversationId = 'at-claim';
            await send();
          },
        },
      },
    );
    const task = await seed('Original');
    await manager.assign(task.id, { agent: 'worker' });
    bus.emit(PO_DELEGATION_FINISHED_EVENT, { requestId: bus.lastRequest().requestId, status: 'completed' });
    await vi.waitFor(() => expect(manager.listActiveWork()).toEqual([]));
    expect(await store.peekTranscript()).toMatchObject({
      conversationId: 'at-claim',
      content: notify.mock.calls[0][0].content,
    });
    expect(notify.mock.calls[0][0].content).toContain('Edited');
    expect(notify.mock.calls[0][0].content).not.toContain(MSG_ALL_COMPLETE_CLEAR);
  });

  it('warns that a settlement was not saved when the store commit fails', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });
    vi.spyOn(store, 'mutate').mockRejectedValueOnce(new Error('disk full'));

    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
      version: 1,
      requestId: bus.lastRequest().requestId,
      status: 'completed',
    });
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());

    const message = notify.mock.calls[0]?.[0];
    expect(message?.notice).toMatchObject({ level: 'warning', key: 'task.notify.unsaved' });
    expect(message?.content).toContain('Store error: disk full');
    expect(notify.mock.calls[0][1]?.transcriptQueued).toBe(false);
    expect(report.error).toHaveBeenCalledWith(TASK_EVENT.delegationSettleFailed, expect.any(Error), expect.anything());
  });
});

describe('degradation when the subagents runtime is absent', () => {
  it('fails the delegation with an actionable error when nothing responds', async () => {
    manager.dispose();
    manager = makeManager({}, { startedTimeoutMs: 60 });
    const task = await seed('Add reducer tests');

    await manager.assign(task.id, { agent: 'reviewer' });
    await vi.waitFor(async () => {
      const stored = await taskById(task.id);
      expect(stored?.status).toBe('failed');
      expect(stored?.delegation?.result?.error).toBe(ERR_NO_RUNTIME);
      expect(notify.mock.calls[0]?.[0].content).toContain(ERR_NO_RUNTIME);
    });
  });

  it('does not report a missing runtime after the runtime accepts a slow launch', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });

    bus.emit(SUBAGENT_DELEGATION_ACCEPTED_EVENT, { version: 1, requestId: bus.lastRequest().requestId });
    await flush(120);

    expect((await taskById(task.id))?.status).toBe('pending');
    expect((await taskById(task.id))?.delegation).toMatchObject({ state: 'requested' });
    expect(notify).not.toHaveBeenCalled();
  });

  it('does not fire the timeout once the run has started', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });

    bus.emit(SUBAGENT_DELEGATION_STARTED_EVENT, { version: 1, requestId: bus.lastRequest().requestId });
    await flush(120);

    expect((await taskById(task.id))?.status).toBe('in_progress');
  });
});

describe('run watchdog', () => {
  it('carries the run budget on the request so the runtime can stop itself', async () => {
    manager.dispose();
    manager = makeManager({}, { runTimeoutMs: 1234 });
    const task = await seed('Add reducer tests');

    await manager.assign(task.id, { agent: 'reviewer' });

    expect(bus.lastRequest().timeoutMs).toBe(1234);
  });

  it('fails a started run that never reports a result', async () => {
    manager.dispose();
    manager = makeManager({}, { runTimeoutMs: 40 });
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });
    const { requestId } = bus.lastRequest();

    bus.emit(SUBAGENT_DELEGATION_STARTED_EVENT, { version: 1, requestId });
    await waitForSettled();

    const stored = await taskById(task.id);
    expect(stored?.status).toBe('failed');
    expect(stored?.delegation?.state).toBe('failed');
    expect(stored?.delegation?.result?.status).toBe('timed_out');
    expect(manager.listActiveWork()).toEqual([]);
    expect(
      bus.emitted.some(
        (entry) =>
          entry.channel === SUBAGENT_DELEGATION_CANCEL_EVENT &&
          (entry.data as { requestId?: string }).requestId === requestId,
      ),
    ).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(report.warn).toHaveBeenCalledWith(TASK_EVENT.delegationTimedOut, expect.any(Error), expect.anything());
  });

  it('does not fire once the run reported a result', async () => {
    manager.dispose();
    manager = makeManager({}, { runTimeoutMs: 40 });
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });
    const { requestId } = bus.lastRequest();

    bus.emit(SUBAGENT_DELEGATION_STARTED_EVENT, { version: 1, requestId });
    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, { version: 1, requestId, status: 'completed' });
    await flush(250);

    expect((await taskById(task.id))?.status).toBe('in_progress');
    expect(notify).toHaveBeenCalledTimes(1);
  });
});

describe('settling exactly once', () => {
  it('ignores a duplicate response', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });
    const { requestId } = bus.lastRequest();

    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, { version: 1, requestId, status: 'completed' });
    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, { version: 1, requestId, status: 'failed', error: 'late' });
    await waitForSettled();
    expect((await taskById(task.id))?.status).toBe('in_progress');
    await flush();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('still notifies and releases the run when the settle write fails', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });
    const { requestId } = bus.lastRequest();
    vi.spyOn(store, 'mutate').mockRejectedValueOnce(new Error('disk full'));

    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, { version: 1, requestId, status: 'completed' });
    await waitForSettled();

    expect(notify).toHaveBeenCalledTimes(1);
    expect(manager.listActiveWork()).toEqual([]);
    expect(report.error).toHaveBeenCalledWith(TASK_EVENT.delegationSettleFailed, expect.any(Error), expect.anything());
  });

  it('does not revive a delegation that already reached a terminal state', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });
    const { requestId } = bus.lastRequest();
    // A cancel that won the store lock while the started event was in flight.
    await store.mutate((document) => ({
      document: {
        ...document,
        tasks: document.tasks.map((entry) =>
          entry.id === task.id
            ? {
                ...entry,
                status: 'pending' as const,
                delegation: { ...entry.delegation!, state: 'cancelled' as const },
              }
            : entry,
        ),
      },
      value: undefined,
    }));

    bus.emit(SUBAGENT_DELEGATION_STARTED_EVENT, { version: 1, requestId });
    await flush();

    expect((await taskById(task.id))?.delegation?.state).toBe('cancelled');
    expect((await taskById(task.id))?.status).toBe('pending');
  });
});

describe('cancel fallback', () => {
  it('forces a terminal state when the runtime never acknowledges', async () => {
    manager.dispose();
    manager = makeManager({}, { cancelTimeoutMs: 40 });
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });
    bus.emit(SUBAGENT_DELEGATION_STARTED_EVENT, { version: 1, requestId: bus.lastRequest().requestId });
    await waitForStarted(task.id);

    await manager.cancel(task.id);

    await waitForSettled();

    const stored = await taskById(task.id);
    expect(stored?.status).toBe('failed');
    expect(stored?.delegation?.state).toBe('failed');
    expect(stored?.delegation?.result?.error).toBe(ERR_CANCEL_UNACKNOWLEDGED);
  });

  it('prefers a real response that arrives inside the window', async () => {
    manager.dispose();
    manager = makeManager({}, { cancelTimeoutMs: 200 });
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });
    const { requestId } = bus.lastRequest();

    await manager.cancel(task.id);
    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, { version: 1, requestId, status: 'cancelled' });
    await flush(300);

    expect((await taskById(task.id))?.delegation?.result?.error).toBeUndefined();
    expect(notify).toHaveBeenCalledTimes(1);
  });
});

describe('recovery across a session restart', () => {
  it.each(['launching', 'registry unavailable', 'stored'])(
    'protects a %s delegation during replacement',
    async (phase) => {
      const task = await seed('Keep working');
      await manager.assign(task.id, { agent: 'worker' });
      const { requestId } = bus.lastRequest();
      const runId = 'native-run';
      bus.emit(PO_DELEGATION_ACCEPTED_EVENT, { requestId });
      if (phase !== 'launching') {
        bus.emit(PO_DELEGATION_STARTED_EVENT, { requestId, runId });
        await vi.waitFor(async () => expect((await taskById(task.id))?.delegation?.runId).toBe(runId));
      }
      manager.dispose();
      const request = { runId, meta: { teamTask: { requestId } } };
      const children = {
        stored: async () => (phase === 'stored' ? [{ request, settled: false }] : []),
        finished: async () => [],
      } as unknown as PoChildSessionService;
      manager = makeManager({}, { childSessions: () => (phase === 'registry unavailable' ? undefined : children) });
      expect(await manager.reconcile()).toEqual([]);
      expect(manager.listActiveWork()).toHaveLength(1);
      expect((await manager.assign(task.id, { agent: 'worker' })).ok).toBe(false);
      expect(bus.emitted.filter(({ channel }) => channel === PO_DELEGATION_REQUESTED_EVENT)).toHaveLength(1);
      if (phase === 'launching') bus.emit(PO_DELEGATION_STARTED_EVENT, { requestId, runId });
      bus.emit(PO_DELEGATION_FINISHED_EVENT, { requestId, runId, status: 'completed', output: 'done' });
      await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
      expect((await taskById(task.id))?.status).toBe('in_progress');
    },
  );

  it('leaves a delegation this session is still tracking alone', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });

    expect(await manager.reconcile()).toEqual([]);
    expect((await taskById(task.id))?.delegation?.state).toBe('requested');
  });

  it('recovers a delegation stranded by an in-process restart', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });
    bus.emit(SUBAGENT_DELEGATION_STARTED_EVENT, { version: 1, requestId: bus.lastRequest().requestId });
    await waitForStarted(task.id);

    // session_shutdown followed by session_start, same live pid.
    manager.dispose();
    manager = makeManager();
    const orphaned = await manager.reconcile();

    expect(orphaned).toHaveLength(1);
    expect((await taskById(task.id))?.status).toBe('pending');
    expect((await taskById(task.id))?.delegation?.state).toBe('failed');
    expect(report.warn).toHaveBeenCalledWith(TASK_EVENT.delegationOrphaned, expect.any(Error), expect.anything());
  });

  it('does not reconcile from a stale session callback', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });
    bus.emit(SUBAGENT_DELEGATION_STARTED_EVENT, { version: 1, requestId: bus.lastRequest().requestId });
    await waitForStarted(task.id);

    manager.dispose();
    manager = makeManager();

    await expect(manager.reconcile(() => false)).resolves.toEqual([]);
    expect((await taskById(task.id))?.delegation?.state).toBe('running');
    expect(report.warn).not.toHaveBeenCalledWith(TASK_EVENT.delegationOrphaned, expect.anything(), expect.anything());
  });

  it('does not stack handlers when start is called again', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });

    bus.bind(manager);
    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
      version: 1,
      requestId: bus.lastRequest().requestId,
      status: 'completed',
    });
    // Wait for the durable mutation, not a fixed 30 ms filesystem budget.
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    await flush();
    expect(notify).toHaveBeenCalledTimes(1);
  });
});

describe('background work reporting', () => {
  it('retains the assignment session when the current session changes', async () => {
    let currentSession = 'session-1';
    manager.dispose();
    manager = makeManager({}, { getSessionId: () => currentSession });
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });
    const { requestId } = bus.lastRequest();

    currentSession = 'session-2';

    expect(manager.listActiveWork()).toEqual([{ id: `task-${task.id}:${requestId}`, sessionId: 'session-1' }]);
  });

  it('invalidates publication when work starts and after its completion handoff', async () => {
    const snapshots: Array<Array<{ id: string; sessionId: string }>> = [];
    manager.dispose();
    manager = makeManager({}, { onChange: () => snapshots.push(manager.listActiveWork()) });
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });
    const { requestId } = bus.lastRequest();

    expect(snapshots.at(-1)).toEqual([{ id: `task-${task.id}:${requestId}`, sessionId: 'session-1' }]);

    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, { version: 1, requestId, status: 'completed' });
    await vi.waitFor(() => expect(snapshots.at(-1)).toEqual([]));
  });

  it('keeps work active through the terminal store commit and model notification', async () => {
    const task = await seed('Add reducer tests');
    await manager.assign(task.id, { agent: 'reviewer' });
    const { requestId } = bus.lastRequest();
    const active = [{ id: `task-${task.id}:${requestId}`, sessionId: 'session-1' }];
    const committed = vi.fn(() => expect(manager.listActiveWork()).toEqual(active));
    store.onExternalChange(committed);
    notify.mockImplementationOnce(() => {
      expect(manager.listActiveWork()).toEqual(active);
    });

    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, { version: 1, requestId, status: 'completed' });
    await vi.waitFor(() => expect(manager.listActiveWork()).toEqual([]));

    // Result, claim, and acknowledgement are each durable before work is released.
    expect(committed).toHaveBeenCalledTimes(3);
    expect(notify).toHaveBeenCalledOnce();
    expect(manager.listActiveWork()).toEqual([]);
  });
});

describe('session-tree store sharing', () => {
  it('makes a child delegation update visible to the root store', async () => {
    const env = { HOME: directory };
    const rootPath = resolveStorePath(testPath, directory, env, resolveSessionKey('root-session', {}));
    const childPath = resolveStorePath(
      testPath,
      directory,
      env,
      resolveSessionKey('child-session', {
        PI_SUBAGENT_CHILD: '1',
        PI_SUBAGENT_PARENT_SESSION: 'root-session',
      }),
    );
    expect(childPath).toBe(rootPath);
    const sharedFs = createNodePlatform().env(path.dirname(rootPath));
    const parentStore = new TaskStore({
      fileSystem: sharedFs,
      hostProcess: process,
      path: testPath,
      storePath: rootPath,
    });
    const childStore = new TaskStore({
      fileSystem: sharedFs,
      hostProcess: process,
      path: testPath,
      storePath: childPath,
    });
    await parentStore.mutate((document) => {
      const result = applyTaskMutation(document, 'upsert', { tasks: [{ subject: 'shared delegation task' }] });
      return { document: result.document, value: undefined };
    });

    await childStore.mutate((document) => {
      const task = document.tasks[0];
      return {
        document: {
          ...document,
          tasks: document.tasks.map((entry) =>
            entry.id === task.id ? { ...entry, status: 'in_progress' as const } : entry,
          ),
        },
        value: undefined,
      };
    });

    expect((await parentStore.readAsync()).tasks[0].status).toBe('in_progress');
    parentStore.dispose();
    childStore.dispose();
  });
});
describe('durable handoff', () => {
  it.each(['live', 'restart'])('retains protected delegation results without granting credit (%s)', async (phase) => {
    const service = createTaskService(store, 10, () => true);
    const [task] = await service.reconcile(
      [{ key: 'x', definition: 'v1', subject: 'Review', description: 'X', target: 1, timezone: 'UTC' }],
      () => true,
    );
    await manager.assign(task.id, { agent: 'reviewer' });
    const { requestId } = bus.lastRequest();
    const result = { requestId, runId: 'actual', status: 'completed' as const, output: 'answer' };
    if (phase === 'restart') {
      manager.reset();
      bus.service.lookup = () => result;
    } else {
      bus.emit(PO_DELEGATION_FINISHED_EVENT, result);
      await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    }
    await manager.reconcile();
    await manager.reconcile();
    const [stored] = await service.inspect();
    expect(stored).toMatchObject({
      status: 'in_progress',
      startedAt: expect.any(String),
      delegation: { state: 'completed', result: { output: 'answer' } },
    });
    expect(stored.runs).toBeUndefined();
    expect(notify.mock.calls[0][0].content).toContain('Not credited');
  });
  it.each(['cancel', 'watchdog', 'restart'])('recovers completion at %s exactly once', async (phase) => {
    const task = await seed('Review');
    await manager.assign(task.id, { agent: 'reviewer' });
    const { requestId, teamTask } = bus.lastRequest();
    expect(teamTask?.id).toBe(String(task.id));
    const result = { requestId, runId: 'actual', status: 'completed' as const, output: 'answer' };
    if (phase === 'cancel') {
      bus.service.cancel = () => ({ status: 'settled', result });
      await manager.cancel(task.id);
    } else if (phase === 'restart') {
      manager.reset();
      bus.service.lookup = () => result;
      await manager.reconcile();
    } else {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        await manager.cancel(task.id);
        bus.service.lookup = () => result;
        bus.emit(PO_DELEGATION_STARTED_EVENT, { requestId });
        await vi.advanceTimersByTimeAsync(10000);
      } finally {
        vi.useRealTimers();
      }
    }
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    bus.emit(PO_DELEGATION_FINISHED_EVENT, result);
    await manager.reconcile();
    expect(notify).toHaveBeenCalledOnce();
    expect(notify.mock.calls[0][0].content).toContain('actual');
    expect((await taskById(task.id))?.delegation).toMatchObject({
      state: 'completed',
      runId: 'actual',
      delivery: 'admitted',
      result: { output: 'answer' },
    });
  });
  it('recovers a saved result on rebind without repeating an ambiguous admission', async () => {
    const task = await seed('Review');
    await manager.assign(task.id, { agent: 'worker' });
    manager.reset();
    bus.emit(PO_DELEGATION_FINISHED_EVENT, { requestId: bus.lastRequest().requestId, status: 'completed' });
    await vi.waitFor(async () => expect((await taskById(task.id))?.delegation?.delivery).toBe('pending'));
    notify.mockImplementationOnce(() => {
      throw new Error('uncertain');
    });
    bus.bind(manager);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    await manager.reconcile();
    expect(notify).toHaveBeenCalledOnce();
  });
});

it.each(['stored', 'finished'])('recovers only the matching %s native leg', async (source) => {
  const task = await seed('Review');
  await manager.assign(task.id, { agent: 'worker' });
  const { requestId } = bus.lastRequest();
  const runId = 'child';
  bus.emit(PO_DELEGATION_STARTED_EVENT, { requestId, runId });
  await vi.waitFor(async () => expect((await taskById(task.id))?.delegation?.runId).toBe(runId));
  manager.dispose();
  const request = { runId, meta: { teamTask: { requestId } } };
  const markReported = vi.fn(async () => {
    expect(store.snapshot.tasks[0].delegation?.result?.output).toBe('answer');
    throw new Error('mark failed');
  });
  const children = {
    stored: async () => (source === 'stored' ? [{ request, settled: true }] : []),
    finished: async () => [
      { request: { runId, meta: { ...request.meta, leg: 1 } }, state: 'completed', summary: 'resumed' },
      { request: { runId, meta: { teamTask: { requestId: 'previous' } } }, state: 'completed', summary: 'wrong' },
      ...(source === 'finished' ? [{ request, state: 'completed', summary: 'answer' }] : []),
    ],
    markReported,
  } as unknown as PoChildSessionService;
  manager = makeManager({}, { childSessions: () => children });
  expect(await manager.reconcile()).toEqual([]);
  if (source === 'stored') {
    expect(manager.listActiveWork()).toHaveLength(1);
    bus.emit(PO_DELEGATION_FINISHED_EVENT, { requestId, runId, status: 'completed', output: 'answer' });
    await vi.waitFor(() => expect(markReported).toHaveBeenCalledWith(runId));
  }
  await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
  expect(notify.mock.calls[0][0].content).toContain('answer');
});

it('omits the final reminder for simultaneous unverified handoffs', async () => {
  const first = await seed('First');
  const second = await seed('Second');
  await manager.assign(first.id, { agent: 'worker' });
  const a = bus.lastRequest().requestId;
  await manager.assign(second.id, { agent: 'worker' });
  const b = bus.lastRequest().requestId;
  manager.reset();
  bus.service.lookup = (requestId) => ({
    requestId,
    runId: 'run:' + requestId,
    status: 'completed',
    output: requestId,
  });
  await manager.reconcile();
  expect(notify).toHaveBeenCalledTimes(2);
  const messages = notify.mock.calls.map(([message]) => message.content);
  expect(messages.join(' ')).toContain(a);
  expect(messages.join(' ')).toContain(b);
  expect(messages.filter((message) => message.includes('then clear the task list'))).toHaveLength(0);
});

it('keeps an interrupted stop out of pending after restart', async () => {
  const task = await seed('Stop');
  await manager.assign(task.id, { agent: 'worker' });
  const { requestId } = bus.lastRequest();
  bus.emit(PO_DELEGATION_STARTED_EVENT, { requestId, runId: 'native-run' });
  await vi.waitFor(async () => expect((await taskById(task.id))?.delegation?.runId).toBe('native-run'));
  bus.service.cancel = () => ({ status: 'unknown' });
  expect((await manager.cancel(task.id)).ok).toBe(false);
  manager.reset();
  await manager.reconcile();
  expect((await taskById(task.id))?.status).toBe('failed');
  expect(notify.mock.calls[0][0].content).toContain('native-run');
  expect(notify.mock.calls[0][0].content).toContain(ERR_CANCEL_UNACKNOWLEDGED);
});

async function seedHandoffs(deliveries: ReadonlyArray<NonNullable<Task['delegation']>['delivery']>) {
  const tasks = deliveries.map((delivery, i): Task => ({
    id: i + 1,
    subject: 'Review ' + i,
    status: 'completed',
    delegation: {
      requestId: 'request-' + i,
      agent: 'worker',
      sessionId: 'session-1',
      state: 'completed',
      delivery,
      result: { status: 'completed', output: 'answer ' + i },
    },
  }));
  await store.mutate((document) => ({ document: { ...document, tasks, nextId: tasks.length + 1 }, value: true }));
  return tasks;
}

it('does not send a committed wake into a replacement conversation', async () => {
  manager.dispose();
  let conversationId = 'original';
  manager = makeManager(
    {},
    {
      getConversationId: () => conversationId,
      onTranscriptQueued: () => {
        conversationId = 'replacement';
      },
    },
  );
  manager.unbind();
  const [task] = await seedHandoffs(['pending']);
  await manager.reconcile();
  expect(notify).not.toHaveBeenCalled();
  expect(await store.peekTranscript()).toMatchObject({ conversationId: 'original', count: 1 });
  expect((await taskById(task.id))?.delegation?.delivery).toBe('pending');
});

it('retries only a known unattempted wake and never republishes its reclaimed copy on reopen', async () => {
  manager.unbind();
  await seedHandoffs([undefined, 'uncertain', 'admitted', 'pending']);
  notify.mockResolvedValueOnce('pending');
  await manager.reconcile();
  expect(notify.mock.calls.map(([message]) => message.notice?.taskId)).toEqual([4]);
  const head = await store.peekTranscript();
  expect(head).toMatchObject({ count: 1, content: notify.mock.calls[0][0].content });
  await store.ackTranscript(head!.requestId);
  manager.dispose();
  store.dispose();
  store = new TaskStore({
    fileSystem: createNodePlatform().env(directory),
    hostProcess: process,
    path: testPath,
    storePath,
  });
  manager = makeManager();
  manager.unbind();
  await manager.reconcile();
  await manager.reconcile();
  expect(notify.mock.calls.map(([message]) => message.notice?.taskId)).toEqual([4, 4]);
  expect(await store.peekTranscript()).toBeUndefined();
  expect((await taskById(4))?.delegation?.delivery).toBe('admitted');
});

it('admits all 66 saved results while the first transcript write stalls, then drains exact copies in order', async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const controller = new AbortController();
  const copies: unknown[] = [];
  const append = vi.fn(async (type: string, data: unknown, requestId: string) => {
    if (!copies.length) await blocked;
    copies.push({ type, data });
    return requestId;
  });
  const kick = transcriptDrain({
    invocation: { runExit: Effect.runPromiseExit },
    store,
    sessionId: 'session-1',
    signal: controller.signal,
    append,
    report: vi.fn(),
  });
  manager.dispose();
  manager = makeManager({}, { onTranscriptQueued: kick });
  // Drive only explicit recovery, not the asynchronous bind-time scan.
  manager.unbind();
  const tasks = await seedHandoffs(Array.from({ length: 66 }, () => 'pending' as const));
  const expected = tasks.map(({ id, subject }, i) =>
    [
      `Subagent worker completed task #${id}: ${subject}`,
      'Run: request-' + i,
      ...(i === tasks.length - 1 ? ['', MSG_ALL_COMPLETE_CLEAR] : []),
      '',
      'answer ' + i,
    ].join('\n'),
  );
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    await manager.reconcile();
    await vi.waitFor(() => expect(append).toHaveBeenCalledOnce());
    vi.advanceTimersByTime(4_000);
    expect((await store.peekTranscript())?.count).toBe(66);
    expect(notify.mock.calls.map(([message]) => message.content)).toEqual(expected);
    expect(store.snapshot.tasks.every((task) => task.delegation?.delivery === 'admitted')).toBe(true);
    expect(copies).toEqual([]);
    release();
    await vi.waitFor(() => expect(copies).toHaveLength(66), { timeout: 5_000 });
    expect(copies).toEqual(expected.map((content) => ({ type: 'po-task-notify', data: { content } })));
    expect(new Set(append.mock.calls.map(([, , key]) => key)).size).toBe(66);
    expect(notify).toHaveBeenCalledTimes(66);
    await vi.waitFor(async () => expect(await store.peekTranscript()).toBeUndefined());
  } finally {
    controller.abort();
    release();
    vi.useRealTimers();
  }
}, 15_000);

it('shares overlapping settled checks and leaves queued handoffs pending while admission stalls', async () => {
  manager.dispose();
  const deferred = () => {
    let resolve!: (value: undefined) => void;
    const promise = new Promise<undefined>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };
  const checks = deferred();
  const admission = deferred();
  const requests: { runId: string; meta: { teamTask: { requestId: string } } }[] = [];
  const stored = vi.fn(async () => {
    await checks.promise;
    return requests.map((request) => ({ request, settled: true }));
  });
  const markReported = vi.fn(async () => undefined);
  const children = { stored, markReported } as unknown as PoChildSessionService;
  const controller = new AbortController();
  const delivery = await Effect.runPromise(
    makeDeliveryCoordination(() => controller.signal).pipe(
      Effect.provideService(PoInvocation, { runExit: Effect.runPromiseExit }),
    ),
  );
  manager = makeManager({}, { childSessions: () => children, delivery });
  notify.mockImplementation(() => admission.promise);
  try {
    for (const name of ['a', 'b', 'c']) {
      await manager.assign((await seed(name)).id, { agent: 'worker' });
      const { requestId } = bus.lastRequest();
      requests.push({ runId: 'run:' + requestId, meta: { teamTask: { requestId } } });
    }
    const finish = (i: number) =>
      bus.emit(PO_DELEGATION_FINISHED_EVENT, {
        requestId: requests[i]!.meta.teamTask.requestId,
        runId: requests[i]!.runId,
        status: 'completed',
      });
    finish(0);
    finish(1);
    await vi.waitFor(() => expect(store.snapshot.tasks.filter((task) => task.delegation?.delivery)).toHaveLength(2));
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    expect(stored).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledOnce();
    // The file lock, not event order, determines which completion claims admission first.
    const admitted = notify.mock.calls[0][0].notice!.taskId;
    for (const task of store.snapshot.tasks.slice(0, 2)) {
      expect(task.delegation?.delivery).toBe(task.id === admitted ? 'uncertain' : 'pending');
    }
    checks.resolve(undefined);
    await vi.waitFor(() => expect(markReported).toHaveBeenCalledTimes(2));
    finish(2);
    await vi.waitFor(() => expect(stored).toHaveBeenCalledTimes(2));
  } finally {
    admission.resolve(undefined);
    checks.resolve(undefined);
  }
  await vi.waitFor(() => expect(manager.listActiveWork()).toEqual([]));
  await vi.waitFor(() => expect(store.snapshot.tasks.every((t) => t.delegation?.delivery === 'admitted')).toBe(true));
  expect(notify).toHaveBeenCalledTimes(3);
  expect(markReported).toHaveBeenCalledTimes(3);
});

it.each(['stored', 'finished'])('uses known results but defers orphaning on a failed %s read', async (source) => {
  const first = await seed('Known');
  const other = await seed('Uncertain');
  manager.dispose();
  const children = {
    [source]: async () => {
      throw new Error('private registry path');
    },
  } as unknown as PoChildSessionService;
  manager = makeManager({}, { childSessions: () => children });
  await manager.assign(first.id, { agent: 'worker' });
  const { requestId } = bus.lastRequest();
  await manager.assign(other.id, { agent: 'worker' });
  manager.reset();
  bus.service.lookup = (id) =>
    id === requestId ? { requestId, runId: 'known', status: 'completed', output: 'answer' } : undefined;
  expect(await manager.reconcile()).toEqual([]);
  expect(notify).toHaveBeenCalledOnce();
  expect((await taskById(first.id))?.delegation?.result?.output).toBe('answer');
  expect((await taskById(other.id))?.delegation?.state).toBe('requested');
});

describe('outcome ownership', () => {
  it('persists before dispatch and keeps dependents blocked through duplicate returns, restart and rejected verification', async () => {
    const task = await seed('Review');
    const dependent = await seed('Publish', [task.id]);
    const request = bus.service.request;
    let intent: Task['outcomeObligations'];
    bus.service.request = async (input) => {
      intent = store.snapshot.tasks[0].outcomeObligations;
      return request(input);
    };
    await manager.assign(task.id, { agent: 'worker' });
    const { requestId } = bus.lastRequest();
    expect(intent).toMatchObject([{ dispatchKey: requestId, state: 'pending_dispatch', deliveryState: 'pending' }]);
    const result = { requestId, status: 'completed', output: 'original' };
    bus.emit(PO_DELEGATION_FINISHED_EVENT, result);
    await waitForSettled();
    bus.emit(PO_DELEGATION_FINISHED_EVENT, { ...result, output: 'duplicate' });
    manager.dispose();
    manager = makeManager();
    await manager.reconcile();
    expect(await taskById(task.id)).toMatchObject({
      status: 'in_progress',
      delegation: { state: 'completed', result: { output: 'original' } },
      outcomeObligations: [{ dispatchKey: requestId, state: 'review_ready', deliveryState: 'admitted' }],
    });
    const service = createTaskObligationService(store, () => true);
    const key = { taskId: task.id, dispatchKey: requestId };
    await service.verify({ ...key, passed: false, evidenceRef: 'failed-check' });
    expect((await manager.assign(dependent.id, { agent: 'worker' })).ok).toBe(false);
    expect((await taskById(task.id))?.completedAt).toBeUndefined();
    expect(store.snapshot.completionEvents ?? []).toHaveLength(0);
    await service.markReturnReceived(key);
    await service.verify({ ...key, passed: true, evidenceRef: 'check-2' });
    await service.verify({ ...key, passed: true, evidenceRef: 'check-2' });
    expect(await taskById(task.id)).toMatchObject({ status: 'completed', completedAt: expect.any(String) });
    expect(store.snapshot.completionEvents).toHaveLength(1);
    expect((await manager.assign(dependent.id, { agent: 'worker' })).ok).toBe(true);
  });
  it('reconciles pre-admission crashes against the exact stored child key without dispatching again', async () => {
    const task = await seed('Inspect');
    const children = { stored: async () => [], finished: async () => [] } as unknown as PoChildSessionService;
    manager.dispose();
    manager = makeManager({}, { childSessions: () => children });
    await manager.assign(task.id, { agent: 'worker' });
    const { requestId } = bus.lastRequest();
    manager.dispose();
    const runs = [{ request: { runId: 'different', meta: { teamTask: { requestId: 'unrelated' } } }, settled: false }];
    manager = makeManager(
      {},
      { childSessions: () => ({ ...children, stored: async () => runs }) as unknown as PoChildSessionService },
    );
    await manager.reconcile();
    expect((await taskById(task.id))?.outcomeObligations).toMatchObject([
      { dispatchKey: requestId, deliveryState: 'uncertain' },
    ]);
    runs.push({ request: { runId: 'match', meta: { teamTask: { requestId } } }, settled: false });
    await manager.reconcile();
    expect((await taskById(task.id))?.outcomeObligations).toMatchObject([
      { dispatchKey: requestId, state: 'awaiting_return', deliveryState: 'admitted' },
    ]);
    expect((await manager.assign(task.id, { agent: 'worker' })).ok).toBe(false);
    expect(bus.emitted).toHaveLength(1);
  });

  it('does not dispatch again after an uncertain request across restart', async () => {
    const task = await seed('Inspect');
    await manager.assign(task.id, { agent: 'worker' });
    const { requestId } = bus.lastRequest();
    manager.reset();
    bus.service.lookup = () => {
      throw new Error('offline');
    };
    await manager.reconcile();
    expect((await taskById(task.id))?.outcomeObligations).toMatchObject([
      { dispatchKey: requestId, deliveryState: 'uncertain' },
    ]);
    expect((await manager.assign(task.id, { agent: 'worker' })).ok).toBe(false);
    expect(bus.emitted).toHaveLength(1);
  });
  it('deduplicates exact keys only, reconciles uncertain admissions and verifies all outcomes independently', async () => {
    const { id: taskId } = await seed('Audit');
    const service = createTaskObligationService(store, () => true);
    const a = {
      taskId,
      dispatchKey: 'owner:1',
      kind: 'network_ask' as const,
      expectedOutcome: 'findings',
      targetSessionId: 'peer',
      followUpAt: new Date().toISOString(),
    };
    const b = { ...a, dispatchKey: 'owner:2' };
    const claims = await Promise.all([service.recordIntent(a), service.recordIntent(b), service.recordIntent(a)]);
    expect(claims.filter((c) => c.created)).toHaveLength(2);
    await expect(service.recordIntent({ ...a, expectedOutcome: 'other' })).rejects.toThrow('already bound');
    await service.reconcilePending(async (key) => {
      if (key === a.dispatchKey) throw new Error('offline');
      return { dispatchKey: a.dispatchKey, state: 'returned' };
    });
    expect((await taskById(taskId))?.outcomeObligations?.map((o) => o.deliveryState)).toEqual([
      'uncertain',
      'uncertain',
    ]);
    await service.reconcilePending(async (dispatchKey) => ({
      dispatchKey,
      state: dispatchKey === a.dispatchKey ? 'returned' : 'admitted',
    }));
    await service.recordReview({ ...a, reviewBucket: 'first' });
    await service.verify({ ...a, passed: true, evidenceRef: 'ref:1' });
    expect((await taskById(taskId))?.status).not.toBe('completed');
    await expect(service.verify({ ...b, passed: true, evidenceRef: 'ref:2' })).rejects.toThrow('Returned result');
    await service.markReturnReceived(b);
    await service.verify({ ...b, passed: true, evidenceRef: 'ref:2' });
    expect((await taskById(taskId))?.status).toBe('completed');
  });

  it('keeps terminal decisions and admitted delivery monotonic under delayed signals', async () => {
    const { id: taskId } = await seed('Send');
    const service = createTaskObligationService(store, () => true);
    const input = {
      taskId,
      dispatchKey: 'owner:send',
      kind: 'network_send' as const,
      expectedOutcome: 'read',
      followUpAt: new Date().toISOString(),
    };
    await service.recordIntent(input);
    await service.markUncertain(input);
    await service.confirmAdmitted(input);
    expect(await service.markUncertain(input)).toMatchObject({ deliveryState: 'admitted', state: 'awaiting_return' });
    await service.reassign(input);
    expect((await service.markReturnReceived(input)).state).toBe('reassigned');
    const other = { ...input, dispatchKey: 'owner:other' };
    await service.recordIntent(other);
    await service.cancel(other);
    expect((await service.confirmAdmitted(other)).state).toBe('cancelled');
    expect(store.snapshot.completionEvents ?? []).toHaveLength(0);
  });
});
