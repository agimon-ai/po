import * as fs from 'node:fs';

import type { PoChildSessionInput } from '@agimon-ai/po-core/childSession';
import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';

import type {
  AsyncJobTrackerContract,
  TrackedAsyncJob,
  TrackedAsyncJobsContract,
} from '../../src/services/asyncJobTracker';
import type {
  ControlActionResult,
  ManagementActionsContract,
  ListActionResult,
  StatusActionResult,
  SteerActionResult,
} from '../../src/services/managementActions';
import { sessionScopeEnvironment, type SessionScope } from '../../src/services/sessionPaths';
import type { SpawnPlannerContract, SpawnPlanRequest, SpawnPlanResult } from '../../src/services/spawnPlan';
import { SubagentToolService } from '../../src/services/subagentTool';
import type { AgentConfig, AgentDiscoveryResult, AgentScope, AgentDiscoveryContract } from '../../src/types/agent';
import { nodeDiscoveryIo } from '../support/discoveryIo';
import { TEST_SESSION_SCOPE } from '../support/sessionScope';

class FakeSpawnPlanner implements SpawnPlannerContract {
  calls: SpawnPlanRequest[] = [];
  result: SpawnPlanResult = { outcomes: [] };
  async spawn(request: SpawnPlanRequest): Promise<SpawnPlanResult> {
    this.calls.push(request);
    return this.result;
  }
}

class FakeManagement implements ManagementActionsContract {
  stopCalls: Array<{ id: string; reason?: string }> = [];
  steerCalls: Array<{ id: string; message: PoChildSessionInput; targetIndex?: number }> = [];
  statusResult: StatusActionResult = {
    runId: 'run-1',
    runDir: undefined,
    claimed: false,
    status: undefined,
  };
  bindSessionScope(_scope: SessionScope): void {}
  status(): StatusActionResult {
    return this.statusResult;
  }
  list(): ListActionResult {
    return { runs: [] };
  }
  interrupt(): Promise<ControlActionResult> {
    return Promise.resolve({ requestId: 'interrupt-1' });
  }
  stop(id: string, reason?: string): Promise<ControlActionResult> {
    this.stopCalls.push({ id, reason });
    return Promise.resolve({ requestId: 'stop-1' });
  }
  steer(id: string, message: PoChildSessionInput, targetIndex?: number): Promise<SteerActionResult> {
    this.steerCalls.push({ id, message, targetIndex });
    return Promise.resolve({ requestId: 'steer-1', index: 0, state: 'delivered', message: 'accepted' });
  }
}

class FakeSessionJobs implements TrackedAsyncJobsContract {
  private jobs: TrackedAsyncJob[];

  constructor(private readonly tracker: FakeTracker) {
    this.jobs = [{ runId: 'run-1', status: 'running', runtime: tracker.runtime }];
  }

  track(runId: string): void {
    this.tracker.tracked.push(runId);
    if (!this.jobs.some((job) => job.runId === runId)) this.jobs.push({ runId, status: undefined });
  }

  untrack(runId: string): void {
    this.jobs = this.jobs.filter((job) => job.runId !== runId);
  }

  list(): TrackedAsyncJob[] {
    return this.jobs;
  }

  get(id: string): TrackedAsyncJob | undefined {
    return this.jobs.find((job) => job.runId === id);
  }

  reset(): void {
    this.jobs = [];
  }
}

class FakeTracker implements AsyncJobTrackerContract {
  tracked: string[] = [];
  private readonly sessions = new Map<string, FakeSessionJobs>();
  private runtimeValue = 'pi';

  get runtime(): string {
    return this.runtimeValue;
  }

  set runtime(value: string) {
    this.runtimeValue = value;
    for (const jobs of this.sessions.values()) {
      const run = jobs.get('run-1');
      if (run) run.runtime = value;
    }
  }

  forSession(sessionId: string, _scope: SessionScope): TrackedAsyncJobsContract {
    let jobs = this.sessions.get(sessionId);
    if (!jobs) {
      jobs = new FakeSessionJobs(this);
      this.sessions.set(sessionId, jobs);
    }
    return jobs;
  }

  stop(): void {
    this.sessions.clear();
  }
}

const worker: AgentConfig = {
  name: 'worker',
  description: 'Focused worker',
  source: 'project',
  filePath: '/work/worker.md',
  systemPrompt: 'Work.',
  systemPromptMode: 'replace',
  inheritProjectContext: true,
  inheritSkills: false,
  tools: ['read'],
};

class FakeDiscovery implements AgentDiscoveryContract {
  async discover(_cwd: string, _scope: AgentScope): Promise<AgentDiscoveryResult> {
    return { agents: [worker], projectAgentsDir: '/work/.pi/agents' };
  }
  async find(_cwd: string, _scope: AgentScope, name: string): Promise<AgentConfig | undefined> {
    return name === worker.name ? worker : undefined;
  }
  invalidate(): void {}
}

function context(model?: { provider: string; id: string }): ExtensionToolContext {
  return {
    cwd: '/work',
    sessionManager: {
      getSessionId: () => TEST_SESSION_SCOPE.rootSessionId,
      getSessionFile: () => undefined,
      getLeafId: () => null,
      getLeafEntry: () => null,
      getHeader: () => null,
      getBranch: () => [],
    },
    modelRegistry: { getAvailable: () => [], hasConfiguredAuth: () => false },
    ...(model ? { model } : {}),
  } as unknown as ExtensionToolContext;
}

let toolCallSequence = 0;

function harness() {
  const planner = new FakeSpawnPlanner();
  const management = new FakeManagement();
  const tracker = new FakeTracker();
  const discovery = new FakeDiscovery();
  const service = new SubagentToolService(
    planner,
    management,
    tracker,
    discovery,
    nodeDiscoveryIo(sessionScopeEnvironment(TEST_SESSION_SCOPE)),
  );
  const call = async (
    params: Record<string, unknown>,
    onUpdate?: Parameters<SubagentToolService['execute']>[3],
    ctx: ExtensionToolContext = context(),
  ) => service.execute(`call-${++toolCallSequence}`, params, new AbortController().signal, onUpdate, ctx);
  return { planner, management, tracker, service, call };
}

describe('SubagentToolService actions', () => {
  it('emits progress for long-running actions', async () => {
    const h = harness();
    h.planner.result = { outcomes: [{ agent: 'worker', task: 'do it', childIndex: 0, runId: 'run-new' }] };
    const onUpdate = vi.fn();

    await h.call({ action: 'run', requests: [{ agent: 'worker', task: 'do it' }] }, onUpdate);

    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ content: [{ type: 'text', text: 'Starting 1 subagent...' }] }),
    );
  });

  it('forwards the exact tool abort signal to planner.spawn', async () => {
    const h = harness();
    h.planner.result = { outcomes: [{ agent: 'worker', task: 'do it', childIndex: 0, runId: 'run-new' }] };
    const controller = new AbortController();

    await h.service.execute(
      `call-${++toolCallSequence}`,
      { action: 'run', requests: [{ agent: 'worker', task: 'do it' }] },
      controller.signal,
      undefined,
      context(),
    );

    expect(h.planner.calls[0]?.signal).toBe(controller.signal);
  });

  it('returns failed launch reasons with one conditional recovery path', async () => {
    const h = harness();
    h.planner.result = { outcomes: [{ agent: 'worker', task: 'do it', childIndex: 0, error: 'runtime missing' }] };

    const message = await h.call({ action: 'run', requests: [{ agent: 'worker', task: 'do it' }] }).then(
      () => '',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );

    expect(message).toBe(
      '[runtime_unavailable] No requested subagent started.\n- worker: failed: runtime missing\nRecovery: Correct the reported launch failures. If an agent name is uncertain, call subagent({"action":"agents"}) before retrying only corrected requests.',
    );
    expect(message).not.toContain('ask the user');
  });

  it('steers away from retrying a partially successful spawn request', async () => {
    const h = harness();
    h.planner.result = {
      outcomes: [
        { agent: 'worker', task: 'first', childIndex: 0, runId: 'run-new' },
        { agent: 'worker', task: 'second', childIndex: 1, error: 'workspace busy' },
      ],
    };

    const result = await h.call({
      action: 'run',
      requests: [
        { agent: 'worker', task: 'first' },
        { agent: 'worker', task: 'second' },
      ],
    });

    expect(result.content[0]).toEqual({
      type: 'text',
      text: [
        'Started 1/2 subagents; 1 failed:',
        '- worker: run-new',
        '- worker: failed: workspace busy',
        '',
        'Completion will arrive asynchronously for started runs. Do not resubmit them; retry only corrected failed entries.',
      ].join('\n'),
    });
  });

  it('runs one canonical request array and tracks started ids', async () => {
    const h = harness();
    h.planner.result = { outcomes: [{ agent: 'worker', task: 'do it', childIndex: 0, runId: 'run-new' }] };
    const result = await h.call({
      action: 'run',
      requests: [{ agent: 'worker', task: 'do it' }],
    });
    expect(h.planner.calls[0]).toMatchObject({
      tasks: [{ agent: 'worker', task: 'do it' }],
      cwd: '/work',
      agentScope: 'both',
    });
    expect(h.tracker.tracked).toEqual(['run-new']);
    expect(result.content[0]).toEqual({
      type: 'text',
      text: [
        'Started 1 subagent:',
        '- worker: run-new',
        '',
        'Completion will arrive asynchronously. Continue only non-overlapping work, or end your turn.',
      ].join('\n'),
    });
  });

  it('forwards the normalized live parent model with the authenticated snapshot', async () => {
    const h = harness();
    h.planner.result = { outcomes: [{ agent: 'worker', task: 'inspect', childIndex: 0, runId: 'run-parent' }] };

    await h.call(
      { action: 'run', requests: [{ agent: 'worker', task: 'inspect' }] },
      undefined,
      context({ provider: 'openai-codex', id: 'gpt-5.6-luna' }),
    );

    expect(h.planner.calls[0]).toMatchObject({
      availableModels: [],
      parentModel: { provider: 'openai-codex', id: 'gpt-5.6-luna' },
    });
  });

  it('captures the tool-safe parent branch for agent-default forks', async () => {
    const h = harness();
    h.planner.result = { outcomes: [{ agent: 'worker', task: 'inspect', childIndex: 0, runId: 'run-fork' }] };
    const sessionFile = `/tmp/po-team-parent-${Math.random().toString(36).slice(2)}.jsonl`;
    fs.writeFileSync(sessionFile, '{}\n');
    const ctx = {
      ...context(),
      sessionManager: {
        getSessionId: () => 'parent-session',
        getSessionFile: () => sessionFile,
        getLeafId: () => 'assistant-leaf',
        getLeafEntry: () => ({
          type: 'message',
          id: 'assistant-leaf',
          parentId: 'safe-user-leaf',
          message: { role: 'assistant', content: [] },
        }),
        getHeader: () => ({ type: 'session', version: 3, id: 'parent-session' }),
        getBranch: () => [
          {
            type: 'message',
            id: 'safe-user-leaf',
            parentId: null,
            message: { role: 'user', content: [] },
          },
        ],
      },
    } as unknown as ExtensionToolContext;

    try {
      await h.call({ action: 'run', requests: [{ agent: 'worker', task: 'inspect' }] }, undefined, ctx);
    } finally {
      fs.rmSync(sessionFile, { force: true });
    }

    expect(h.planner.calls[0]).toMatchObject({
      parentSessionId: 'parent-session',
      parentSessionFile: sessionFile,
      parentLeafId: 'safe-user-leaf',
    });
  });

  it('passes a one-shot inline agent to the spawn planner', async () => {
    const h = harness();
    h.planner.result = {
      outcomes: [{ agent: 'schema-explorer', task: 'inspect', childIndex: 0, runId: 'run-inline' }],
    };

    await h.call({
      action: 'run',
      requests: [
        {
          agent: 'schema-explorer',
          inlineAgent: { systemPrompt: 'Inspect schemas only.' },
          task: 'inspect',
        },
      ],
    });

    expect(h.planner.calls[0]).toMatchObject({
      tasks: [
        {
          agent: 'schema-explorer',
          inlineAgent: { systemPrompt: 'Inspect schemas only.' },
          task: 'inspect',
        },
      ],
    });
  });

  it('replays one tool call id without spawning duplicate runs', async () => {
    const h = harness();
    h.planner.result = { outcomes: [{ agent: 'worker', task: 'do it', childIndex: 0, runId: 'run-new' }] };
    const tool = h.service;
    const params = { action: 'run', requests: [{ agent: 'worker', task: 'do it' }] };
    const operationId = `replay-${++toolCallSequence}`;

    const first = await tool.execute(operationId, params, undefined, undefined, context());
    const replay = await tool.execute(operationId, params, undefined, undefined, context());

    expect(replay).toEqual(first);
    expect(h.planner.calls).toHaveLength(1);
  });

  it('rejects legacy and unknown fields at the runtime boundary', async () => {
    const h = harness();
    await expect(h.call({ agent: 'worker', task: 'old shape' })).rejects.toThrow(/\[invalid_request\]/);
    await expect(
      h.call({ action: 'run', requests: [{ agent: 'worker', task: 'x' }], context: 'fork' }),
    ).rejects.toThrow(/does not accept: context/);
    await expect(
      h.call({ action: 'run', requests: [{ agent: 'worker', task: 'x' }], model: 'legacy/top-level' }),
    ).rejects.toThrow(/does not accept: model/);
    await expect(h.call({ action: 'agents', model: 42 })).rejects.toThrow(/does not accept: model/);
  });

  it('tolerates the legacy string model only on recognized non-run actions', async () => {
    const h = harness();
    const result = await h.call({ action: 'agents', model: 'legacy/planning-model' });

    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('worker') });
  });

  it('lists agents and returns concise details without the system prompt', async () => {
    const h = harness();
    const list = await h.call({ action: 'agents' });
    const detail = await h.call({ action: 'agents', name: 'worker' });
    expect(list.content[0]).toMatchObject({ text: expect.stringContaining('worker') });
    expect(detail.content[0]).toMatchObject({ text: expect.not.stringContaining('System Prompt') });
    expect(detail.details).not.toHaveProperty('agent.systemPrompt');
  });

  it('returns fleet status without an id and rejects transcript lines without an id', async () => {
    const h = harness();
    const result = await h.call({ action: 'status' });
    expect(result.details).toHaveProperty('fleet');
    await expect(h.call({ action: 'status', transcriptLines: 10 })).rejects.toThrow(/requires a run id/);
  });

  it('returns completed native status without requiring filesystem result paths', async () => {
    const h = harness();
    h.management.statusResult = {
      runId: 'run-1',
      runDir: undefined,
      claimed: false,
      status: {
        version: 1,
        runId: 'run-1',
        agent: 'worker',
        cwd: '/work',
        state: 'completed',
        startedAt: 1,
        lastUpdate: 2,
        summary: 'child summary',
      },
    };

    const result = await h.call({ action: 'status', id: 'run-1' });

    expect(result.content[0]).toMatchObject({ text: "Run 'run-1': completed" });
    expect(result.details).toHaveProperty('status.status.summary', 'child summary');
  });

  it('rejects the removed wait action', async () => {
    const h = harness();
    await expect(h.call({ action: 'wait', ids: ['run-1'], until: 'completion', timeoutMs: 10 })).rejects.toThrow(
      /Unsupported or missing subagent action "wait"/,
    );
  });

  it('derives steering target internally and rejects missing messages', async () => {
    const h = harness();
    await h.call({ action: 'steer', id: 'run-1', message: 'continue' });
    // The steer tool is the main agent's, so the child's thread names it as the sender.
    expect(h.management.steerCalls).toEqual([
      {
        id: 'run-1',
        message: { text: 'continue', sender: { kind: 'agent', id: 'main', name: 'Main agent' } },
        targetIndex: undefined,
      },
    ]);
    await expect(h.call({ action: 'steer', id: 'run-1' })).rejects.toThrow(/requires nonblank 'message'/);
  });

  it('rejects steering for external runtimes', async () => {
    const h = harness();
    h.tracker.runtime = 'claude';
    await expect(h.call({ action: 'steer', id: 'run-1', message: 'continue' })).rejects.toThrow(
      /\[unsupported_operation\]/,
    );
  });

  it('forwards stop reasons', async () => {
    const h = harness();
    await h.call({ action: 'stop', id: 'run-1', reason: 'no longer needed' });
    expect(h.management.stopCalls).toEqual([{ id: 'run-1', reason: 'no longer needed' }]);
  });
});
