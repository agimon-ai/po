import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type {
  PoChildSessionForkSource,
  PoChildSessionHandle,
  PoChildSessionRequest,
  PoChildSessionService,
  PoChildSessionServiceProvider,
} from '@agimon-ai/po-core/childSession';
import { createHeadlessSessionHost } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PoTeamExpectedError } from '../../src/dataTypes/teamErrors';
import { SubagentCapabilityPolicyStore } from '../../src/schemas/team/capabilityCeiling';
import { AdmissionGate } from '../../src/services/admissionGate';
import type {
  DiscoveredSkill,
  SkillDiscoveryContract,
  SkillLocation,
  SkillResolution,
} from '../../src/services/agentSkills';
import type { ExtensionConfig } from '../../src/services/config';
import type { ThinkingLevel } from '../../src/services/modelInfo';
import type { NativeRunCoordinatorContract } from '../../src/services/nativeRunCoordinator';
import {
  captureSessionForkSource,
  type SessionForkSource,
  SpawnPlanner,
  type SpawnPlanRequest,
} from '../../src/services/spawnPlan';
import type { TeamAgentConfig } from '../../src/services/teamAgentConfig';
import type { AgentConfig, AgentDiscoveryResult, AgentScope, AgentDiscoveryContract } from '../../src/types/agent';
import { nodeDiscoveryIo } from '../support/discoveryIo';
import { TEST_SESSION_SCOPE } from '../support/sessionScope';
function agentConfig(name: string, overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name,
    description: `test agent ${name}`,
    systemPromptMode: 'append',
    inheritProjectContext: true,
    inheritSkills: true,
    systemPrompt: `You are ${name}.`,
    source: 'user',
    filePath: `/agents/${name}.md`,
    ...overrides,
  };
}

class FakeAgentDiscovery implements AgentDiscoveryContract {
  agents = new Map<string, AgentConfig>();
  findCalls: Array<{ cwd: string; scope: AgentScope; name: string }> = [];

  async find(cwd: string, scope: AgentScope, name: string): Promise<AgentConfig | undefined> {
    this.findCalls.push({ cwd, scope, name });
    return this.agents.get(name);
  }
  async discover(): Promise<AgentDiscoveryResult> {
    return { agents: [...this.agents.values()], projectAgentsDir: null };
  }
  invalidate(): void {}
}

class FakeSkillDiscovery implements SkillDiscoveryContract {
  calls: Array<{
    skillNames: string[];
    primaryCwd: string;
    fallbackCwd?: string;
    localSkillPaths?: string[];
    localBaseDir?: string;
  }> = [];
  resolutions = new Map<string, SkillResolution>();

  async resolveSkillPath(): Promise<SkillLocation | undefined> {
    return undefined;
  }

  async resolveSkills(skillNames: string[]): Promise<SkillResolution> {
    return this.resolutionFor(skillNames);
  }

  async resolveSkillsWithFallback(
    skillNames: string[],
    primaryCwd: string,
    fallbackCwd?: string,
    localSkillPaths?: string[],
    localBaseDir?: string,
  ): Promise<SkillResolution> {
    this.calls.push({ skillNames, primaryCwd, fallbackCwd, localSkillPaths, localBaseDir });
    return this.resolutionFor(skillNames);
  }

  async discoverAvailableSkills(): Promise<DiscoveredSkill[]> {
    return [];
  }

  invalidate(): void {}

  private resolutionFor(skillNames: string[]): SkillResolution {
    const resolution = this.resolutions.get(skillNames.join(',')) ?? { resolved: [], missing: [...skillNames] };
    return { resolved: [...resolution.resolved], missing: [...resolution.missing] };
  }
}

class FakeChildSessionService implements PoChildSessionService {
  calls: PoChildSessionRequest[] = [];
  failure: Error | undefined;
  failures = new Map<string, Error>();
  startHook?: (request: PoChildSessionRequest) => Promise<void>;

  async start(request: PoChildSessionRequest): Promise<PoChildSessionHandle> {
    this.calls.push(request);
    await this.startHook?.(request);
    const failure = this.failures.get(request.agent) ?? this.failure;
    if (failure) throw failure;
    return {
      runId: request.runId,
      state: () => 'running',
      subscribe: () => () => undefined,
      steer: async () => undefined,
      stop: async () => undefined,
      dispose: async () => undefined,
    };
  }

  get(): PoChildSessionHandle | undefined {
    return undefined;
  }

  async close(): Promise<void> {}
}

/** Spawn planner with deterministic run ids (`run-0`, `run-1`, ...). */
class TestableSpawnPlanner extends SpawnPlanner {
  private nextRunId = 0;
  readonly child: FakeChildSessionService;
  readonly teamSource: { value: TeamAgentConfig; error?: Error };
  forkSources: SessionForkSource[] = [];
  removedSessionFiles: string[] = [];
  failForkAt: number | undefined;

  constructor(
    agents: ConstructorParameters<typeof SpawnPlanner>[1],
    policies?: ConstructorParameters<typeof SpawnPlanner>[2],
    skills?: ConstructorParameters<typeof SpawnPlanner>[3],
    reportConcurrencyEvent?: ConstructorParameters<typeof SpawnPlanner>[4],
    mcpToolResolver?: ConstructorParameters<typeof SpawnPlanner>[5],
    admission?: ConstructorParameters<typeof SpawnPlanner>[6],
    providerOrChild?: PoChildSessionServiceProvider | FakeChildSessionService,
    nativeRuns?: NativeRunCoordinatorContract,
    environment?: Readonly<Record<string, string | undefined>>,
    readonly createNativeChildIntercom = vi.fn(() => undefined),
  ) {
    const child = providerOrChild instanceof FakeChildSessionService ? providerOrChild : new FakeChildSessionService();
    const provider =
      providerOrChild instanceof FakeChildSessionService || providerOrChild === undefined
        ? ({ get: () => child } satisfies PoChildSessionServiceProvider)
        : providerOrChild;
    const native =
      nativeRuns ??
      ({
        start: (_sessionId, request) => child.start(request),
        restore: async () => {
          throw new Error('Spawn planning never restores runs.');
        },
        get: () => undefined,
        status: () => undefined,
        steer: async () => undefined,
        stop: async () => undefined,
        close: async () => undefined,
      } satisfies NativeRunCoordinatorContract);
    const teamSource: { value: TeamAgentConfig; error?: Error } = { value: {} };
    super(
      nodeDiscoveryIo(),
      agents,
      policies,
      skills,
      reportConcurrencyEvent,
      mcpToolResolver,
      admission ?? { admit: async () => ({ release: () => undefined }) },
      provider,
      native,
      { createNativeChildIntercom },
      environment,
      {
        current: async () => {
          if (teamSource.error) throw teamSource.error;
          return teamSource.value;
        },
      },
    );
    this.teamSource = teamSource;
    this.child = child;
  }

  protected override generateRunId(): string {
    const id = `run-${this.nextRunId}`;
    this.nextRunId += 1;
    return id;
  }

  protected override async validateCwd(): Promise<void> {}

  protected override async executableAvailable(): Promise<boolean> {
    return true;
  }
}

const temporaryDirectories: string[] = [];

function readableForkSource(leafId = 'parent-leaf'): SessionForkSource {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-team-fork-'));
  temporaryDirectories.push(directory);
  const sessionFile = path.join(directory, 'parent.jsonl');
  fs.writeFileSync(sessionFile, '{}\n');
  return { sessionFile, leafId };
}

/** A headless parent's branch, which a native fork child continues inside the parent Harness. */
const NATIVE_FORK: PoChildSessionForkSource = { kind: 'fork', entryId: 'parent-leaf' };

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function baseRequest(overrides: Partial<SpawnPlanRequest> = {}): SpawnPlanRequest {
  return {
    cwd: '/work',
    agentScope: 'both',
    sessionScope: TEST_SESSION_SCOPE,
    currentDepth: 0,
    ...overrides,
  };
}

describe('SpawnPlanner', () => {
  let discovery: FakeAgentDiscovery;
  let child: FakeChildSessionService;
  let skills: FakeSkillDiscovery;
  let planner: TestableSpawnPlanner;
  let config: ExtensionConfig;

  beforeEach(() => {
    discovery = new FakeAgentDiscovery();
    child = new FakeChildSessionService();
    skills = new FakeSkillDiscovery();
    planner = new TestableSpawnPlanner(discovery, undefined, skills, undefined, undefined, undefined, child);
    config = {};
  });

  describe('Team preset thinking', () => {
    beforeEach(() => {
      planner.teamSource.value = {
        models: ['openai-codex/gpt-6.1-sol:medium'],
        thinking: 'medium',
        excludeTools: ['subagent'],
      };
    });

    it.each(['p/missing', 'worker', 'other/worker', 'p/worker:high'])(
      'rejects strict model %s without substituting an authenticated agent model',
      async (model) => {
        discovery.agents.set('worker', agentConfig('worker', { model: 'p/worker' }));
        const request = baseRequest({
          single: { agent: 'worker', task: 'x', model, strictModel: true },
          availableModels: [{ provider: 'p', id: 'worker', fullId: 'p/worker' }],
        });
        await expect(planner.spawn(request, config)).rejects.toMatchObject({
          code: 'model_unavailable',
          message: expect.stringContaining(model),
        });
        expect(child.calls).toHaveLength(0);
      },
    );

    it.each([
      ['p/exact', true, 'p/exact'],
      ['p/missing', false, 'p/worker'],
      [undefined, true, 'p/worker'],
    ] as const)('reports the resolved model for %s with strictModel=%s', async (model, strictModel, expected) => {
      discovery.agents.set('worker', agentConfig('worker', { model: 'p/worker:medium' }));
      const result = await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x', model, strictModel },
          availableModels: ['worker', 'exact'].map((id) => ({ provider: 'p', id, fullId: `p/${id}` })),
        }),
        config,
      );
      expect(result.outcomes[0]?.model).toBe(expected);
      expect(child.calls[0]?.model).toBe(expected === 'p/worker' ? 'p/worker:medium' : expected);
    });

    it('sends preset model, explicit thinking and exclusions instead of parent defaults', async () => {
      discovery.agents.set('worker', agentConfig('worker'));
      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          parentModel: { provider: 'openai-codex', id: 'gpt-6.1-sol' },
        }),
        config,
      );
      expect(child.calls[0]).toMatchObject({
        model: 'openai-codex/gpt-6.1-sol:medium',
        thinking: 'medium',
        excludeTools: ['subagent'],
      });
    });

    it.each([
      [undefined, 'p/agent', 'medium'],
      ['low', 'p/agent:high', 'low'],
      [false, 'p/agent', undefined],
      [undefined, 'p/agent:high', 'high'],
    ] as const)('resolves agent thinking %s and model %s to %s', async (thinking, model, expected) => {
      discovery.agents.set('worker', agentConfig('worker', { model, thinking }));
      await planner.spawn(baseRequest({ single: { agent: 'worker', task: 'x' } }), config);
      expect(child.calls[0]?.thinking).toBe(expected);
    });

    it('skips unsupported Team thinking without refusing the launch', async () => {
      discovery.agents.set('worker', agentConfig('worker', { model: 'p/agent' }));
      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          availableModels: [{ provider: 'p', id: 'agent', fullId: 'p/agent', reasoning: false }],
        }),
        config,
      );
      expect(child.calls[0]?.model).toBe('p/agent');
      expect(child.calls[0]?.thinking).toBeUndefined();
    });

    it('keeps parent fallback and warning while applying Team thinking', async () => {
      discovery.agents.set('worker', agentConfig('worker'));
      const result = await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          parentModel: { provider: 'p', id: 'parent' },
          availableModels: [{ provider: 'p', id: 'parent', fullId: 'p/parent' }],
        }),
        config,
      );
      expect(child.calls[0]).toMatchObject({ model: 'p/parent', thinking: 'medium' });
      expect(result.outcomes[0]?.warning).toContain('[fallback]');
    });

    it('uses the parent model last when no tiers are set', async () => {
      discovery.agents.set('worker', agentConfig('worker'));
      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          parentModel: { provider: 'p', id: 'parent' },
          availableModels: [
            { provider: 'p', id: 'parent', fullId: 'p/parent' },
            { provider: 'p', id: 'tier', fullId: 'p/tier' },
          ],
        }),
        config,
      );
      expect(child.calls[0]?.model).toBe('p/parent');
    });

    it('tries host tier models before the parent model, but never with strictModel', async () => {
      discovery.agents.set('worker', agentConfig('worker'));
      const availableModels = [
        { provider: 'p', id: 'parent', fullId: 'p/parent' },
        { provider: 'p', id: 'tier', fullId: 'p/tier' },
        { provider: 'p', id: 'pinned', fullId: 'p/pinned' },
      ];
      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          parentModel: { provider: 'p', id: 'parent' },
          availableModels,
          tierModels: ['p/tier'],
        }),
        config,
      );
      expect(child.calls.at(-1)?.model).toBe('p/tier');
      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x', model: 'p/pinned', strictModel: true },
          parentModel: { provider: 'p', id: 'parent' },
          availableModels,
          tierModels: ['p/tier'],
        }),
        config,
      );
      expect(child.calls.at(-1)?.model).toBe('p/pinned');
    });

    it('rejects unavailable configuration before any child starts', async () => {
      planner.teamSource.error = new PoTeamExpectedError({
        code: 'runtime_unavailable',
        detail: 'Not ready.',
        retryable: true,
        recovery: 'Retry.',
      });
      discovery.agents.set('worker', agentConfig('worker'));
      await expect(
        planner.spawn(baseRequest({ single: { agent: 'worker', task: 'x' } }), config),
      ).rejects.toMatchObject({ code: 'runtime_unavailable', retryable: true });
      expect(child.calls).toHaveLength(0);
    });
  });

  describe('planning preferences', () => {
    it.each([false, true])('uses live planning settings for inline=%s and releases them on exit', async (inline) => {
      planner.teamSource.value = { planningSubagents: { model: 'p/planning', thinking: 'high' } };
      discovery.agents.set('worker', agentConfig('worker', { model: 'p/agent', thinking: 'off' }));
      const task = { agent: 'worker', task: 'x', ...(inline ? { inlineAgent: { systemPrompt: 'Read only.' } } : {}) };
      const request = baseRequest({
        single: task,
        parentModel: { provider: 'p', id: 'parent' },
        parentSelection: { preset: 'test', activeLayers: [], domains: [], state: { mode: ['plan'] } },
      });
      await planner.spawn(request, config);
      expect(child.calls.at(-1)).toMatchObject({ model: 'p/planning', thinking: 'high' });
      await planner.spawn({ ...request, single: { ...task, model: 'p/explicit:low' } }, config);
      expect(child.calls.at(-1)).toMatchObject({ model: 'p/explicit:low', thinking: 'low' });
      await planner.spawn(
        { ...request, environment: { WORKFLOW_RUN_CONFIG: '{"subagentModel":"p/workflow:medium"}' } },
        config,
      );
      expect(child.calls.at(-1)).toMatchObject({ model: 'p/workflow:medium', thinking: 'medium' });
      await planner.spawn(
        { ...request, parentSelection: { ...request.parentSelection!, state: { mode: [] } } },
        config,
      );
      expect(child.calls.at(-1)?.model).toBe(inline ? 'p/parent' : 'p/agent');
      expect(child.calls.at(-1)?.thinking).not.toBe('high');
      const result = await planner.spawn(
        { ...request, availableModels: [{ provider: 'p', id: 'parent', fullId: 'p/parent' }] },
        config,
      );
      expect(child.calls.at(-1)?.model).toBe('p/parent');
      expect(child.calls.at(-1)?.thinking).not.toBe('high');
      expect(result.outcomes[0]?.warning).toContain('[fallback] p/planning is unavailable. Using p/parent.');
      expect(child.calls.at(-1)?.meta).toMatchObject({ warning: result.outcomes[0]?.warning });
      planner.teamSource.value = { planningSubagents: { model: 'p/planning', thinking: 'low' } };
      await planner.spawn(
        {
          ...request,
          environment: {
            WORKFLOW_RUN_CONFIG: '{"subagentModel":"p/unavailable","subagentThinking":"high"}',
          },
          availableModels: [{ provider: 'p', id: 'planning', fullId: 'p/planning', thinkingLevelMap: { high: null } }],
        },
        config,
      );
      expect(child.calls.at(-1)).toMatchObject({ model: 'p/planning', thinking: 'low' });
      await expect(
        planner.spawn(
          {
            ...request,
            availableModels: [{ provider: 'p', id: 'planning', fullId: 'p/planning', reasoning: false }],
          },
          config,
        ),
      ).rejects.toThrow("Subagent thinking 'low' is unsupported");
    });

    it('uses Team choice first then fallbacks when modes.planning.subagents.model is unset', async () => {
      const planSelection = { preset: 'test', activeLayers: [], domains: [], state: { mode: ['plan'] } };
      const parentModel = { provider: 'p', id: 'parent' };
      const modelOf = (id: string) => ({ provider: 'p', id, fullId: `p/${id}` });
      planner.teamSource.value = {
        models: ['p/team-primary', 'p/team-fallback'],
        planningSubagents: {},
      };
      discovery.agents.set(
        'worker',
        agentConfig('worker', {
          model: 'p/agent-primary',
          modelSource: {
            type: 'config.subagents.agents',
            scope: 'config',
            path: 'config.yaml',
            model: 'p/agent-primary',
          },
          fallbackModels: ['p/agent-fallback'],
        }),
      );
      const runWith = async (availableIds: string[]) => {
        await planner.spawn(
          baseRequest({
            single: { agent: 'worker', task: 'x' },
            parentModel,
            parentSelection: planSelection,
            tierModels: ['p/standard-tier'],
            availableModels: availableIds.map(modelOf),
          }),
          config,
        );
        return child.calls.at(-1)?.model;
      };
      // Unset planning model follows Team's choice first: agent > agent fallback > team.models > standard tier > parent.
      expect(
        await runWith(['agent-primary', 'agent-fallback', 'team-primary', 'team-fallback', 'standard-tier', 'parent']),
      ).toBe('p/agent-primary');
      expect(await runWith(['agent-fallback', 'team-primary', 'team-fallback', 'standard-tier', 'parent'])).toBe(
        'p/agent-fallback',
      );
      expect(await runWith(['team-primary', 'team-fallback', 'standard-tier', 'parent'])).toBe('p/team-primary');
      expect(await runWith(['team-fallback', 'standard-tier', 'parent'])).toBe('p/team-fallback');
      expect(await runWith(['standard-tier', 'parent'])).toBe('p/standard-tier');
      expect(await runWith(['parent'])).toBe('p/parent');
    });

    it('expands tier names in planning, per-agent and Team default models while keeping custom values untouched', async () => {
      const planSelection = { preset: 'test', activeLayers: [], domains: [], state: { mode: ['plan'] } };
      const resolve = vi.fn(
        async ({ tier }: { consumer: string; tier: 'fast' | 'standard' | 'strong'; session?: 'last' | 'never' }) => {
          if (tier === 'fast') {
            return {
              choices: [
                {
                  model: 'p/fast-1',
                  thinking: 'low' as const,
                  source: { kind: 'tier' as const, tier: 'fast' as const },
                },
                {
                  model: 'p/fast-2',
                  thinking: 'medium' as const,
                  source: { kind: 'tier' as const, tier: 'fast' as const },
                },
              ],
              skipped: [],
            };
          }
          if (tier === 'strong') {
            return {
              choices: [
                {
                  model: 'p/strong-1',
                  thinking: 'high' as const,
                  source: { kind: 'tier' as const, tier: 'strong' as const },
                },
              ],
              skipped: [],
            };
          }
          return {
            choices: [
              {
                model: 'p/std-1',
                thinking: 'medium' as const,
                source: { kind: 'tier' as const, tier: 'standard' as const },
              },
            ],
            skipped: [],
          };
        },
      );
      const modelTiers = { resolve };
      const modelOf = (id: string) => ({ provider: 'p', id, fullId: `p/${id}` });

      // 1. Planning subagent model as tier: expands in place and keeps tier thinking when thinking is unset.
      planner.teamSource.value = { planningSubagents: { model: 'fast' } };
      discovery.agents.set('worker', agentConfig('worker', { model: 'p/agent', thinking: 'off' }));
      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          parentSelection: planSelection,
          availableModels: [modelOf('fast-1'), modelOf('agent')],
          modelTiers,
        }),
        config,
      );
      expect(resolve).toHaveBeenCalledWith({ consumer: 'po-team', tier: 'fast', session: 'never' });
      expect(child.calls.at(-1)).toMatchObject({ model: 'p/fast-1:low', thinking: 'low' });

      // Explicit planning thinking overrides the tier's thinking.
      planner.teamSource.value = { planningSubagents: { model: 'fast', thinking: 'high' } };
      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          parentSelection: planSelection,
          availableModels: [modelOf('fast-2'), modelOf('agent')],
          modelTiers,
        }),
        config,
      );
      expect(child.calls.at(-1)).toMatchObject({ model: 'p/fast-2', thinking: 'high' });

      // Unavailable planning tier falls through to agent without leaking planning thinking.
      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          parentSelection: planSelection,
          availableModels: [modelOf('agent')],
          modelTiers,
        }),
        config,
      );
      expect(child.calls.at(-1)).toMatchObject({ model: 'p/agent', thinking: 'off' });

      // 2. Per-agent model as tier: keeps tier thinking when unset, explicit thinking wins, agent fallbacks stay.
      planner.teamSource.value = { models: ['p/team'] };
      discovery.agents.set(
        'worker',
        agentConfig('worker', {
          model: 'fast',
          modelSource: {
            type: 'config.subagents.agents',
            scope: 'config',
            path: 'config.yaml',
            model: 'fast',
            tierLabel: 'Fast tier',
          },
          fallbackModels: ['p/agent-fb'],
        }),
      );
      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          availableModels: [modelOf('fast-1'), modelOf('agent-fb'), modelOf('team')],
          modelTiers,
        }),
        config,
      );
      expect(child.calls.at(-1)).toMatchObject({ model: 'p/fast-1:low', thinking: 'low' });

      discovery.agents.set(
        'worker',
        agentConfig('worker', {
          model: 'fast',
          thinking: 'high',
          modelSource: {
            type: 'config.subagents.agents',
            scope: 'config',
            path: 'config.yaml',
            model: 'fast',
            tierLabel: 'Fast tier',
          },
          fallbackModels: ['p/agent-fb'],
        }),
      );
      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          availableModels: [modelOf('fast-1'), modelOf('agent-fb')],
          modelTiers,
        }),
        config,
      );
      expect(child.calls.at(-1)).toMatchObject({ model: 'p/fast-1', thinking: 'high' });

      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          availableModels: [modelOf('agent-fb'), modelOf('team')],
          modelTiers,
        }),
        config,
      );
      expect(child.calls.at(-1)?.model).toBe('p/agent-fb');

      // 3. Team default (subagents.model) as tier: expands in place, keeps fallbackModels and standard-tier tail.
      planner.teamSource.value = { models: ['strong', 'p/team-fb'] };
      discovery.agents.set(
        'worker',
        agentConfig('worker', {
          model: 'strong',
          modelSource: {
            type: 'config.subagents.model',
            scope: 'config',
            path: 'config.yaml',
            model: 'strong',
            tierLabel: 'Strong tier',
          },
        }),
      );
      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          availableModels: [modelOf('strong-1'), modelOf('team-fb'), modelOf('std-tail')],
          tierModels: ['p/std-tail'],
          modelTiers,
        }),
        config,
      );
      expect(child.calls.at(-1)).toMatchObject({ model: 'p/strong-1:high', thinking: 'high' });

      planner.teamSource.value = { models: ['strong', 'p/team-fb'], thinking: 'low' };
      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          availableModels: [modelOf('strong-1'), modelOf('team-fb')],
          tierModels: ['p/std-tail'],
          modelTiers,
        }),
        config,
      );
      expect(child.calls.at(-1)).toMatchObject({ model: 'p/strong-1', thinking: 'low' });

      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          availableModels: [modelOf('team-fb'), modelOf('std-tail')],
          tierModels: ['p/std-tail'],
          modelTiers,
        }),
        config,
      );
      expect(child.calls.at(-1)?.model).toBe('p/team-fb');

      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          availableModels: [modelOf('std-tail')],
          tierModels: ['p/std-tail'],
          modelTiers,
        }),
        config,
      );
      expect(child.calls.at(-1)?.model).toBe('p/std-tail');

      // 4. Custom values behave as today and never call modelTiers.resolve.
      resolve.mockClear();
      planner.teamSource.value = {
        models: ['p/custom-team:medium'],
        planningSubagents: { model: 'p/custom-plan', thinking: 'low' },
      };
      discovery.agents.set('worker', agentConfig('worker', { model: 'p/custom-agent' }));
      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          parentSelection: planSelection,
          availableModels: [modelOf('custom-plan'), modelOf('custom-agent'), modelOf('custom-team')],
          modelTiers,
        }),
        config,
      );
      expect(resolve).not.toHaveBeenCalled();
      expect(child.calls.at(-1)).toMatchObject({ model: 'p/custom-plan', thinking: 'low' });
    });
  });

  describe('workflow preferences', () => {
    it.each([
      '{',
      'null',
      '[]',
      '"text"',
      '{"subagentModel":" "}',
      '{"subagentThinking":true}',
      '{"subagentThinking":"invalid"}',
    ])('rejects invalid config %s before fanout', async (payload) => {
      discovery.agents.set('worker', agentConfig('worker'));
      await expect(
        planner.spawn(
          baseRequest({
            tasks: [
              { agent: 'worker', task: 'one' },
              { agent: 'worker', task: 'two' },
            ],
            environment: { WORKFLOW_RUN_CONFIG: payload },
          }),
          config,
        ),
      ).rejects.toThrow(/WORKFLOW_RUN_CONFIG/);
      expect(child.calls).toHaveLength(0);
    });

    it.each([
      ['p/task:high', 'p/task:high', 'high'],
      ['p/task', 'p/task', 'low'],
      ['p/missing:max', 'p/workflow', 'low'],
    ])('selects model and thinking independently for %s', async (taskModel, model, thinking) => {
      discovery.agents.set('worker', agentConfig('worker', { model: 'p/agent', thinking: 'off' }));
      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x', model: taskModel },
          environment: {
            WORKFLOW_RUN_CONFIG: JSON.stringify({ subagentModel: 'p/workflow:medium', subagentThinking: 'low' }),
          },
          availableModels: ['task', 'workflow', 'agent'].map((id) => ({ provider: 'p', id, fullId: `p/${id}` })),
        }),
        config,
      );
      expect(child.calls[0]).toMatchObject({ model, thinking });
    });

    it.each(['p/agent:high', 'p/agent:revision'])('overrides only known agent suffixes in %s', async (agentModel) => {
      discovery.agents.set('worker', agentConfig('worker', { model: agentModel }));
      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          environment: { WORKFLOW_RUN_CONFIG: '{"subagentThinking":"low"}' },
        }),
        config,
      );
      expect(child.calls[0]).toMatchObject({
        model: agentModel === 'p/agent:high' ? 'p/agent' : agentModel,
        thinking: 'low',
      });
    });

    it.each([
      [undefined, 'low'],
      ['test-provider/test-model:high', 'high'],
      ['test-provider/missing:max', 'low'],
    ])(
      'resolves workflow thinking in the actual native host for task model %s',
      async (taskModel, expectedThinking) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-native-thinking-'));
        temporaryDirectories.push(root);
        const nativeModel = {
          provider: 'test-provider',
          id: 'test-model',
          name: 'Test model',
          api: 'test-api',
          baseUrl: 'http://localhost',
          reasoning: true,
          input: ['text'],
          contextWindow: 65536,
          maxTokens: 128,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };
        const registry = vi.spyOn(ModelRuntime, 'create').mockResolvedValue({
          getAuth: vi.fn(),
          registerProvider: vi.fn(),
          getModel: (provider: string, id: string) =>
            provider === nativeModel.provider && id === nativeModel.id ? nativeModel : undefined,
          getModels: () => [nativeModel],
          getAvailable: async () => [nativeModel],
          getAvailableSnapshot: () => [nativeModel],
          hasConfiguredAuth: () => true,
        } as unknown as ModelRuntime);
        vi.stubEnv('PI_CODING_AGENT_DIR', root);
        discovery.agents.set('worker', agentConfig('worker'));
        let host: Awaited<ReturnType<typeof createHeadlessSessionHost>> | undefined;
        try {
          await planner.spawn(
            baseRequest({
              single: { agent: 'worker', task: 'x', model: taskModel },
              environment: {
                WORKFLOW_RUN_CONFIG: '{"subagentModel":"test-provider/test-model:medium","subagentThinking":"low"}',
              },
              availableModels: [{ ...nativeModel, fullId: 'test-provider/test-model' }],
            }),
            config,
          );
          const request = child.calls[0]!;
          host = await createHeadlessSessionHost({
            platform: createNodePlatform({ sessionsRoot: path.join(root, 'sessions') }),
            cwd: root,
            repoRoot: root,
            sessionId: 'team-native-thinking',
            sessionName: 'Team native thinking',
            launch: { model: request.model!, thinking: request.thinking as ThinkingLevel },
            environment: {},
            candidates: [],
            mcpPlugins: [],
            piExtensions: false,
            selection: { preset: 'test', activeLayers: [], domains: [], state: { mode: [] } },
          });
          expect(await host.runtime.readState()).toMatchObject({
            model: { provider: 'test-provider', id: 'test-model' },
            thinkingLevel: expectedThinking,
          });
        } finally {
          await host?.dispose();
          registry.mockRestore();
          vi.unstubAllEnvs();
        }
      },
    );

    it('uses scoped runtime preferences but request preferences take priority', async () => {
      discovery.agents.set('worker', agentConfig('worker', { model: 'agent' }));
      planner = new TestableSpawnPlanner(
        discovery,
        undefined,
        skills,
        undefined,
        undefined,
        undefined,
        child,
        undefined,
        { WORKFLOW_RUN_CONFIG: '{"subagentModel":"scoped"}' },
      );
      await planner.spawn(baseRequest({ single: { agent: 'worker', task: 'x' } }), config);
      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          environment: { WORKFLOW_RUN_CONFIG: '{"subagentModel":"request"}' },
        }),
        config,
      );
      expect(child.calls.map((call) => call.model)).toEqual(['scoped', 'request']);
    });

    it('rejects unsupported workflow thinking before any sibling starts', async () => {
      discovery.agents.set('worker', agentConfig('worker', { model: 'p/plain' }));
      await expect(
        planner.spawn(
          baseRequest({
            tasks: [
              { agent: 'worker', task: 'one', model: 'p/reasoning:high' },
              { agent: 'worker', task: 'two' },
            ],
            environment: { WORKFLOW_RUN_CONFIG: '{"subagentThinking":"high"}' },
            availableModels: [
              { provider: 'p', id: 'reasoning', fullId: 'p/reasoning', reasoning: true },
              { provider: 'p', id: 'plain', fullId: 'p/plain', reasoning: false },
            ],
          }),
          config,
        ),
      ).rejects.toThrow(/unsupported/);
      expect(child.calls).toHaveLength(0);
    });

    it('does not let rejected preference suffixes leak into agent thinking', async () => {
      discovery.agents.set('worker', agentConfig('worker', { model: 'p/agent', thinking: 'low' }));
      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x', model: 'p/missing:max' },
          environment: { WORKFLOW_RUN_CONFIG: '{"subagentModel":"p/absent:high"}' },
          availableModels: [{ provider: 'p', id: 'agent', fullId: 'p/agent' }],
        }),
        config,
      );
      expect(child.calls[0]).toMatchObject({ model: 'p/agent', thinking: 'low' });
    });

    it('preserves agent thinking without workflow preferences', async () => {
      discovery.agents.set('worker', agentConfig('worker', { model: 'p/agent:high', thinking: 'low' }));
      await planner.spawn(baseRequest({ single: { agent: 'worker', task: 'x' } }), config);
      expect(child.calls[0]).toMatchObject({ model: 'p/agent:high', thinking: 'low' });
    });
  });

  describe('request shape validation', () => {
    it('throws when neither single nor tasks is provided', async () => {
      await expect(planner.spawn(baseRequest(), config)).rejects.toThrow(/\[invalid_request\].*exactly one/);
    });

    it('throws when both single and tasks are provided', async () => {
      discovery.agents.set('worker', agentConfig('worker'));
      await expect(
        planner.spawn(
          baseRequest({ single: { agent: 'worker', task: 'x' }, tasks: [{ agent: 'worker', task: 'y' }] }),
          config,
        ),
      ).rejects.toThrow(/exactly one of/);
    });

    it('throws when tasks is an empty array', async () => {
      await expect(planner.spawn(baseRequest({ tasks: [] }), config)).rejects.toThrow(/at least one entry/);
    });

    it('none of these preflight failures call the spawner at all', async () => {
      await expect(planner.spawn(baseRequest(), config)).rejects.toThrow();
      expect(child.calls).toHaveLength(0);
    });
  });

  describe('SINGLE mode', () => {
    it('spawns exactly one child at childIndex 0, fanout=false', async () => {
      discovery.agents.set('worker', agentConfig('worker'));

      const result = await planner.spawn(baseRequest({ single: { agent: 'worker', task: 'do the thing' } }), config);

      expect(child.calls).toHaveLength(1);
      expect(child.calls[0]).toMatchObject({ agent: 'worker', task: 'do the thing' });
      expect(result.outcomes).toEqual([
        {
          agent: 'worker',
          // The sequence number counts every agent in the session scope, which
          // the whole suite shares, so the format is the contract here and the
          // exact number is not. agentIdentity.test.ts owns the counter itself.
          identity: expect.stringMatching(/^[a-z]+-worker-\d+$/),
          inline: false,
          task: 'do the thing',
          childIndex: 0,
          runId: child.calls[0]!.runId,
        },
      ]);
      expect(skills.calls).toEqual([]);
    });
    it('resolves agent defaults (systemPrompt, inheritProjectContext, inheritSkills, systemPromptMode) into piArgs', async () => {
      discovery.agents.set(
        'reviewer',
        agentConfig('reviewer', { inheritProjectContext: false, inheritSkills: false, systemPromptMode: 'replace' }),
      );

      await planner.spawn(baseRequest({ single: { agent: 'reviewer', task: 'review' } }), config);

      expect(child.calls[0]).toMatchObject({
        systemPromptMode: 'replace',
        systemPrompt: 'You are reviewer.',
      });
    });
    it('injects resolved skill metadata from request-relative roots without embedding bodies', async () => {
      const skillPath = '/request/configured-skills/code-review/SKILL.md';
      skills.resolutions.set('code-review', {
        resolved: [
          {
            name: 'code-review',
            description: 'Review code safely',
            path: skillPath,
            content: 'PRIVATE_SKILL_BODY',
            source: 'project',
          },
        ],
        missing: [],
      });
      discovery.agents.set(
        'reviewer',
        agentConfig('reviewer', {
          inheritSkills: false,
          skills: ['code-review'],
          skillPath: ['./configured-skills'],
        }),
      );

      await planner.spawn(
        baseRequest({ cwd: '/request', single: { agent: 'reviewer', task: 'review', cwd: '/child' } }),
        config,
      );

      expect(skills.calls).toEqual([
        {
          skillNames: ['code-review'],
          primaryCwd: '/child',
          fallbackCwd: '/request',
          localSkillPaths: ['./configured-skills'],
          localBaseDir: '/request',
        },
      ]);
      expect(child.calls[0]).toMatchObject({
        systemPromptMode: 'append',
        systemPrompt: expect.stringContaining('<name>code-review</name>'),
      });
      const prompt = child.calls[0]?.systemPrompt ?? '';
      expect(prompt).toContain('<description>Review code safely</description>');
      expect(prompt).toContain(`<location>${skillPath}</location>`);
      expect(prompt).not.toContain('PRIVATE_SKILL_BODY');
    });

    it('memoizes equivalent sibling agent and configured-skill resolution within one spawn', async () => {
      skills.resolutions.set('shared-skill', {
        resolved: [
          {
            name: 'shared-skill',
            path: '/skills/shared-skill/SKILL.md',
            content: 'PRIVATE_BODY',
            source: 'project',
          },
        ],
        missing: [],
      });
      discovery.agents.set('worker', agentConfig('worker', { skills: ['shared-skill'] }));
      const tasks = Array.from({ length: 8 }, (_, index) => ({ agent: 'worker', task: `task ${index}` }));

      await planner.spawn(baseRequest({ tasks }), { parallel: { maxTasks: 8, concurrency: 8 } });

      expect(discovery.findCalls).toHaveLength(1);
      expect(skills.calls).toHaveLength(1);
      expect(child.calls).toHaveLength(8);
      expect(child.calls.every((call) => call.systemPrompt?.includes('<name>shared-skill</name>'))).toBe(true);
    });

    it('injects deduplicated existing defaultReads and warns without failing for missing paths', async () => {
      const childCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'po-team-default-reads-'));
      temporaryDirectories.push(childCwd);
      const readPath = path.join(childCwd, 'README.md');
      const missingPath = path.join(childCwd, 'missing.md');
      fs.writeFileSync(readPath, '# Context\n');
      discovery.agents.set(
        'reader',
        agentConfig('reader', { defaultReads: ['README.md', './README.md', 'missing.md'] }),
      );

      const result = await planner.spawn(
        baseRequest({ single: { agent: 'reader', task: 'inspect', cwd: childCwd } }),
        config,
      );

      expect(child.calls[0]?.systemPrompt?.match(new RegExp(readPath, 'g'))).toHaveLength(1);
      expect(child.calls[0]?.systemPrompt).toContain('before broad repository discovery');
      expect(child.calls[0]?.task).toBe('inspect');
      expect(result.outcomes[0]?.warning).toContain(`could not read optional default paths: ${missingPath}`);
    });

    it('preserves replace prompt mode while appending configured skill metadata', async () => {
      skills.resolutions.set('replacement', {
        resolved: [
          {
            name: 'replacement',
            description: 'Replacement metadata',
            path: '/skills/replacement/SKILL.md',
            content: 'REPLACEMENT_BODY',
            source: 'user',
          },
        ],
        missing: [],
      });
      discovery.agents.set(
        'replacer',
        agentConfig('replacer', {
          systemPrompt: 'Replacement instructions.',
          systemPromptMode: 'replace',
          skills: ['replacement'],
        }),
      );

      await planner.spawn(baseRequest({ single: { agent: 'replacer', task: 'replace' } }), config);

      expect(child.calls[0]?.systemPromptMode).toBe('replace');
      expect(child.calls[0]?.systemPrompt).toContain('Replacement instructions.\n\nThe following configured skills');
      expect(child.calls[0]?.systemPrompt).not.toContain('REPLACEMENT_BODY');
    });

    it('creates a one-shot inline agent with named-agent tools without consulting discovery or skill resolution', async () => {
      await planner.spawn(
        baseRequest({
          single: {
            agent: 'schema-explorer',
            inlineAgent: { systemPrompt: 'Inspect schema boundaries.' },
            task: 'Review schemas',
          },
        }),
        config,
      );

      expect(discovery.findCalls).toEqual([]);
      expect(skills.calls).toEqual([]);
      expect(child.calls[0]).toMatchObject({
        agent: 'schema-explorer',
        task: 'Review schemas',
        systemPrompt: 'Inspect schema boundaries.',
        systemPromptMode: 'append',
      });
      expect(child.calls[0]).not.toHaveProperty('tools');
    });

    it('lets the parent limit an inline agent to the tools it lists', async () => {
      await planner.spawn(
        baseRequest({
          single: {
            agent: 'explorer',
            inlineAgent: { systemPrompt: 'Explore.', tools: ['read', 'grep'] },
            task: 'look',
          },
        }),
        config,
      );

      expect(child.calls[0]?.tools).toEqual(['read', 'grep']);
    });

    it('inherits parent capabilities only for awaited inline agents and strips parent decision authority', async () => {
      planner.teamSource.value = { excludeTools: ['ask_user_question'] };
      const environment = { WORKFLOW_DECISION_FILE: '/parent/decision.json', KEEP: 'value' };
      await planner.spawn(
        baseRequest({
          single: { agent: 'inline', inlineAgent: { systemPrompt: 'Write artifacts.' }, task: 'work' },
          awaitedInline: true,
          environment,
        }),
        config,
      );
      expect(child.calls[0]).not.toHaveProperty('tools');
      expect(child.calls[0]).not.toHaveProperty('intercom');
      expect(child.calls[0]?.excludeTools).toEqual(['ask_user_question', 'exec_cancel', 'subagent', 'intercom']);
      expect(child.calls[0]?.environment).toEqual({ KEEP: 'value' });
      expect(environment.WORKFLOW_DECISION_FILE).toBe('/parent/decision.json');
      expect(discovery.findCalls).toEqual([]);
      await planner.spawn(
        baseRequest({
          single: { agent: 'inline', inlineAgent: { systemPrompt: 'Explore.' }, task: 'inspect' },
          environment,
        }),
        config,
      );
      expect(child.calls[1]).not.toHaveProperty('tools');
      expect(child.calls[1]?.excludeTools ?? []).not.toContain('exec');
      expect(child.calls[1]?.environment).toEqual(environment);
    });

    it.each(['exec', 'discover'])('preserves an explicit %s denial for awaited children', async (denied) => {
      planner.teamSource.value = { excludeTools: [denied, 'intercom'] };
      await planner.spawn(
        baseRequest({
          single: { agent: 'inline', inlineAgent: { systemPrompt: 'Inspect.' }, task: 'look' },
          awaitedInline: true,
        }),
        config,
      );
      expect(child.calls[0]?.excludeTools).toEqual([denied, 'intercom', 'exec_cancel', 'subagent']);
    });

    it('refuses non-inline awaited requests before discovery or child startup', async () => {
      await expect(
        planner.spawn(baseRequest({ single: { agent: 'named', task: 'work' }, awaitedInline: true }), config),
      ).rejects.toThrow('require inline agents');
      expect(child.calls).toEqual([]);
      expect(discovery.findCalls).toEqual([]);
    });

    it('passes Team package exclusions to discovered and inline children', async () => {
      planner.teamSource.value = { excludeTools: ['ask_user_question', 'intercom', 'subagent'] };
      discovery.agents.set('worker', agentConfig('worker'));

      await planner.spawn(baseRequest({ single: { agent: 'worker', task: 'inspect' } }), config);
      await planner.spawn(
        baseRequest({
          single: {
            agent: 'inline-worker',
            inlineAgent: { systemPrompt: 'Inspect only.' },
            task: 'inspect inline',
          },
        }),
        config,
      );

      expect(child.calls.map((call) => call.excludeTools)).toEqual([
        ['ask_user_question', 'intercom', 'subagent'],
        ['ask_user_question', 'intercom', 'subagent'],
      ]);
    });

    it('refuses retired external runtimes before launching any child', async () => {
      discovery.agents.set('external', agentConfig('external', { runtime: 'claude' }));
      await expect(
        planner.spawn(baseRequest({ single: { agent: 'external', task: 'inspect' } }), config),
      ).rejects.toThrow(/External Team runtime 'claude' is retired/);
      expect(child.calls).toEqual([]);
    });

    it('native team delegation starts a fresh Pi child without a process', async () => {
      discovery.agents.set('pi-worker', agentConfig('pi-worker'));
      const result = await planner.spawn(baseRequest({ single: { agent: 'pi-worker', task: 'inspect' } }), config);
      expect(result.outcomes[0]?.runId).toBeDefined();
      expect(child.calls).toHaveLength(1);
      expect(child.calls[0]?.source).toEqual({ kind: 'fresh' });
    });

    it('applies the typed session policy at the central spawn boundary', async () => {
      discovery.agents.set('reviewer', agentConfig('reviewer', { tools: ['read', 'write'] }));
      const policies = new SubagentCapabilityPolicyStore();
      policies.register(
        { owner: '@agimon-ai/po-plan', allowedTools: ['read'], denyExtensions: true },
        'plan-generation',
      );
      planner = new TestableSpawnPlanner(discovery, policies, skills);

      await planner.spawn(baseRequest({ single: { agent: 'reviewer', task: 'review' } }), config);

      expect(planner.child.calls[0]?.capabilityCeiling).toEqual({
        version: 2,
        allowedTools: ['read'],
        denyExtensions: true,
        sources: ['@agimon-ai/po-plan'],
      });
    });

    it('adds ceiling-required tools to the native child request', async () => {
      const policies = new SubagentCapabilityPolicyStore();
      policies.register(
        { owner: '@agimon-ai/po-plan', allowedTools: ['bash', 'read'], requiredTools: ['bash'] },
        'plan-generation',
      );
      planner = new TestableSpawnPlanner(discovery, policies, skills);

      await planner.spawn(
        baseRequest({
          single: {
            agent: 'read-only',
            task: 'inspect',
            inlineAgent: { systemPrompt: 'Inspect only.', tools: ['read', 'grep', 'find', 'ls'] },
          },
        }),
        config,
      );

      expect(planner.child.calls[0]?.tools).toEqual(['read', 'grep', 'find', 'ls', 'bash']);
    });

    it('rejects external runtimes while a capability ceiling is active', async () => {
      discovery.agents.set('external', agentConfig('external', { runtime: 'claude' }));
      const policies = new SubagentCapabilityPolicyStore();
      policies.register({ owner: '@agimon-ai/po-plan', allowedTools: ['read'] }, 'plan-generation');
      planner = new TestableSpawnPlanner(discovery, policies, skills);

      await expect(
        planner.spawn(baseRequest({ single: { agent: 'external', task: 'review' } }), config),
      ).rejects.toThrow(/retired/);
    });

    it('a task-level model override wins over the agent default', async () => {
      discovery.agents.set('worker', agentConfig('worker', { model: 'agent-default-model' }));

      await planner.spawn(baseRequest({ single: { agent: 'worker', task: 'x', model: 'override-model' } }), config);

      expect(child.calls[0]?.model).toBe('override-model');
    });

    it("falls back to the agent's own model when no override is given", async () => {
      discovery.agents.set('worker', agentConfig('worker', { model: 'agent-default-model' }));

      await planner.spawn(baseRequest({ single: { agent: 'worker', task: 'x' } }), config);

      expect(child.calls[0]?.model).toBe('agent-default-model');
    });

    it.each([undefined, [{ provider: 'p', id: 'main-model', fullId: 'p/main-model' }]])(
      'inherits the main model for an unconfigured agent with catalog %j',
      async (availableModels) => {
        discovery.agents.set('worker', agentConfig('worker'));
        await planner.spawn(
          baseRequest({
            single: { agent: 'worker', task: 'x' },
            parentModel: { provider: 'p', id: 'main-model' },
            availableModels,
          }),
          config,
        );
        expect(child.calls[0]?.model).toBe('p/main-model');
      },
    );

    it('tries agent config, team fallbacks, then parent config for Pi children', async () => {
      discovery.agents.set(
        'worker',
        agentConfig('worker', {
          model: 'anthropic/agent-primary',
          fallbackModels: ['anthropic/agent-fallback'],
        }),
      );
      planner.teamSource.value = { models: ['openai-codex/gpt-5.6-luna:xhigh', 'openai-codex/gpt-5.6-luna:high'] };

      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          parentModel: { provider: 'openai-codex', id: 'gpt-5.6-sol' },
          availableModels: [
            {
              provider: 'openai-codex',
              id: 'gpt-5.6-sol',
              fullId: 'openai-codex/gpt-5.6-sol',
            },
            {
              provider: 'openai-codex',
              id: 'gpt-5.6-luna',
              fullId: 'openai-codex/gpt-5.6-luna',
            },
          ],
        }),
        config,
      );

      expect(child.calls[0]?.model).toBe('openai-codex/gpt-5.6-luna:xhigh');
      expect(child.calls[0]?.thinking).toBe('xhigh');
    });

    it('uses parent config only after agent and team candidates are unavailable', async () => {
      discovery.agents.set('worker', agentConfig('worker', { model: 'anthropic/agent-default-model' }));
      planner.teamSource.value = { models: ['anthropic/team-default-model'] };

      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          parentModel: { provider: 'openai-codex', id: 'gpt-5.6-luna' },
          availableModels: [
            {
              provider: 'openai-codex',
              id: 'gpt-5.6-luna',
              fullId: 'openai-codex/gpt-5.6-luna',
            },
          ],
        }),
        config,
      );

      expect(child.calls[0]?.model).toBe('openai-codex/gpt-5.6-luna');
    });

    it.each([
      ['packages.team.defaultModel', 'package'],
      ['config.subagents.model', 'config'],
    ] as const)('does not duplicate a %s model inherited through discovery', async (type, scope) => {
      discovery.agents.set(
        'worker',
        agentConfig('worker', {
          model: 'openai-codex/gpt-5.6-luna:xhigh',
          modelSource: {
            type,
            scope,
            path: scope === 'config' ? 'config.yaml' : '/repo/.po/presets.yaml',
            model: 'openai-codex/gpt-5.6-luna:xhigh',
          },
        }),
      );
      planner.teamSource.value = { models: ['openai-codex/gpt-5.6-luna:xhigh'] };

      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          parentModel: { provider: 'openai-codex', id: 'gpt-5.6-sol' },
          availableModels: [
            {
              provider: 'openai-codex',
              id: 'gpt-5.6-luna',
              fullId: 'openai-codex/gpt-5.6-luna',
            },
          ],
        }),
        config,
      );

      expect(child.calls[0]?.model).toBe('openai-codex/gpt-5.6-luna:xhigh');
      expect(child.calls[0]?.thinking).toBe('xhigh');
    });

    it('keeps a model picked for one agent in config.yaml ahead of the Team defaults', async () => {
      discovery.agents.set(
        'worker',
        agentConfig('worker', {
          model: 'openai-codex/gpt-5.6-luna',
          modelSource: {
            type: 'config.subagents.agents',
            scope: 'config',
            path: 'config.yaml',
            model: 'openai-codex/gpt-5.6-luna',
          },
        }),
      );
      planner.teamSource.value = { models: ['openai-codex/gpt-5.6-sol'] };

      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          availableModels: [
            { provider: 'openai-codex', id: 'gpt-5.6-luna', fullId: 'openai-codex/gpt-5.6-luna' },
            { provider: 'openai-codex', id: 'gpt-5.6-sol', fullId: 'openai-codex/gpt-5.6-sol' },
          ],
        }),
        config,
      );

      expect(child.calls[0]?.model).toBe('openai-codex/gpt-5.6-luna');
    });

    it('resolves an agent model and thinking this host lacks to the Team default, with a warning', async () => {
      discovery.agents.set(
        'worker',
        agentConfig('worker', {
          model: 'anthropic/claude-opus-4-6',
          thinking: 'high',
          modelSource: {
            type: 'config.subagents.agents',
            scope: 'config',
            path: 'config.yaml',
            model: 'anthropic/claude-opus-4-6',
          },
        }),
      );
      planner.teamSource.value = { models: ['openai-codex/gpt-5.6-mini'] };

      const result = await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          availableModels: [
            {
              provider: 'openai-codex',
              id: 'gpt-5.6-mini',
              fullId: 'openai-codex/gpt-5.6-mini',
              reasoning: false,
            },
          ],
        }),
        config,
      );

      expect(child.calls[0]).toMatchObject({ model: 'openai-codex/gpt-5.6-mini' });
      expect(child.calls[0]?.thinking).toBeUndefined();
      expect(result.outcomes[0]?.warning).toContain(
        '[fallback] anthropic/claude-opus-4-6 is unavailable. Using openai-codex/gpt-5.6-mini.',
      );
      expect(result.outcomes[0]?.warning).toContain("does not offer thinking 'high'. Using its default.");
    });
    it('refuses a retired runtime even with an authenticated model', async () => {
      discovery.agents.set('external', agentConfig('external', { runtime: 'claude' }));
      await expect(
        planner.spawn(
          baseRequest({
            single: { agent: 'external', task: 'x' },
            parentModel: { provider: 'openai-codex', id: 'gpt-5.6-luna' },
          }),
          config,
        ),
      ).rejects.toThrow(/retired/);
      expect(child.calls).toEqual([]);
    });

    it('skips an unavailable primary model and launches with the first authenticated fallback', async () => {
      discovery.agents.set(
        'worker',
        agentConfig('worker', {
          model: 'anthropic/claude-sonnet-4-6:high',
          fallbackModels: ['openai-codex/gpt-5.6-luna:low'],
        }),
      );

      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          availableModels: [
            {
              provider: 'openai-codex',
              id: 'gpt-5.6-luna',
              fullId: 'openai-codex/gpt-5.6-luna',
            },
          ],
        }),
        config,
      );

      expect(child.calls[0]?.model).toBe('openai-codex/gpt-5.6-luna:low');
    });

    it('does not launch when none of the configured model candidates is authenticated', async () => {
      discovery.agents.set(
        'worker',
        agentConfig('worker', {
          model: 'anthropic/claude-sonnet-4-6',
          fallbackModels: ['openai-codex/gpt-5.6-luna'],
        }),
      );

      await expect(
        planner.spawn(baseRequest({ single: { agent: 'worker', task: 'x' }, availableModels: [] }), config),
      ).rejects.toThrow(/\[model_unavailable\].*No authenticated model is available/);
      expect(child.calls).toHaveLength(0);
    });

    it('throws naming the missing agent and the visible ones, before spawning anything, for an unknown agent', async () => {
      discovery.agents.set('worker', agentConfig('worker'));
      await expect(planner.spawn(baseRequest({ single: { agent: 'ghost', task: 'x' } }), config)).rejects.toThrow(
        "Unknown agent 'ghost'. Available: worker.",
      );
      expect(child.calls).toHaveLength(0);
    });

    it("rejects unavailable 'fork' context before spawning", async () => {
      discovery.agents.set('worker', agentConfig('worker'));

      await expect(
        planner.spawn(
          baseRequest({
            single: { agent: 'worker', task: 'x', context: 'fork' },
            parentSessionId: 'parent-session-1',
          }),
          config,
        ),
      ).rejects.toThrow(/Fork context is unavailable/);

      expect(child.calls).toHaveLength(0);
    });

    it("forwards the parent session file without parent lineage for 'fresh' context", async () => {
      discovery.agents.set('worker', agentConfig('worker'));
      const parentSessionFile = '/home/u/.pi/agent/sessions/parent/transcript.jsonl';

      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x', context: 'fresh' },
          parentSessionId: 'parent-session-1',
          parentSessionFile,
        }),
        config,
      );

      expect(child.calls[0]).toMatchObject({
        parentSessionId: 'parent-session-1',
        source: { kind: 'fresh' },
      });
    });

    it("rejects an agent's fork default when the parent source is unavailable", async () => {
      discovery.agents.set('worker', agentConfig('worker', { defaultContext: 'fork' }));

      await expect(
        planner.spawn(
          baseRequest({ single: { agent: 'worker', task: 'x' }, parentSessionId: 'parent-session-1' }),
          config,
        ),
      ).rejects.toThrow(/Fork context is unavailable/);

      expect(child.calls).toHaveLength(0);
    });

    it('a per-child spawn failure is returned as an {error} outcome, not thrown', async () => {
      discovery.agents.set('worker', agentConfig('worker'));
      child.failure = new Error('spawn exploded');

      const result = await planner.spawn(baseRequest({ single: { agent: 'worker', task: 'x' } }), config);

      expect(result.outcomes).toEqual([
        {
          agent: 'worker',
          identity: expect.stringMatching(/^[a-z]+-worker-\d+$/),
          inline: false,
          task: 'x',
          childIndex: 0,
          error: 'spawn exploded',
        },
      ]);
    });
  });

  describe('fork context', () => {
    it('projects the same configured skills for fresh and fork launches', async () => {
      skills.resolutions.set('shared-skill', {
        resolved: [
          {
            name: 'shared-skill',
            description: 'Shared metadata',
            path: '/skills/shared/SKILL.md',
            content: 'SHARED_BODY',
            source: 'project',
          },
        ],
        missing: [],
      });
      discovery.agents.set('worker', agentConfig('worker', { skills: ['shared-skill'] }));

      await planner.spawn(baseRequest({ single: { agent: 'worker', task: 'fresh', context: 'fresh' } }), config);
      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'fork', context: 'fork' },
          parentForkSource: NATIVE_FORK,
        }),
        config,
      );

      expect(skills.calls).toHaveLength(2);
      expect(planner.child.calls).toHaveLength(2);
      expect(planner.child.calls[0]?.systemPrompt).toBe(planner.child.calls[1]?.systemPrompt);
    });
    it('passes the parent branch directly to an explicit native fork', async () => {
      discovery.agents.set('worker', agentConfig('worker'));

      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x', context: 'fork' },
          parentSessionId: 'parent-session',
          parentForkSource: NATIVE_FORK,
        }),
        config,
      );

      expect(planner.child.calls[0]?.source).toEqual(NATIVE_FORK);
    });

    it('honors an agent default fork while an explicit fresh override stays independent', async () => {
      discovery.agents.set('worker', agentConfig('worker', { defaultContext: 'fork' }));
      const source = readableForkSource();

      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x' },
          parentForkSource: NATIVE_FORK,
        }),
        config,
      );
      expect(planner.child.calls[0]?.source).toEqual(NATIVE_FORK);

      planner = new TestableSpawnPlanner(discovery);
      await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'x', context: 'fresh' },
          parentSessionFile: source.sessionFile,
          parentLeafId: source.leafId,
        }),
        config,
      );
      expect(planner.child.calls[0]?.source).toEqual({ kind: 'fresh' });
    });

    it('rejects external-runtime forks before preparing or spawning', async () => {
      discovery.agents.set('worker', agentConfig('worker'));
      const source = readableForkSource();

      await expect(
        planner.spawn(
          baseRequest({
            single: { agent: 'worker', task: 'x', context: 'fork', runtime: 'claude' },
            parentSessionFile: source.sessionFile,
            parentLeafId: source.leafId,
          }),
          config,
        ),
      ).rejects.toThrow(/Fork context requires runtime "pi"/);

      expect(planner.forkSources).toEqual([]);
    });

    it('passes the same parent branch to parallel forks', async () => {
      discovery.agents.set('worker', agentConfig('worker'));

      await planner.spawn(
        baseRequest({
          tasks: [
            { agent: 'worker', task: 'a', context: 'fork' },
            { agent: 'worker', task: 'b', context: 'fork' },
          ],
          parentForkSource: NATIVE_FORK,
        }),
        config,
      );

      expect(planner.child.calls.map((call) => call.source)).toEqual([NATIVE_FORK, NATIVE_FORK]);
    });
    it('supports mixed fresh and fork tasks without forking the fresh child', async () => {
      discovery.agents.set('worker', agentConfig('worker'));

      await planner.spawn(
        baseRequest({
          tasks: [
            { agent: 'worker', task: 'fresh', context: 'fresh' },
            { agent: 'worker', task: 'fork', context: 'fork' },
          ],
          parentForkSource: NATIVE_FORK,
        }),
        config,
      );

      expect(planner.child.calls).toHaveLength(2);
      expect(planner.child.calls.find((call) => call.task === 'fresh')?.source).toEqual({ kind: 'fresh' });
      expect(planner.child.calls.find((call) => call.task === 'fork')?.source).toEqual(NATIVE_FORK);
    });

    it('fails closed when a terminal Pi capture gives only the parent lineage', async () => {
      discovery.agents.set('worker', agentConfig('worker'));
      const source = readableForkSource();

      await expect(
        planner.spawn(
          baseRequest({
            single: { agent: 'worker', task: 'x', context: 'fork' },
            parentSessionFile: source.sessionFile,
            parentLeafId: source.leafId,
          }),
          config,
        ),
      ).rejects.toThrow(/Fork context is unavailable/);
      expect(planner.child.calls).toEqual([]);
    });
  });

  describe('PARALLEL mode', () => {
    it('spawns every task with fanout=true and sequential childIndex', async () => {
      discovery.agents.set('a', agentConfig('a'));
      discovery.agents.set('b', agentConfig('b'));

      const result = await planner.spawn(
        baseRequest({
          tasks: [
            { agent: 'a', task: 'task-a' },
            { agent: 'b', task: 'task-b' },
          ],
        }),
        config,
      );

      expect(child.calls.map((call) => call.agent).sort()).toEqual(['a', 'b']);
      expect(result.outcomes.map((outcome) => outcome.childIndex)).toEqual([0, 1]);
      expect(result.outcomes.map((outcome) => outcome.agent)).toEqual(['a', 'b']);
    });

    it('keeps partial and complete skill misses independent while launching every valid child', async () => {
      skills.resolutions.set('available,missing', {
        resolved: [
          {
            name: 'available',
            description: 'Available metadata',
            path: '/skills/available/SKILL.md',
            content: 'AVAILABLE_BODY',
            source: 'project',
          },
        ],
        missing: ['missing'],
      });
      skills.resolutions.set('absent', { resolved: [], missing: ['absent'] });
      discovery.agents.set('partial', agentConfig('partial', { skills: ['available', 'missing'] }));
      discovery.agents.set('complete-miss', agentConfig('complete-miss', { skills: ['absent'] }));

      const result = await planner.spawn(
        baseRequest({
          tasks: [
            { agent: 'partial', task: 'partial task' },
            { agent: 'complete-miss', task: 'missing task' },
          ],
        }),
        config,
      );

      expect(child.calls).toHaveLength(2);
      expect(result.outcomes).toEqual([
        expect.objectContaining({
          agent: 'partial',
          runId: expect.any(String),
          warning: expect.stringContaining('could not resolve configured skills: missing'),
        }),
        expect.objectContaining({
          agent: 'complete-miss',
          runId: expect.any(String),
          warning: expect.stringContaining('could not resolve configured skills: absent'),
        }),
      ]);
      expect(child.calls.find((call) => call.agent === 'partial')?.systemPrompt).toContain('<name>available</name>');
      expect(child.calls.find((call) => call.agent === 'complete-miss')?.systemPrompt).toBe('You are complete-miss.');
    });

    it('launches specialists in one cwd while enforcing a read-only ceiling', async () => {
      discovery.agents.set('a', agentConfig('a', { tools: ['read', 'write'] }));
      discovery.agents.set('b', agentConfig('b', { tools: ['read', 'bash'] }));
      const policies = new SubagentCapabilityPolicyStore();
      policies.register({ owner: '@agimon-ai/po-plan', allowedTools: ['read'] }, 'plan-generation');
      planner = new TestableSpawnPlanner(discovery, policies);

      await planner.spawn(
        baseRequest({
          tasks: [
            { agent: 'a', task: 'task-a' },
            { agent: 'b', task: 'task-b' },
          ],
        }),
        config,
      );

      expect(planner.child.calls).toHaveLength(2);
      expect(planner.child.calls.map((call) => call.capabilityCeiling?.allowedTools)).toEqual([['read'], ['read']]);
    });

    it('applies a Plan ceiling registered after a child enters the admission queue', async () => {
      discovery.agents.set('a', agentConfig('a', { tools: ['read', 'write'] }));
      const policies = new SubagentCapabilityPolicyStore();
      planner = new TestableSpawnPlanner(discovery, policies, undefined, undefined, undefined, {
        admit: async () => {
          policies.register({ owner: '@agimon-ai/po-plan', allowedTools: ['read'], denyExtensions: true }, 'plan');
          return { release: () => undefined };
        },
      });
      await planner.spawn(baseRequest({ single: { agent: 'a', task: 'Inspect' } }), config);
      expect(planner.child.calls[0]?.capabilityCeiling).toMatchObject({ allowedTools: ['read'], denyExtensions: true });
    });
    it('one child failing does not prevent its siblings from spawning or being reported', async () => {
      discovery.agents.set('a', agentConfig('a'));
      discovery.agents.set('b', agentConfig('b'));
      discovery.agents.set('c', agentConfig('c'));
      child.failures.set('b', new Error('b failed'));

      const result = await planner.spawn(
        baseRequest({
          tasks: [
            { agent: 'a', task: 'task-a' },
            { agent: 'b', task: 'task-b' },
            { agent: 'c', task: 'task-c' },
          ],
        }),
        config,
      );

      expect(child.calls).toHaveLength(3);
      expect(result.outcomes[0]).toMatchObject({ agent: 'a', runId: expect.any(String) });
      expect(result.outcomes[1]).toMatchObject({ agent: 'b', error: 'b failed' });
      expect(result.outcomes[2]).toMatchObject({ agent: 'c', runId: expect.any(String) });
    });

    it('an unknown agent anywhere in the batch refuses the WHOLE batch before any spawn call', async () => {
      discovery.agents.set('a', agentConfig('a'));
      // 'ghost' is never registered.

      await expect(
        planner.spawn(
          baseRequest({
            tasks: [
              { agent: 'a', task: 'task-a' },
              { agent: 'ghost', task: 'task-b' },
            ],
          }),
          config,
        ),
      ).rejects.toThrow(/'ghost'/);
      expect(child.calls).toHaveLength(0);
    });

    it('defaults concurrency to 4 when neither the request nor config specifies one', async () => {
      for (const name of ['a', 'b', 'c', 'd', 'e']) discovery.agents.set(name, agentConfig(name));
      let maxActive = 0;
      let active = 0;
      child.startHook = async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 0));
        active -= 1;
      };

      await planner.spawn(
        baseRequest({ tasks: ['a', 'b', 'c', 'd', 'e'].map((agent) => ({ agent, task: 'x' })) }),
        config,
      );

      expect(maxActive).toBeLessThanOrEqual(4);
    });

    it('an explicit request-level concurrency overrides the default', async () => {
      for (const name of ['a', 'b', 'c']) discovery.agents.set(name, agentConfig(name));
      let maxActive = 0;
      let active = 0;
      child.startHook = async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 0));
        active -= 1;
      };

      await planner.spawn(
        baseRequest({ tasks: ['a', 'b', 'c'].map((agent) => ({ agent, task: 'x' })), concurrency: 1 }),
        config,
      );

      expect(maxActive).toBe(1);
    });

    it('config.parallel.concurrency is honored when the request specifies none', async () => {
      for (const name of ['a', 'b', 'c']) discovery.agents.set(name, agentConfig(name));
      let maxActive = 0;
      let active = 0;
      child.startHook = async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 0));
        active -= 1;
      };

      await planner.spawn(baseRequest({ tasks: ['a', 'b', 'c'].map((agent) => ({ agent, task: 'x' })) }), {
        parallel: { concurrency: 1 },
      });

      expect(maxActive).toBe(1);
    });
  });

  describe('depth preflight', () => {
    it('checks admitted parent depth rather than ambient depth', async () => {
      const admitted = new TestableSpawnPlanner(
        discovery,
        undefined,
        skills,
        undefined,
        undefined,
        undefined,
        child,
        undefined,
        { PI_SUBAGENT_PARENT_DEPTH: '6' },
      );
      await expect(
        admitted.spawn(baseRequest({ single: { agent: 'worker', task: 'x' }, currentDepth: undefined }), {
          maxSubagentDepth: 3,
        }),
      ).rejects.toThrow(/depth 6/);
    });
    it('refuses to spawn, before calling the spawner, when the current depth is past the configured limit', async () => {
      discovery.agents.set('worker', agentConfig('worker'));

      await expect(
        planner.spawn(baseRequest({ single: { agent: 'worker', task: 'x' }, currentDepth: 5 }), {
          maxSubagentDepth: 3,
        }),
      ).rejects.toThrow(/depth 5/);
      expect(child.calls).toHaveLength(0);
    });

    it('allows a spawn exactly at the configured depth limit', async () => {
      discovery.agents.set('worker', agentConfig('worker'));

      await planner.spawn(baseRequest({ single: { agent: 'worker', task: 'x' }, currentDepth: 3 }), {
        maxSubagentDepth: 3,
      });

      expect(child.calls).toHaveLength(1);
    });

    it('allows a spawn with no configured depth limit regardless of currentDepth', async () => {
      discovery.agents.set('worker', agentConfig('worker'));

      await planner.spawn(baseRequest({ single: { agent: 'worker', task: 'x' }, currentDepth: 999 }), {});

      expect(child.calls).toHaveLength(1);
    });
  });
});

describe('fan-out width is bounded, because concurrency cannot bound it', () => {
  let discovery: FakeAgentDiscovery;
  let planner: TestableSpawnPlanner;

  beforeEach(() => {
    discovery = new FakeAgentDiscovery();
    planner = new TestableSpawnPlanner(discovery);
    discovery.agents.set('worker', agentConfig('worker'));
  });

  function tasks(count: number) {
    return Array.from({ length: count }, (_, index) => ({ agent: 'worker', task: `task ${index}` }));
  }

  it('refuses a PARALLEL call wider than maxTasks before spawning anything', async () => {
    await expect(planner.spawn(baseRequest({ tasks: tasks(31) }), {})).rejects.toThrow(
      /requested 31 tasks, but at most 30 may be declared in one call/,
    );
    // Preflight means NOTHING started - not a partial fan-out that then throws.
    expect(planner.child.calls).toHaveLength(0);
  });

  it('allows a call exactly at the cap', async () => {
    const result = await planner.spawn(baseRequest({ tasks: tasks(30) }), {});
    expect(result.outcomes).toHaveLength(30);
  });

  it('honours a configured maxTasks over the default', async () => {
    await expect(planner.spawn(baseRequest({ tasks: tasks(3) }), { parallel: { maxTasks: 2 } })).rejects.toThrow(
      /requested 3 tasks, but at most 2 may be declared in one call/,
    );
  });

  it('says why concurrency is not the knob to reach for, since that is the natural next guess', async () => {
    await expect(planner.spawn(baseRequest({ tasks: tasks(31) }), {})).rejects.toThrow(
      /throttles how fast they start, not how many run/,
    );
  });

  it('no longer tells the caller to split the batch across calls, which used to defeat the cap', async () => {
    const refusal = await planner.spawn(baseRequest({ tasks: tasks(31) }), {}).catch((error: unknown) => String(error));
    expect(refusal).not.toMatch(/smaller explicit run calls/);
    expect(refusal).toMatch(/does not raise the live-child ceiling/);
  });
});

describe('global admission control', () => {
  /** Children stay alive until the gate's wait frees one, standing in for detached processes. */
  class LiveChildren {
    private live = new Set<string>();
    maxObserved = 0;

    start(runId: string): void {
      this.live.add(runId);
      this.maxObserved = Math.max(this.maxObserved, this.live.size);
    }

    exitOldest(): void {
      const oldest = this.live.values().next();
      if (!oldest.done) this.live.delete(oldest.value);
    }

    count(): number {
      return this.live.size;
    }
  }

  function tasks(count: number, label: string) {
    return Array.from({ length: count }, (_, index) => ({ agent: 'worker', task: `${label} ${index}` }));
  }

  it('holds concurrent PARALLEL calls to one process-wide ceiling, not one ceiling per call', async () => {
    const children = new LiveChildren();
    const discovery = new FakeAgentDiscovery();
    discovery.agents.set('worker', agentConfig('worker'));
    const child = new FakeChildSessionService();
    child.startHook = async (request) => {
      children.start(request.runId);
    };
    const gate = new AdmissionGate({
      countLiveRuns: () => children.count(),
      // Each wait retires one child, so a saturated queue drains deterministically.
      wait: async () => children.exitOldest(),
    });
    const planner = new TestableSpawnPlanner(discovery, undefined, undefined, undefined, undefined, gate, child);
    const config: ExtensionConfig = { parallel: { maxTasks: 4, concurrency: 4, maxLiveRuns: 3 } };

    const results = await Promise.all([
      planner.spawn(baseRequest({ tasks: tasks(4, 'a') }), config),
      planner.spawn(baseRequest({ tasks: tasks(4, 'b') }), config),
      planner.spawn(baseRequest({ tasks: tasks(4, 'c') }), config),
    ]);

    // Twelve children were requested across three calls that each pass the
    // per-call `maxTasks` check; only three may be alive at once.
    expect(children.maxObserved).toBeLessThanOrEqual(3);
    const outcomes = results.flatMap((result) => result.outcomes);
    expect(outcomes).toHaveLength(12);
    expect(outcomes.filter((outcome) => outcome.error)).toEqual([]);
  });

  it('refuses a child as a per-child error when no slot frees before the timeout', async () => {
    const discovery = new FakeAgentDiscovery();
    discovery.agents.set('worker', agentConfig('worker'));
    const events: string[] = [];
    const gate = new AdmissionGate({ countLiveRuns: () => 2, wait: async () => {}, now: () => 0 });
    const planner = new TestableSpawnPlanner(
      discovery,
      undefined,
      undefined,
      (event) => events.push(event),
      undefined,
      gate,
    );

    const result = await planner.spawn(baseRequest({ single: { agent: 'worker', task: 'work' } }), {
      parallel: { maxLiveRuns: 2, admissionTimeoutMs: 0 },
    });

    expect(result.outcomes[0]?.error).toMatch(/No child slot became available/);
    expect(planner.child.calls).toHaveLength(0);
    expect(events).toContain('po_team.admission_wait');
  });
});

describe('persisted session forks', () => {
  it('captures the tool-safe leaf and leaves the parent file unchanged', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-team-real-fork-'));
    temporaryDirectories.push(directory);
    const parent = SessionManager.create(directory, directory);
    const userId = parent.appendMessage({ role: 'user', content: 'unique-parent-marker', timestamp: 1 });
    const assistantId = parent.appendMessage({
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'call-1', name: 'subagent', arguments: {} }],
      api: 'test',
      provider: 'test',
      model: 'test',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'toolUse',
      timestamp: 2,
    });
    const parentSessionFile = parent.getSessionFile()!;
    const before = fs.readFileSync(parentSessionFile);

    const toolCapture = await captureSessionForkSource(parent, 'tool', nodeDiscoveryIo());
    const settledCapture = await captureSessionForkSource(parent, 'settled', nodeDiscoveryIo());
    if (!toolCapture.ok || !settledCapture.ok) throw new Error('Expected both captures to succeed.');
    const toolSource = toolCapture.source;
    const settledSource = settledCapture.source;
    expect(toolSource).toEqual({ sessionFile: parentSessionFile, leafId: userId });
    expect(settledSource).toEqual({ sessionFile: parentSessionFile, leafId: assistantId });
    expect(fs.readFileSync(parentSessionFile)).toEqual(before);
  });
});

describe('native and external runtime dispatch', () => {
  function setup(runtime?: string, childFailure?: Error) {
    const discovery = new FakeAgentDiscovery();
    const child = new FakeChildSessionService();
    child.failure = childFailure;
    discovery.agents.set('worker', agentConfig('worker', { runtime: runtime ?? 'pi' }));
    const provider: PoChildSessionServiceProvider = { get: () => child };
    const identities: Array<Parameters<NativeRunCoordinatorContract['start']>[2]> = [];
    const native: NativeRunCoordinatorContract = {
      start: (_sessionId, request, identity) => {
        identities.push(identity);
        return child.start(request);
      },
      restore: async () => {
        throw new Error('Spawn planning never restores runs.');
      },
      get: () => undefined,
      status: () => undefined,
      steer: async () => undefined,
      stop: async () => undefined,
      close: async () => undefined,
    };
    const planner = new TestableSpawnPlanner(
      discovery,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      provider,
      native,
    );
    return { planner, child, identities };
  }

  it('stamps who gave each task and snapshots the definition it launched', async () => {
    const { planner, child, identities } = setup();
    await planner.spawn(baseRequest({ single: { agent: 'worker', task: 'from a tool' } }), {});
    await planner.spawn(
      baseRequest({ single: { agent: 'worker', task: 'from the tab' }, sender: { kind: 'human', name: 'You' } }),
      {},
    );

    // Every launcher but the browser API is a tool of the main agent.
    expect(child.calls[0]?.sender).toEqual({ kind: 'agent', id: 'main', name: 'Main agent' });
    expect(child.calls[1]?.sender).toEqual({ kind: 'human', name: 'You' });
    expect(identities[0]).toMatchObject({
      agentDescription: 'test agent worker',
      agentFilePath: '/agents/worker.md',
    });
  });

  it('uses the injected child service for omitted and explicit Pi runtimes', async () => {
    for (const runtime of [undefined, 'pi']) {
      const { planner, child } = setup(runtime);
      const result = await planner.spawn(
        baseRequest({
          single: { agent: 'worker', task: 'inspect' },
          sessionScope: { rootSessionId: 'parent', scopeKey: 'scope' },
        }),
        {},
      );
      expect(result.outcomes[0]).toMatchObject({ runId: 'run-0' });
      expect(child.calls[0]).toMatchObject({
        parentSessionId: 'parent',
        scope: { rootSessionId: 'parent', scopeKey: 'scope' },
      });
    }
  });

  it('passes the captured parent branch directly to a native fork child', async () => {
    const { planner, child } = setup();
    const parentForkSource: PoChildSessionForkSource = { kind: 'fork', entryId: 'tool-safe-leaf' };
    const result = await planner.spawn(
      baseRequest({
        single: { agent: 'worker', task: 'inspect', context: 'fork' },
        parentSessionId: 'parent',
        parentForkSource,
      }),
      {},
    );

    expect(result.outcomes[0]).toMatchObject({ runId: 'run-0' });
    expect(child.calls[0]?.source).toEqual(parentForkSource);
  });

  it.each(['claude', 'codex', 'antigravity', 'custom'])(
    'refuses explicit %s runtime without native fallback',
    async (runtime) => {
      const { planner, child } = setup(runtime);
      await expect(planner.spawn(baseRequest({ single: { agent: 'worker', task: 'inspect' } }), {})).rejects.toThrow(
        /retired/,
      );
      expect(child.calls).toEqual([]);
    },
  );

  it('marks silent native runs for silent delivery but excludes only reviews from the roster', async () => {
    const native = setup();
    await native.planner.spawn(baseRequest({ single: { agent: 'worker', task: 'inspect' }, silent: true }), {});
    expect(native.identities[0]).toMatchObject({ delivery: 'silent' });
    expect(native.identities[0]).not.toHaveProperty('purpose');
    await native.planner.spawn(
      baseRequest({ single: { agent: 'worker', task: 'inspect' }, silent: true, purpose: 'background-review' }),
      {},
    );
    expect(native.planner.createNativeChildIntercom).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ runId: 'run-0' }),
    );
    expect(native.identities[1]).toMatchObject({ purpose: 'background-review' });
    expect(native.identities[0]).not.toHaveProperty('awaited');
  });
  it('carries the Team task beside the run so completion and resume can name it', async () => {
    const native = setup();
    await native.planner.spawn(
      baseRequest({ single: { agent: 'worker', task: 'inspect', teamTask: { id: '7', subject: 'Fix lint' } } }),
      {},
    );
    expect(native.identities[0]).toMatchObject({ delivery: 'silent', teamTask: { id: '7', subject: 'Fix lint' } });
  });
  it('does not fall back when the native child service fails', async () => {
    const { planner, child } = setup(undefined, new Error('native failed'));
    const result = await planner.spawn(baseRequest({ single: { agent: 'worker', task: 'inspect' } }), {});
    expect(result.outcomes[0]?.error).toBe('native failed');
    expect(child.calls).toHaveLength(1);
  });

  it('does not fall back to native for a retired external runtime', async () => {
    const { planner, child } = setup('claude');
    await expect(planner.spawn(baseRequest({ single: { agent: 'worker', task: 'inspect' } }), {})).rejects.toThrow(
      /retired/,
    );
    expect(child.calls).toEqual([]);
  });
});
