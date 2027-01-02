import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { bindGenerationContext } from '../../../../../src/server/generationGate';

bindGenerationContext(createNodePlatform().asyncContext);

import type { EntryId } from '@agimon-ai/po-agent';
import * as tokenCount from '@agimon-ai/po-agent/tokenCount';
import { RELOADING } from '@agimon-ai/po-contract';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { sanitizeTelemetryAttributes } from '@agimon-ai/po-logsink/telemetry/core';
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Effect } from 'effect';
import { Type } from 'typebox';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PO_APPROVAL_CONTRACT } from '../../../../../src/exports/approval';
import {
  awaitsCompletion,
  BACKGROUND_RUNNER_DEADLINE_MS,
  holdsSettledSession,
  holdsSettledSessionAfterRunnerDeadline,
  PO_BACKGROUND_WORK_CHANGED_EVENT,
  PO_BACKGROUND_WORK_CONTRACT,
  type PoBackgroundWorkService,
  type PoBackgroundWorkSnapshot,
} from '../../../../../src/exports/backgroundWork';
import { PO_CODEMODE_CATALOG_CONTRACT } from '../../../../../src/exports/codemode';
import { PO_CONTEXT_CONTRIBUTIONS_CONTRACT } from '../../../../../src/exports/contextContributions';
import {
  PoHeadlessHost,
  PoHeadlessStartupReadinessError,
  toPoHeadlessToolResult,
  type PoHeadlessCommand,
  type PoHeadlessSession,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessTool,
} from '../../../../../src/exports/headless';
import {
  PO_APPROVAL_WAIT_CONTRACT,
  PO_TASK_WAIT_CONTRACT,
  PO_FEEDBACK_WAIT_CONTRACT,
} from '../../../../../src/exports/hubChannel';
import type { PoMcpPluginContext } from '../../../../../src/exports/mcpFacet';
import { PO_MCP_STATUS_CONTRACT } from '../../../../../src/exports/mcpStatus';
import { PO_NOTIFICATION_ENTRY_TYPE } from '../../../../../src/exports/notification';
import { PO_PROMPT_ADMISSION_CONTRACT } from '../../../../../src/exports/promptAdmission';
import { type PoServerBundleEntry } from '../../../../../src/exports/serverPlugin';
import {
  type CodexBackendService,
  PO_CODEX_BACKEND_CONTRACT,
  PO_CODEX_CONNECTOR_SCOPES,
} from '../../../../../src/exports/sharedModels';
import {
  PO_WORKFLOW_CONTEXT_CONTRACT,
  type PoWorkflowContextService,
  type PoWorkflowExpectedIdentity,
} from '../../../../../src/exports/workflow';
import { PO_AGENT_MODEL_ENTRY_TYPE } from '../../../../../src/schemas/agentModel';
import { PO_ASYNC_CONTEXT_CONTRACT } from '../../../../../src/schemas/hostServiceContracts';
import { PO_HUMAN_IDENTITY_CONTRACT } from '../../../../../src/schemas/humanIdentity';
import type { HeadlessPiExtensionsInput, PiExtensionHost } from '../../../../../src/schemas/piExtensionSupport';
import * as directHarnessRuntime from '../../../../../src/server/directHarnessRuntime';
import { generationContext, makeGenerationGate } from '../../../../../src/server/generationGate';
import { createHeadlessHub } from '../../../../../src/server/headlessHub';
import { createHubPermits } from '../../../../../src/server/headlessHubPermits';
import { PoServerScope } from '../../../../../src/server/serverScope';
import { bindVoiceAdmissionAuthority } from '../../../../../src/server/voiceAdmissionAuthority';
import * as contextDetail from '../../../../../src/services/contextDetail';
import { readContextDetail, writeContextDetail } from '../../../../../src/services/contextDetailStore';
import * as contextProjection from '../../../../../src/services/contextProjection';
import { createResumeSnapshots } from '../../../../../src/services/durableResumeSnapshots';
import { createNodeModelDependencies } from '../../../../../src/services/nodeModelDependencies';
import { resolveChildAgentSpec } from '../../../../../src/systems/child/adapters/agentSpec';
import * as childService from '../../../../../src/systems/child/adapters/headlessChildSessionService';
import { createHeadlessCompositionPublisher } from '../../../../../src/systems/main/adapters/headlessSessionComposition';
import {
  createHeadlessSessionHost,
  systemPromptSectionKeys,
} from '../../../../../src/systems/main/adapters/headlessSessionHost';
import { headlessPlugin, scopePlugin } from '../../../../support/effectPlugin';

const model: Model<Api> = {
  id: 'test-model',
  name: 'Test model',
  provider: 'test-provider',
  api: 'test-api',
  baseUrl: 'http://localhost',
  reasoning: false,
  input: ['text'],
  contextWindow: 65_536,
  maxTokens: 128,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

const cleanup: Array<() => Promise<void> | void> = [];

/** Installs a session package owned by `owner` whose root runs `apply` with that package's headless host view. */
async function mountOwned(
  scope: PoServerScope,
  owner: PoServerBundleEntry,
  apply: Parameters<typeof headlessPlugin>[1],
): Promise<void> {
  await scope.install([{ declaration: owner, plugin: headlessPlugin(owner.packageName, apply) }]);
}

async function fixture(
  mcpPlugins: Parameters<typeof createHeadlessSessionHost>[0]['mcpPlugins'] = [],
  options: {
    candidates?: PoServerBundleEntry[];
    workspace?: PoServerScope;
    startupSignal?: AbortSignal;
    modes?: string[];
    inheritedSelection?: Parameters<typeof createHeadlessSessionHost>[0]['inheritedSelection'];
    streamSimple?: ModelRuntime['streamSimple'];
    realModelRuntime?: boolean;
    codexBackend?: CodexBackendService;
    registerModelProviders?: Parameters<typeof createHeadlessSessionHost>[0]['registerModelProviders'];
    allowedTools?: readonly string[];
    requireCodeMode?: boolean;
    initialFastMode?: boolean;
    piExtensionPaths?: string[];
    piHost?: (input: HeadlessPiExtensionsInput) => PiExtensionHost;
    onNotice?: (notice: string) => void;
    requestShutdown?: () => void;
    workflowContext?: PoWorkflowContextService;
    repoRoot?: string;
    resume?: boolean;
    sessionsRoot?: string;
    sessionId?: string;
    environment?: Record<string, string>;
    profile?: string;
    interaction?: Parameters<typeof createHeadlessSessionHost>[0]['interaction'];
    resolveSelection?: Parameters<typeof createHeadlessSessionHost>[0]['resolveSelection'];
    telemetry?: Parameters<typeof createHeadlessSessionHost>[0]['telemetry'];
  } = {},
): Promise<{
  host: Awaited<ReturnType<typeof createHeadlessSessionHost>>;
  platform: ReturnType<typeof createNodePlatform>;
  hostScope: PoServerScope;
  context: PoServerScope;
  session: PoHeadlessSession;
  runtime: Awaited<ReturnType<typeof createHeadlessSessionHost>>['runtime'];
}> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-headless-session-'));
  const agentDir = path.join(root, 'agent');
  const cwd = path.join(root, 'project');
  fs.mkdirSync(agentDir);
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(root, 'AGENTS.md'), 'outside repository');
  fs.writeFileSync(path.join(cwd, 'AGENTS.md'), 'inside repository');
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
  if (!options.realModelRuntime)
    vi.spyOn(ModelRuntime, 'create').mockResolvedValue({
      getAuth: vi.fn(),
      getModel: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
      getModels: () => [model],
      getAvailable: async () => [model],
      getAvailableSnapshot: () => [model],
      hasConfiguredAuth: (provider: string) => provider === model.provider,
      complete: vi.fn(),
      streamSimple: options.streamSimple,
      registerProvider: vi.fn(),
    } as unknown as ModelRuntime);
  const platform = createNodePlatform({ sessionsRoot: options.sessionsRoot ?? path.join(root, 'sessions') });
  const hostScope = await PoServerScope.open('host');
  await hostScope.bind(PO_ASYNC_CONTEXT_CONTRACT, platform.asyncContext);
  // The session's own scope root, as serveSessionApis opens it, so packages find the scope service.
  const scope = await PoServerScope.open('session', options.workspace ?? hostScope);
  const context = scope;
  const bridge = path.join(agentDir, 'cordis-host.mjs');
  if (options.piExtensionPaths) {
    const entry = pathToFileURL(path.resolve(import.meta.dirname, '../../../../../dist/extensionRunnerHost.mjs')).href;
    fs.writeFileSync(
      bridge,
      `import {installPoExtensionRunnerHost} from ${JSON.stringify(entry)};
export async function installBridge(pi) { await installPoExtensionRunnerHost(pi, {mode: 'composed'}); }
export default installBridge;`,
    );
  }
  if (options.piExtensionPaths) {
    fs.writeFileSync(
      path.join(agentDir, 'package.json'),
      JSON.stringify({
        name: 'session-test-bridge',
        pi: { extensions: [bridge, ...options.piExtensionPaths] },
      }),
    );
  }
  const host = await createHeadlessSessionHost({
    platform,
    cwd,
    repoRoot: options.repoRoot ?? cwd,
    sessionId: options.sessionId ?? 'headless-session-mapping',
    sessionName: 'Headless session mapping',
    ...(options.initialFastMode === undefined ? {} : { initialFastMode: options.initialFastMode }),
    ...(options.interaction === undefined ? {} : { interaction: options.interaction }),
    ...(options.workflowContext === undefined
      ? {}
      : {
          workflowContext: options.workflowContext,
          parentSessionId: options.workflowContext.run.ownerSessionId,
          sessionProvenance: 'workflow',
        }),
    ...(options.resume ? { resume: true } : {}),
    environment: options.environment ?? {},
    candidates: options.candidates ?? [],
    modelSettings: {
      default: `${model.provider}/${model.id}`,
      ...(options.piExtensionPaths ? { packages: [agentDir] } : {}),
    },
    mcpPlugins,
    piExtensions: options.piExtensionPaths !== undefined,
    ...(options.piHost || options.codexBackend
      ? {
          modelDependencies: async (input) => ({
            ...(await createNodeModelDependencies(input)),
            ...(options.piHost ? { piExtensions: options.piHost } : {}),
            ...(options.codexBackend ? { codexBackend: options.codexBackend } : {}),
          }),
        }
      : {}),
    onNotice: options.onNotice,
    startupSignal: options.startupSignal,
    registerModelProviders: options.registerModelProviders,
    ...(options.requestShutdown ? { requestShutdown: options.requestShutdown } : {}),
    selection: {
      preset: 'test',
      activeLayers: [],
      domains: [],
      ...(options.profile === undefined ? {} : { profile: options.profile }),
      state: { mode: options.modes ?? [] },
    },
    resolveSelection: options.resolveSelection,
    telemetry: options.telemetry,
    ...(options.inheritedSelection ? { inheritedSelection: options.inheritedSelection } : {}),
    requireCodeMode: options.requireCodeMode,
    ...(options.allowedTools ? { allowedTools: options.allowedTools } : {}),
  });
  await host.preparePackages(context);
  cleanup.push(async () => {
    await host.dispose();
    await scope.dispose();
    await hostScope.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    host,
    platform,
    hostScope,
    context,
    session: host.host!.context.session,
    runtime: host.runtime,
  };
}

afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('leaves leading absolute paths in prompts but rejects unknown command names', async () => {
  const { host, runtime } = await fixture();
  await host.activatePackages([]);
  await expect(runtime.dispatchCommand('/Users/example/workspace/packages/po, fix these packages')).resolves.toBe(
    false,
  );
  await expect(runtime.dispatchCommand('  /tmp/project')).resolves.toBe(false);
  await expect(runtime.dispatchCommand('/unknown /tmp/project')).rejects.toThrow('Unknown session command.');
});

describe('native session context broker', () => {
  it('gives each server session its own context contribution broker', async () => {
    const first = await fixture();
    const second = await fixture();
    const firstBroker = first.context.resolve(PO_CONTEXT_CONTRIBUTIONS_CONTRACT);
    const secondBroker = second.context.resolve(PO_CONTEXT_CONTRIBUTIONS_CONTRACT);
    expect(firstBroker).toBeDefined();
    expect(secondBroker).toBeDefined();
    expect(firstBroker!.generation).not.toBe(secondBroker!.generation);

    const registration = firstBroker!.register({
      source: '@test/tasks',
      id: 'active',
      label: 'Tasks',
      order: 0,
      snapshot: () => 'one open task',
    });
    expect(firstBroker!.snapshot().entries).toEqual([
      expect.objectContaining({ source: '@test/tasks', text: 'one open task' }),
    ]);
    expect(secondBroker!.snapshot().entries).toEqual([]);
    registration.dispose();
    expect(firstBroker!.snapshot().entries).toEqual([]);
  });
});

describe('consumer model providers', () => {
  it('makes a synthetic streamSimple provider available before launch model resolution', async () => {
    const streamSimple = vi.fn<ModelRuntime['streamSimple']>(() => createAssistantMessageEventStream());
    const registerModelProviders = vi.fn<
      NonNullable<Parameters<typeof createHeadlessSessionHost>[0]['registerModelProviders']>
    >(async (runtime) => {
      await Promise.resolve();
      runtime.registerProvider(model.provider, {
        api: model.api,
        apiKey: 'synthetic-key',
        baseUrl: model.baseUrl,
        models: [model],
        streamSimple,
      });
      expect(runtime.getModel(model.provider, model.id)).toMatchObject(model);
      expect(runtime.getAvailableSnapshot()).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: model.id, provider: model.provider })]),
      );
    });
    const current = await fixture([], { realModelRuntime: true, registerModelProviders });
    expect(registerModelProviders).toHaveBeenCalledOnce();
    const agent = await current.runtime.lane.agent((await import('@agimon-ai/po-contract/context')).BACKGROUND_CONTEXT);
    expect(agent.model).toMatchObject({ provider: model.provider, modelId: model.id });
    await current.host.activatePackages([]);
    expect(current.host.canDispatch()).toBe(true);
  });

  it('reports registration failure while allowing the local session to start', async () => {
    const onNotice = vi.fn();
    const current = await fixture([], {
      onNotice,
      registerModelProviders: async () => {
        throw new Error('overlay unavailable');
      },
    });
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('overlay unavailable'));
    await current.host.activatePackages([]);
    expect(current.host.canDispatch()).toBe(true);
  });

  it('reports registration failure before the session logger is available and without a notice callback', async () => {
    const warn = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const current = await fixture([], {
        registerModelProviders: async () => {
          throw new Error('overlay unavailable');
        },
      });
      expect(warn).toHaveBeenCalledWith(
        expect.any(String),
        'Consumer model providers failed to register: overlay unavailable',
      );
      await current.host.activatePackages([]);
      expect(current.host.canDispatch()).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('trusted workflow bootstrap', () => {
  const workflowContext: PoWorkflowContextService = {
    run: { runId: 'run-1', ownerSessionId: 'owner', runKey: 'build', registryWorkspace: 'repo' },
    job: 'build',
    step: 'compile',
    attempt: 1,
    config: { definition: { source: 'repo', key: 'build.yml' }, revision: 'r1', workflow: { jobs: {} } },
    jobEnvironment: { JOB: 'build' },
    stepEnvironment: { JOB: 'build', STEP: 'compile' },
    state: { readConfig: async () => undefined, readState: async () => undefined, subscribe: () => () => undefined },
  };

  it('publishes the context before a package mounts, without exposing it on another root', async () => {
    const current = await fixture([], { workflowContext });
    const mounted = vi.fn();
    await current.context.install([
      scopePlugin('@test/workflow-reader', (scope) => {
        mounted(scope.resolve(PO_WORKFLOW_CONTEXT_CONTRACT));
      }),
    ]);
    expect(mounted).toHaveBeenCalledWith(workflowContext);
    const foreign = await PoServerScope.open('session');
    expect(foreign.resolve(PO_WORKFLOW_CONTEXT_CONTRACT)).toBeUndefined();
    await foreign.dispose();
  });

  it.each([
    { parentSessionId: 'foreign', sessionProvenance: 'workflow' },
    { parentSessionId: 'owner', sessionProvenance: 'ordinary' },
  ])('rejects an invalid context owner before starting the host: %j', async (identity) => {
    await expect(
      createHeadlessSessionHost({
        platform: createNodePlatform({ homeDirectory: '/unused', temporaryDirectory: '/unused' }),
        cwd: '/unused',
        repoRoot: '/unused',
        sessionId: 'step',
        sessionName: 'Step',
        environment: {},
        candidates: [],
        selection: { preset: 'test', activeLayers: [], domains: [], state: {} },
        workflowContext,
        ...identity,
      }),
    ).rejects.toThrow('Workflow context requires a step session owned by its workflow session');
  });

  it('refuses to resume a step session without a fresh workflow context', async () => {
    await expect(
      createHeadlessSessionHost({
        platform: createNodePlatform({ homeDirectory: '/unused', temporaryDirectory: '/unused' }),
        cwd: '/unused',
        repoRoot: '/unused',
        sessionId: 'step',
        sessionName: 'Step',
        environment: {},
        candidates: [],
        selection: { preset: 'test', activeLayers: [], domains: [], state: {} },
        parentSessionId: 'owner',
        sessionProvenance: 'workflow',
        resume: true,
      }),
    ).rejects.toThrow('Workflow step sessions cannot be resumed without their creation-only workflow context.');
  });

  it('lets a step session its owner hands a fresh workflow context reach its journal on resume', async () => {
    // Past both guards, the only refusal left is the journal itself: this fixture never created one.
    await expect(fixture([], { workflowContext, resume: true })).rejects.toThrow('SQLite session not found');
  });

  it('reads the workflow instructions file in place of the discovered AGENTS.md files', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-workflow-instructions-'));
    cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const instructions = path.join(directory, 'AGENTS.md');
    fs.writeFileSync(instructions, 'workflow rules');
    const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
    const current = await fixture([], { workflowContext: { ...workflowContext, instructions } });
    await current.host.activatePackages([]);
    const sections = await (createRuntime.mock.calls.at(-1)![0].systemPrompt as () => Promise<object>)();
    const text = Object.values(sections).join('\n\n');
    expect(text).toContain(`<project_instructions path="${instructions}">\nworkflow rules`);
    expect(text).not.toContain('inside repository');
  });

  it('re-reads discovered AGENTS.md on refreshProjectContext, and keeps workflow instructions pinned', async () => {
    const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
    const current = await fixture();
    await current.host.activatePackages([]);
    const sections = createRuntime.mock.calls.at(-1)![0].systemPrompt as () => Promise<object>;
    const text = async () => Object.values(await sections()).join('\n\n');
    const agents = /<project_instructions path="([^"]+)">\ninside repository/u.exec(await text())![1]!;
    fs.writeFileSync(agents, 'edited rules');
    // The in-flight copy stays until the boundary refresh.
    expect(await text()).toContain('inside repository');
    await current.host.refreshProjectContext?.();
    expect(await text()).toContain(`<project_instructions path="${agents}">\nedited rules`);
    expect(await text()).not.toContain('inside repository');

    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-workflow-pinned-'));
    cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const instructions = path.join(directory, 'AGENTS.md');
    fs.writeFileSync(instructions, 'workflow rules');
    const step = await fixture([], { workflowContext: { ...workflowContext, instructions } });
    await step.host.activatePackages([]);
    const stepSections = createRuntime.mock.calls.at(-1)![0].systemPrompt as () => Promise<object>;
    await step.host.refreshProjectContext?.();
    expect(Object.values(await stepSections()).join('\n\n')).toContain('workflow rules');
  });

  it('swaps the repository AGENTS.md for ASSISTANTS.md while the session is an assistant', async () => {
    const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
    let context: PoMcpPluginContext | undefined;
    const current = await fixture([
      {
        declaration: {
          packageName: 'test',
          entry: './mcp.mjs',
          module: './mcp.mjs',
          sha256: '0'.repeat(64),
          owners: [{ preset: 'test', layer: 'default' }],
        },
        plugin: { name: 'test', session: (value) => ((context = value), {}) },
      },
    ]);
    await current.host.activatePackages([]);
    const sections = createRuntime.mock.calls.at(-1)![0].systemPrompt as () => Promise<object>;
    const text = async () => Object.values(await sections()).join('\n\n');
    const file = path.join(current.host.host!.context.repoRoot, 'ASSISTANTS.md');

    // An assistant in a repository without the file keeps AGENTS.md.
    await current.runtime.setAssistant({ bot: {}, expectedRevision: 0 });
    expect(await text()).toContain('inside repository');

    fs.writeFileSync(file, 'assistant rules');
    await current.host.refreshProjectContext?.();
    expect(await text()).toContain(`<project_instructions path="${file}">\nassistant rules`);
    expect(await text()).not.toContain('inside repository');
    expect(await text()).toContain('outside repository');
    expect(context!.loadContext().instructions).toEqual([{ path: 'ASSISTANTS.md', content: 'assistant rules' }]);

    await current.runtime.setAssistant({ bot: null, expectedRevision: 1 });
    expect(await text()).toContain('inside repository');
    expect(await text()).not.toContain('assistant rules');
    expect(context!.loadContext().instructions).toEqual([{ path: 'AGENTS.md', content: 'inside repository' }]);
  });

  it('refuses an ASSISTANTS.md that links outside the repository and keeps AGENTS.md', async () => {
    const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
    const current = await fixture();
    await current.host.activatePackages([]);
    const sections = createRuntime.mock.calls.at(-1)![0].systemPrompt as () => Promise<object>;
    const { repoRoot } = current.host.host!.context;
    fs.writeFileSync(path.join(path.dirname(repoRoot), 'private.md'), 'private text');
    fs.symlinkSync('../private.md', path.join(repoRoot, 'ASSISTANTS.md'));
    await current.runtime.setAssistant({ bot: {}, expectedRevision: 0 });
    await current.host.refreshProjectContext?.();
    const text = Object.values(await sections()).join('\n\n');
    expect(text).toContain('inside repository');
    expect(text).not.toContain('private text');
  });

  it('fails the step session when its workflow instructions file is missing', async () => {
    const instructions = path.join(os.tmpdir(), 'po-missing-workflow-instructions', 'AGENTS.md');
    await expect(fixture([], { workflowContext: { ...workflowContext, instructions } })).rejects.toThrow(
      `Workflow instructions ${instructions} could not be read`,
    );
  });

  describe('strict expected identity', () => {
    const none: PoWorkflowExpectedIdentity = { kind: 'none' };
    const alice: PoWorkflowExpectedIdentity = {
      kind: 'profile',
      scope: { workspaceId: 'ws', product: 'po' },
      definitionRevision: 'r1',
      roles: ['writer'],
      ref: 'profile:alice',
      profile: 'alice',
      contentDigest: 'a'.repeat(64),
      policyDigest: 'b'.repeat(64),
      provider: { provider: 'mail', organizationId: 'org', mailboxId: 'box', credentialRef: 'cred' },
    } as PoWorkflowExpectedIdentity;

    async function strict(identity: PoWorkflowExpectedIdentity, profile?: string) {
      const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
      const current = await fixture([], { workflowContext: { ...workflowContext, identity }, profile });
      await current.host.activatePackages([]);
      const options = createRuntime.mock.calls.at(-1)![0];
      return { current, prompt: options.systemPrompt as () => Promise<string>, guard: options.guardModelRequest! };
    }

    it('fails closed before any model call when po-profile admission is unavailable', async () => {
      const { prompt, guard } = await strict(none);
      await expect(prompt()).resolves.toBe('');
      expect(guard).toThrow('po-profile');
    });

    it('asks the po-profile admission capability for the expected identity after startup hooks', async () => {
      const assertReady = vi.fn(async () => undefined);
      const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
      const current = await fixture([], { workflowContext: { ...workflowContext, identity: alice }, profile: 'alice' });
      await current.context.bind(PO_PROMPT_ADMISSION_CONTRACT, { assertReady });
      await current.host.activatePackages([]);
      const options = createRuntime.mock.calls.at(-1)![0];
      expect(await (options.systemPrompt as () => Promise<string>)()).not.toBe('');
      expect(assertReady).toHaveBeenCalledWith(alice);
      expect(() => options.guardModelRequest!()).not.toThrow();
    });

    it('fails closed when the admission capability rejects the identity', async () => {
      const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
      const current = await fixture([], { workflowContext: { ...workflowContext, identity: none } });
      await current.context.bind(PO_PROMPT_ADMISSION_CONTRACT, {
        assertReady: async () => {
          throw new Error('identity mismatch');
        },
      });
      await current.host.activatePackages([]);
      const options = createRuntime.mock.calls.at(-1)![0];
      await expect((options.systemPrompt as () => Promise<string>)()).resolves.toBe('');
      expect(() => options.guardModelRequest!()).toThrow('identity mismatch');
    });

    it('does not require the capability for a context without an expected identity', async () => {
      const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
      const current = await fixture([], { workflowContext });
      await current.host.activatePackages([]);
      const options = createRuntime.mock.calls.at(-1)![0];
      expect(await (options.systemPrompt as () => Promise<string>)()).not.toBe('');
    });

    it('rejects Help activation after startup', async () => {
      const { current } = await strict(none);
      await expect(
        current.host.host!.changeSelection({ axis: 'state', key: 'mode', values: ['help'] }),
      ).rejects.toThrow('Help');
    });

    it('rejects a profile selection when no profile is expected', async () => {
      const { current } = await strict(none);
      await expect(current.host.host!.changeSelection({ axis: 'profile', profile: 'bob' })).rejects.toThrow('profile');
    });

    it('rejects a different profile than the expected one but accepts the expected one', async () => {
      const { current } = await strict(alice, 'alice');
      await expect(current.host.host!.changeSelection({ axis: 'profile', profile: 'bob' })).rejects.toThrow('profile');
      await expect(current.host.host!.changeSelection({ axis: 'profile', profile: undefined })).rejects.toThrow(
        'profile',
      );
      await expect(current.host.host!.changeSelection({ axis: 'profile', profile: 'alice' })).resolves.toBeUndefined();
    });

    it('rejects Help in the initial selection', async () => {
      const current = await fixture([], { workflowContext: { ...workflowContext, identity: none }, modes: ['help'] });
      await expect(current.host.activatePackages([])).rejects.toThrow('Help');
    });

    it('rejects resuming workflow-step provenance after its creation-only context is lost', async () => {
      await expect(
        createHeadlessSessionHost({
          platform: createNodePlatform({ homeDirectory: '/unused', temporaryDirectory: '/unused' }),
          cwd: '/unused',
          repoRoot: '/unused',
          sessionId: 'step',
          sessionName: 'Step',
          environment: {},
          candidates: [],
          selection: { preset: 'test', activeLayers: [], domains: [], state: {} },
          sessionProvenance: 'workflow',
          resume: true,
        }),
      ).rejects.toThrow('Workflow step sessions cannot be resumed');
    });
  });
});

describe('context detail lifetime', () => {
  it.each([undefined, 'released', 'host_shutdown'] as const)(
    'publishes close reason %s before interrupting and keeps the first close intent',
    async (reason) => {
      const current = await fixture();
      const session = current.host.host!.context.session;
      expect(session.closeReason).toBeUndefined();
      const interrupt = vi.spyOn(current.runtime, 'interrupt').mockImplementation(async () => {
        expect(session.closeReason).toBe(reason);
      });
      const closing = current.host.dispose(reason === undefined ? undefined : { reason });
      expect(session.closeReason).toBe(reason);
      expect(current.host.dispose({ reason: 'released' })).toBe(closing);
      await closing;
      expect(interrupt).toHaveBeenCalledOnce();
      expect(session.closeReason).toBe(reason);
    },
  );

  it('disposes the session when a package asks it to shut down', async () => {
    const current = await fixture();
    const interrupt = vi.spyOn(current.runtime, 'interrupt');
    current.host.host!.context.shutdown();
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalledOnce());
  });

  it('calls the host shutdown override in place of disposing the session', async () => {
    const requestShutdown = vi.fn();
    const current = await fixture([], { requestShutdown });
    const interrupt = vi.spyOn(current.runtime, 'interrupt');
    current.host.host!.context.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(requestShutdown).toHaveBeenCalledOnce();
    expect(interrupt).not.toHaveBeenCalled();
    expect(current.host.host!.context.session.closeReason).toBeUndefined();
  });

  it('removes published context detail even when shutdown fails', async () => {
    const current = await fixture();
    writeContextDetail(createNodePlatform(), current.runtime.sessionId, 1, [], {});
    expect(readContextDetail(createNodePlatform(), current.runtime.sessionId, {})).toBeDefined();
    vi.spyOn(current.runtime, 'interrupt').mockRejectedValueOnce(new Error('interrupt unavailable'));
    await expect(current.host.dispose()).rejects.toThrow('Headless session shutdown failed');
    expect(readContextDetail(createNodePlatform(), current.runtime.sessionId, {})).toBeUndefined();
    // The failed close is intentionally memoized. Finish the fixture's remaining cleanup manually.
    const closeFixture = cleanup.pop()!;
    vi.spyOn(current.host, 'dispose').mockResolvedValue();
    await closeFixture();
  });

  it('stops preparing turns while interruption drains but still dispatches session shutdown', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: 'inventory',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: false,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
    const current = await fixture([], { candidates: [candidate] });
    const read = vi.fn(() => 'context');
    const start = vi.fn(() => undefined);
    const shutdown = vi.fn(() => undefined);
    await mountOwned(current.context, candidate, (host) => {
      host.registerResource({ name: 'context', kind: 'context', read });
      host.registerHook({ event: 'before_agent_start', handle: start });
      host.registerHook({ event: 'session_shutdown', handle: shutdown });
    });
    await current.host.activatePackages([candidate.packageName]);
    const options = createRuntime.mock.calls.at(-1)![0];
    const prepare = options.systemPrompt as () => Promise<unknown>;
    await prepare();
    expect(start).toHaveBeenCalledOnce();
    read.mockClear();
    start.mockClear();
    vi.spyOn(current.runtime, 'interrupt').mockImplementation(async () => {
      await prepare();
      expect(() => options.guardModelRequest!()).toThrow('not ready');
    });
    await current.host.dispose({ reason: 'host_shutdown' });
    expect(read).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(shutdown).toHaveBeenCalledOnce();
  });

  it.each([false, true])('guards prompt preparation against effective changes: %s', async (change) => {
    const candidate: PoServerBundleEntry = {
      packageName: '@agimon-ai/po-file-edit',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: false,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await fixture([], { candidates: [candidate] });
    const host = current.host.host!;
    const start = vi.fn(async () => {
      await host.select(change ? { state: { mode: ['plan'] } } : {});
    });
    await mountOwned(current.context, candidate, (owner) => {
      owner.registerHook({ event: 'before_agent_start', handle: start });
    });
    await current.host.activatePackages([candidate.packageName]);
    const result = host.dispatchHook('before_agent_start', { systemPrompt: '' });
    if (change) await expect(result).rejects.toThrow('Selection changed while preparing');
    else await expect(result).resolves.toBeDefined();
    expect(start).toHaveBeenCalledOnce();
    await current.host.dispose({ reason: 'host_shutdown' });
  });

  it('finishes tool notifications after the publishing request returns', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@agimon-ai/po-file-edit',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: false,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const onNotice = vi.fn();
    const current = await fixture([], { candidates: [candidate], onNotice });
    const observer = makeGenerationGate();
    const observed = vi.fn(() => undefined);
    await mountOwned(current.context, candidate, (host) => {
      host.registerHook({ event: 'tool_execution_end', handle: async () => {} });
      host.registerHook({
        event: 'tool_execution_end',
        handle: () => observer.request(candidate.packageName, observed),
      });
    });
    await current.host.activatePackages([candidate.packageName]);
    const lease = makeGenerationGate().admitRequest()!;
    const delivery = lease.run(() => current.host.host!.dispatchHook('tool_execution_end', {}));
    lease.release();
    await delivery;
    expect(observed).toHaveBeenCalledOnce();
    expect(onNotice).not.toHaveBeenCalledWith(expect.stringContaining('Headless hook failed'));
    expect(observer.active).toBe(0);
  });

  it('names the slow step when a session takes long to stop', async () => {
    const recordEvent = vi.fn();
    const current = await fixture([], { telemetry: { recordEvent } as never });
    vi.spyOn(current.runtime, 'interrupt').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    await current.host.dispose({ reason: 'released' });
    await vi.waitFor(() =>
      expect(recordEvent).toHaveBeenCalledWith(
        'po_server.session_shutdown_step',
        expect.objectContaining({ phase: 'interrupt', outcome: 'success', duration_ms: expect.any(Number) }),
      ),
    );
  });

  it('owns session_shutdown hooks after the request initiating disposal returns', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@agimon-ai/po-log',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: false,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const onNotice = vi.fn();
    const current = await fixture([], { candidates: [candidate], onNotice });
    const log = makeGenerationGate();
    const shutdown = vi.fn(() => undefined);
    await mountOwned(current.context, candidate, (host) => {
      host.registerHook({ event: 'session_shutdown', handle: () => log.request(candidate.packageName, shutdown) });
    });
    await current.host.activatePackages([candidate.packageName]);
    const lease = makeGenerationGate().admitRequest()!;
    const closing = lease.run(() => current.host.dispose({ reason: 'released' }));
    lease.release();
    await closing;
    expect(onNotice).not.toHaveBeenCalledWith(expect.stringContaining('Headless hook failed'));
    expect(shutdown).toHaveBeenCalledOnce();
  });

  it('owns the automatic resource flush after the publishing request returns', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: 'inventory',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: false,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const onNotice = vi.fn();
    const current = await fixture([], { candidates: [candidate], onNotice });
    let owner!: PoHeadlessHostService;
    const provider = makeGenerationGate();
    const read = vi.fn(() => 'inventory');
    await mountOwned(current.context, candidate, (host) => {
      owner = host;
      host.registerResource({ name: 'inventory', kind: 'context', read: () => provider.request('inventory', read) });
    });
    await current.host.activatePackages([candidate.packageName]);
    read.mockClear();
    makeGenerationGate().request('publisher', () => {
      owner.registerResource({ name: 'late', kind: 'context', read: () => 'late' });
    });
    await current.host.host!.settled();
    expect(onNotice).not.toHaveBeenCalledWith(expect.stringContaining('Could not read headless resource'));
    expect(read).toHaveBeenCalled();
  });

  it('owns watched reloads across live resource and hook generations', async () => {
    const { withWatcherPermit } = createHubPermits();
    const names = ['inventory', 'template'];
    const candidates = names.map<PoServerBundleEntry>((packageName) => ({
      packageName,
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: false,
      owners: [{ preset: 'test', layer: 'default' }],
    }));
    const current = await fixture([], { candidates });
    const hooks = vi.fn();
    const gates = candidates.map(() => makeGenerationGate());
    for (const [index, candidate] of candidates.entries()) {
      const gate = gates[index]!;
      const name = candidate.packageName;
      await mountOwned(current.context, candidate, (host) => {
        host.registerResource({ name, kind: 'context', read: () => gate.request(name, () => name) });
        host.registerHook({ event: 'before_agent_start', handle: () => gate.request(name, () => hooks(name)) });
      });
    }
    await current.host.activatePackages(names);
    const host = current.host.host!;
    const lease = makeGenerationGate().admitRequest()!;
    const reload = lease.run(() =>
      withWatcherPermit(async () => {
        await current.host.reloadPackages!(candidates, names);
        const resources = await host.readResources();
        await host.dispatchHook('before_agent_start', { systemPrompt: '' });
        return resources.map(({ text }) => text);
      }),
    );
    const stale = lease.run(async () => {
      await Promise.resolve();
      return withWatcherPermit(async () => 'stale');
    });
    lease.release();
    await expect(stale).rejects.toThrow('no longer active');
    expect.soft(await reload).toEqual(expect.arrayContaining(names));
    for (const name of names) expect.soft(hooks).toHaveBeenCalledWith(name);
    await gates[0]!.drain(0);
    await expect(withWatcherPermit(async () => gates[0]!.request('inventory', () => 'closed'))).rejects.toMatchObject({
      code: RELOADING,
    });
  });

  it('reserves creation slots for interactive wake and create ahead of automatic recovery and supports promotion', async () => {
    const snapshots = new Map<string, { attemptId: number; trigger: 'wake' | 'create' | 'boot' | 'retry' }>();
    const lifecycle = {
      snapshot: (id: string) => snapshots.get(id),
    } as never;
    const { disposal, promote, withCreationPermit } = createHubPermits(lifecycle);
    const makeAttempt = (sessionId: string, id: number, trigger: 'wake' | 'create' | 'boot' | 'retry') => {
      snapshots.set(sessionId, { attemptId: id, trigger });
      return { id, sessionId, signal: new AbortController().signal };
    };
    const gate = () => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    };

    const autoHold1 = gate();
    const autoHold2 = gate();
    const createHold1 = gate();
    const createHold2 = gate();
    const started: string[] = [];

    const run = (
      sessionId: string,
      id: number,
      trigger: 'wake' | 'create' | 'boot' | 'retry',
      hold?: ReturnType<typeof gate>,
    ) => {
      const attempt = makeAttempt(sessionId, id, trigger);
      return withCreationPermit(attempt, 'ws', undefined, attempt.signal, async () => {
        started.push(sessionId);
        if (hold) await hold.promise;
      });
    };

    const jobs = [
      run('boot-1', 1, 'boot', autoHold1),
      run('retry-1', 2, 'retry', autoHold2),
      // Third automatic job must wait even though 2 creation slots are still free.
      run('boot-2', 3, 'boot'),
    ];
    await vi.waitFor(() => expect(started).toEqual(['boot-1', 'retry-1']));

    // Interactive create and wake immediately take the 2 reserved slots.
    jobs.push(run('create-1', 4, 'create', createHold1));
    jobs.push(run('create-2', 5, 'create', createHold2));
    await vi.waitFor(() => expect(started).toEqual(['boot-1', 'retry-1', 'create-1', 'create-2']));

    // Enqueue a create and an automatic job, then a wake and a promoted automatic job.
    jobs.push(run('create-queued', 6, 'create'));
    jobs.push(run('boot-promote', 7, 'boot'));
    jobs.push(run('wake-1', 8, 'wake'));
    expect(promote('boot-promote')).toBe(true);
    expect(promote('missing')).toBe(false);

    createHold1.release();
    createHold2.release();
    await vi.waitFor(() => expect(started).toContain('wake-1'));
    expect(started.indexOf('wake-1')).toBeLessThan(started.indexOf('create-queued'));
    expect(started.indexOf('boot-promote')).toBeLessThan(started.indexOf('create-queued'));

    autoHold1.release();
    autoHold2.release();
    await Promise.all(jobs);
    expect(started).toHaveLength(8);
    disposal.abort();
  });

  it('admits recovery behind a wake burst without taking priority over interactive requests', async () => {
    const { withCreationPermit } = createHubPermits({
      snapshot: (id: string) => ({ attemptId: 1, trigger: id === 'recovery' ? 'retry' : 'wake' }),
    } as never);
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: string[] = [];
    const submit = (sessionId: string) => {
      const signal = new AbortController().signal;
      return withCreationPermit({ id: 1, sessionId, signal }, 'ws', undefined, signal, async () => {
        started.push(sessionId);
        await hold;
      });
    };
    const jobs = Array.from({ length: 75 }, (_, i) => submit('wake-' + i));
    jobs.push(submit('recovery'));
    release();
    await Promise.all(jobs);
    expect(started.at(-1)).toBe('recovery');
  });

  it('reserves interactive wait-queue capacity against automatic floods and cleans up aborted waiters', async () => {
    const snapshots = new Map<string, { attemptId: number; trigger: 'wake' | 'create' | 'boot' | 'retry' }>();
    const lifecycle = {
      snapshot: (id: string) => snapshots.get(id),
    } as never;
    const { disposal, withCreationPermit } = createHubPermits(lifecycle);
    const makeAttempt = (sessionId: string, id: number, trigger: 'wake' | 'create' | 'boot' | 'retry') => {
      snapshots.set(sessionId, { attemptId: id, trigger });
      return { id, sessionId, signal: new AbortController().signal };
    };
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: string[] = [];

    const autoJobs = Array.from({ length: 28 }, (_, i) => {
      const attempt = makeAttempt(`auto-${i}`, i + 1, i % 2 === 0 ? 'boot' : 'retry');
      return withCreationPermit(attempt, 'ws', undefined, attempt.signal, async () => {
        started.push(`auto-${i}`);
        await hold;
      });
    });

    await vi.waitFor(() => expect(started).toHaveLength(2));

    // 29th automatic job hits the reserved interactive headroom cap (36 - 8 = 28).
    const overflowAuto = makeAttempt('auto-overflow', 29, 'boot');
    await expect(
      withCreationPermit(overflowAuto, 'ws', undefined, overflowAuto.signal, async () => undefined),
    ).rejects.toThrow('queue is full');

    // Interactive wake still gets admitted into the reserved creation slots immediately.
    const wakeAttempt = makeAttempt('wake-priority', 30, 'wake');
    await withCreationPermit(wakeAttempt, 'ws', undefined, wakeAttempt.signal, async () => {
      started.push('wake-priority');
    });
    expect(started).toContain('wake-priority');

    // Dispose aborts queued automatic jobs; releasing active jobs finishes cleanly.
    disposal.abort(new Error('shutdown'));
    release();
    const settled = await Promise.allSettled(autoJobs);
    expect(settled.filter((entry) => entry.status === 'rejected')).toHaveLength(26);
    expect(settled.filter((entry) => entry.status === 'fulfilled')).toHaveLength(2);
  });

  it.each([false, true])('hands off completion before request release (reload: %s)', async (reload) => {
    const current = await fixture();
    await current.host.activatePackages([]);
    const lease = makeGenerationGate().admitRequest()!;
    const internal = vi.spyOn(current.runtime, 'submitInternalMessage');
    let resume!: () => void;
    const wait = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const job = lease.run(async () => {
      const complete = current.session.bindCompletion!();
      await wait;
      const message = { type: 'completion', text: 'Done' };
      await expect(current.session.admitMessage!(message, 'steer', 'stale')).rejects.toThrow('no longer active');
      expect(() => current.session.bindCompletion!()).toThrow('no longer active');
      await Promise.all([complete(message, 'wake'), complete(message, 'wake')]);
      await complete(message, 'wake');
    });
    lease.release();
    if (reload) await current.host.reloadPackages!([], []);
    resume();
    await job;
    expect(internal).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ customType: 'completion' }),
      'steer',
      'wake',
    );
  });

  it('uses the durable receipt when the sender loses its acknowledgment', async () => {
    const current = await fixture();
    await current.host.activatePackages([]);
    const submit = current.runtime.submitInternalMessage.bind(current.runtime);
    const internal = vi.spyOn(current.runtime, 'submitInternalMessage').mockImplementationOnce(async (...args) => {
      const receipt = await submit(...args);
      await receipt.admitted;
      throw new Error('lost acknowledgment');
    });
    await current.session.bindCompletion!()({ type: 'completion', text: 'Done' }, 'lost-ack');
    expect(internal).toHaveBeenCalledOnce();
  });

  it('retries the staged message after package reload without another producer call', async () => {
    const current = await fixture();
    await current.host.activatePackages([]);
    const blocked = vi.spyOn(current.runtime, 'submitInternalMessage').mockRejectedValue(new Error('unavailable'));
    await expect(
      current.session.bindCompletion!()({ type: 'completion', text: 'Done' }, 'reload-pending'),
    ).rejects.toThrow('unavailable');
    blocked.mockRestore();
    const internal = vi.spyOn(current.runtime, 'submitInternalMessage');
    await current.host.reloadPackages!([], []);
    await vi.waitFor(() =>
      expect(internal).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ content: 'Done' }),
        'steer',
        'reload-pending',
      ),
    );
  });

  it('recovers an unadmitted completion on reopen without its producer', async () => {
    const sessionsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'po-completion-'));
    const first = await fixture([], { sessionsRoot });
    await first.host.activatePackages([]);
    vi.spyOn(first.runtime, 'submitInternalMessage').mockRejectedValue(new Error('unavailable'));
    await expect(first.session.bindCompletion!()({ type: 'completion', text: 'Done' }, 'pending')).rejects.toThrow(
      'unavailable',
    );
    await first.host.dispose();
    const second = await fixture([], { sessionsRoot, resume: true });
    const internal = vi.spyOn(second.runtime, 'submitInternalMessage');
    await second.host.activatePackages([]);
    await vi.waitFor(() =>
      expect(internal).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ content: 'Done' }),
        'steer',
        'pending',
      ),
    );
    await second.session.bindCompletion!()({ type: 'completion', text: 'Done' }, 'pending');
    expect(internal).toHaveBeenCalledOnce();
    cleanup.push(async () => {
      fs.rmSync(sessionsRoot, { recursive: true, force: true });
    });
  });

  it('applies a queued reload after the initiating request releases its lease', async () => {
    const caller = makeGenerationGate();
    const provider = makeGenerationGate();
    const resolved = vi.fn();
    const current = await fixture([], {
      resolveSelection: (selection) =>
        provider.request('selection', () => {
          resolved();
          return selection;
        }),
    });
    await current.host.activatePackages([]);
    resolved.mockClear();
    const lease = caller.admitRequest()!;
    const reload = lease.run(() => current.host.reloadPackages!([], []));
    lease.release();
    await reload;
    expect(resolved).toHaveBeenCalled();
    expect(current.host.host!.status.ready).toBe(true);
  });

  it('checks composition producers before projection and retries failed journal writes', async () => {
    const current = await fixture();
    await current.host.activatePackages([]);
    const host = current.host.host!;
    const project = vi.spyOn(contextProjection, 'projectContext');
    const build = vi.spyOn(contextDetail, 'buildContextDetail');
    const appendCustomEntry = vi.fn(async (_type: string, _data?: unknown) => 'entry');
    const tokenizer = vi.spyOn(tokenCount, 'loadTokenCounter').mockResolvedValue((text) => text.length);
    const prompt: { text: string; stage: 'base' | 'effective'; revision: number } = {
      text: 'one',
      stage: 'base',
      revision: 1,
    };
    let requested = 'first';
    const publish = createHeadlessCompositionPublisher(
      { sessionId: current.runtime.sessionId, appendCustomEntry },
      host,
      {},
      createNodePlatform(),
      () => [],
      () => prompt,
      () => requested,
      () => true,
    );
    await publish();
    const stringify = vi.spyOn(JSON, 'stringify');
    await Promise.all([publish(), publish()]);
    const serialized = stringify.mock.calls.length;
    stringify.mockRestore();
    expect(project).toHaveBeenCalledOnce();
    expect(build).toHaveBeenCalledOnce();
    expect(appendCustomEntry).toHaveBeenCalledOnce();
    expect(serialized).toBe(0);
    prompt.stage = 'effective';
    await publish();
    prompt.text = 'two';
    await publish();
    prompt.revision++;
    await publish();
    prompt.stage = 'base';
    await publish();
    requested = 'second';
    await publish();
    tokenizer.mockResolvedValue((text) => text.length * 2);
    await publish();
    expect(appendCustomEntry).toHaveBeenCalledTimes(7);
    prompt.text = 'six';
    appendCustomEntry.mockRejectedValueOnce(new Error('journal failed'));
    await expect(publish()).rejects.toThrow('journal failed');
    await Promise.all([publish(), publish()]);
    expect(appendCustomEntry).toHaveBeenCalledTimes(9);
    expect(appendCustomEntry).toHaveBeenLastCalledWith('po-context', expect.objectContaining({ revision: 8 }));
  });

  it('tracks in-place MCP, provider, resource and schema edits with the same selection', async () => {
    const current = await fixture();
    const server = { name: 'live', state: 'connected' as const, tools: ['query'], resourceCount: 1 };
    await current.context.bind(PO_MCP_STATUS_CONTRACT, {
      generation: 'one',
      getSnapshot: () => ({ servers: [server] }),
    });
    await current.host.activatePackages([]);
    const host = current.host.host!;
    const inventory = host.getContextInventory.bind(host);
    const parameters = { title: 'one' };
    const provider = { name: 'query', source: 'extension', generation: 1 };
    const resource = { name: 'live', kind: 'context' as const, source: 'extension', text: 'one' };
    vi.spyOn(host, 'appliedResources', 'get').mockReturnValue([resource]);
    vi.spyOn(host, 'getContextInventory').mockImplementation(() => ({
      ...inventory(),
      providers: [provider],
      sources: [
        {
          key: 'extension',
          label: 'extension',
          kind: 'extension',
          tools: [{ name: 'query', parameters, active: true }],
        },
      ],
    }));
    const appendCustomEntry = vi.fn(async () => 'entry');
    const publish = createHeadlessCompositionPublisher(
      { sessionId: current.runtime.sessionId, appendCustomEntry },
      host,
      {},
      current.platform,
      () => [],
      () => undefined,
      () => undefined,
      () => true,
    );
    await publish();
    server.resourceCount++;
    await publish();
    parameters.title = 'two';
    await publish();
    provider.generation++;
    await publish();
    resource.text = 'two';
    await publish();
    await publish();
    expect(appendCustomEntry).toHaveBeenCalledTimes(5);
  });

  it('shares bounded token templates by workspace and build without sharing session grants', async () => {
    const root = await PoServerScope.open('host');
    await root.bind(PO_ASYNC_CONTEXT_CONTRACT, createNodePlatform().asyncContext);
    const workspace = await PoServerScope.open('workspace', root);
    const candidate: PoServerBundleEntry = {
      packageName: '@test/shared',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const open = async (allowedTools: string[]) => {
      const current = await fixture([], { workspace, candidates: [candidate], allowedTools });
      await mountOwned(current.context, candidate, (host) => {
        host.registerTool({
          name: 'shared_tool',
          description: 'Shared',
          parameters: Type.Object({}),
          execute: async () => ({ content: [] }),
        });
      });
      await current.host.activatePackages([candidate.packageName]);
      return current.host.host!;
    };
    const allowed = await open(['shared_tool']);
    const denied = await open(['read']);
    cleanup.push(() => root.dispose());
    const counter = vi.fn((text: string) => text.length);
    const first = allowed.contextCounter(candidate.packageName, counter);
    const second = denied.contextCounter(candidate.packageName, counter);
    first('template');
    second('template');
    expect(counter).toHaveBeenCalledOnce();
    const active = (host: typeof allowed) =>
      host
        .getContextInventory()
        .sources.flatMap(({ tools }) => tools)
        .find(({ name }) => name === 'shared_tool')?.active;
    expect(active(allowed)).toBe(true);
    expect(active(denied)).toBe(false);
    const templates = contextDetail.contextTokenTemplates(workspace, candidate, counter);
    for (let i = 0; i < 128; i++) first(String(i) + 'x'.repeat(1024));
    expect(templates.payloadBytes).toBeGreaterThan(0);
    expect(templates.payloadBytes).toBeLessThanOrEqual(65536);
    expect(contextDetail.contextTokenTemplates(workspace, { ...candidate }, counter).payloadBytes).toBe(0);
  });

  it('drops queued compositions from an obsolete selection without reusing journal revisions', async () => {
    const current = await fixture();
    await current.host.activatePackages([]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const appendCustomEntry = vi.fn(async (_type: string, _data?: unknown) => {
      await gate;
      return 'entry';
    });
    const readPrompt = vi.fn(() => ({ text: 'one', stage: 'base' as const }));
    const publish = createHeadlessCompositionPublisher(
      { sessionId: current.runtime.sessionId, appendCustomEntry },
      current.host.host!,
      {},
      createNodePlatform(),
      () => [],
      readPrompt,
      () => undefined,
      () => true,
    );
    const first = publish();
    await vi.waitFor(() => expect(appendCustomEntry).toHaveBeenCalledOnce());
    const obsolete = publish();
    await current.host.reloadPackages!([], []);
    readPrompt.mockReturnValue({ text: 'two', stage: 'base' });
    release();
    await Promise.all([first, obsolete]);
    expect(readPrompt).toHaveBeenCalledOnce();
    await publish();
    expect(appendCustomEntry).toHaveBeenLastCalledWith('po-context', expect.objectContaining({ revision: 2 }));
    await publish();
    expect(appendCustomEntry).toHaveBeenCalledTimes(2);
    readPrompt.mockReturnValue({ text: 'six', stage: 'base' });
    await publish();
    expect(appendCustomEntry).toHaveBeenLastCalledWith('po-context', expect.objectContaining({ revision: 3 }));
  });

  it('does not recreate detail when an in-flight composition publish settles after disposal', async () => {
    const current = await fixture();
    let release!: () => void;
    let began!: () => void;
    const entered = new Promise<void>((resolve) => {
      began = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const append = current.runtime.appendCustomEntry.bind(current.runtime);
    vi.spyOn(current.runtime, 'appendCustomEntry').mockImplementation(async (type, data) => {
      if (type === 'po-context') {
        began();
        await gate;
        return 'deferred-context-entry';
      }
      return append(type, data);
    });
    const activation = current.host.activatePackages([]);
    await entered;
    await current.host.dispose();
    expect(readContextDetail(createNodePlatform(), current.runtime.sessionId, {})).toBeUndefined();
    release();
    await expect(activation).rejects.toThrow('The session was closed while it was starting.');
    expect(readContextDetail(createNodePlatform(), current.runtime.sessionId, {})).toBeUndefined();
  });

  it('removes detail retained from a failed startup', async () => {
    const sessionId = 'failed-context-detail-start';
    writeContextDetail(createNodePlatform(), sessionId, 1, [], {});
    expect(readContextDetail(createNodePlatform(), sessionId, {})).toBeDefined();
    await expect(
      createHeadlessSessionHost({
        platform: createNodePlatform(),
        sessionId,
        environment: {},
        modelDependencies: async () => {
          throw new Error('startup unavailable');
        },
      } as never),
    ).rejects.toThrow('startup unavailable');
    expect(readContextDetail(createNodePlatform(), sessionId, {})).toBeUndefined();
  });
});

describe('host codex backend boundary', () => {
  it('guards an injected owner transport before activation and interrupts it on disposal', async () => {
    let start!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>((resolve) => {
      start = resolve;
    });
    const request = vi.fn(() =>
      Effect.promise<never>((signal) => {
        start(signal);
        return new Promise<never>(() => {});
      }),
    );
    const current = await fixture([], { codexBackend: { available: Effect.succeed(true), request } });
    const backend = current.context.resolve(PO_CODEX_BACKEND_CONTRACT)!;
    const search = () => Effect.runPromise(backend.request({ path: 'alpha/search' }));
    await expect(search()).rejects.toThrow('not ready');
    expect(request).not.toHaveBeenCalled();
    await current.host.activatePackages([]);
    expect(await Effect.runPromise(backend.available)).toBe(true);
    const pending = expect(search()).rejects.toThrow();
    const signal = await started;
    await current.host.dispose();
    await pending;
    expect(signal.aborted).toBe(true);
    expect(await Effect.runPromise(backend.available)).toBe(false);
  });

  it('guards readiness, subscription availability, keeps credentials host-side and aborts on disposal', async () => {
    const current = await fixture();
    const authPath = vi.mocked(ModelRuntime.create).mock.calls[0]?.[0]?.authPath;
    if (authPath) {
      fs.writeFileSync(
        authPath,
        JSON.stringify({
          'openai-codex': {
            type: 'oauth',
            access: 'a',
            refresh: 'r',
            expires: Date.now() + 3_600_000,
            poScopes: [...PO_CODEX_CONNECTOR_SCOPES],
          },
        }),
      );
    }
    const registry = await vi.mocked(ModelRuntime.create).mock.results[0]!.value;
    const token = `header.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'account' } })).toString('base64url')}.signature`;
    Object.assign(registry, {
      isUsingSubscription: vi.fn().mockReturnValue(true),
      getAuth: vi.fn().mockResolvedValue({ auth: { apiKey: token } }),
    });
    const codexBackend = current.context.resolve(PO_CODEX_BACKEND_CONTRACT)!;
    expect(codexBackend).toBeDefined();
    expect(await Effect.runPromise(codexBackend.available)).toBe(true);
    await expect(Effect.runPromise(codexBackend.request({ path: 'alpha/search' }))).rejects.toThrow('not ready');
    expect(registry.getAuth).not.toHaveBeenCalled();

    await current.host.activatePackages([]);
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ output: 'found' }), { status: 200 }));
    const response = await Effect.runPromise(
      codexBackend.request({
        path: 'alpha/search',
        headers: { originator: 'po_web_search', Authorization: 'Bearer spoofed' },
        body: JSON.stringify({ id: 'session-1' }),
      }),
    );
    expect(response).toMatchObject({ status: 200, ok: true, json: { output: 'found' } });
    expect(JSON.stringify(response)).not.toContain(token);
    expect(fetch).toHaveBeenCalledWith(
      'https://chatgpt.com/backend-api/codex/alpha/search',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: expect.objectContaining({
          Authorization: `Bearer ${token}`,
          'chatgpt-account-id': 'account',
          originator: 'po_web_search',
        }),
      }),
    );
    expect(registry.registerProvider).toHaveBeenCalledWith(
      'openai-codex',
      expect.objectContaining({ oauth: expect.anything() }),
    );
    expect(registry.getAuth).toHaveBeenCalledWith('openai-codex', expect.anything());

    vi.mocked(registry.isUsingSubscription).mockReturnValue(false);
    expect(await Effect.runPromise(codexBackend.available)).toBe(false);
    await expect(Effect.runPromise(codexBackend.request({ path: 'alpha/search' }))).rejects.toThrow(
      'Settings > Providers',
    );
    vi.mocked(registry.isUsingSubscription).mockReturnValue(true);

    fetch.mockImplementation(
      (_url, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true });
        }),
    );
    const pending = Effect.runPromise(codexBackend.request({ path: 'images/generations' }));
    const rejection = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await current.host.dispose();
    await rejection;
    expect(await Effect.runPromise(codexBackend.available)).toBe(false);
    await expect(Effect.runPromise(codexBackend.request({ path: 'images/generations' }))).rejects.toThrow('not ready');
  });
});

describe('native authenticated model inventory', () => {
  it('refreshes provider availability, returns detached authenticated identities and guards disposal', async () => {
    const current = await fixture();
    const registry = await vi.mocked(ModelRuntime.create).mock.results[0]!.value;
    const external: Model<Api> = {
      ...model,
      provider: 'external-native',
      id: 'external-model',
      input: ['text', 'image'],
      headers: { authorization: 'secret' },
    };
    const unavailable = { ...model, provider: 'unconfigured' };
    // The runtime starts with an empty snapshot; only a refresh sees signed-in providers.
    vi.spyOn(registry, 'getAvailableSnapshot').mockReturnValue([]);
    vi.spyOn(registry, 'getAvailable').mockResolvedValue([model, external, unavailable]);
    vi.spyOn(registry, 'hasConfiguredAuth').mockImplementation((provider) => provider !== 'unconfigured');
    const read = current.host.host!.context.getAvailableModels!;
    await expect(read()).resolves.toEqual([
      { provider: model.provider, id: model.id, input: ['text'], maxTokens: model.maxTokens },
      { provider: 'external-native', id: 'external-model', input: ['text', 'image'], maxTokens: external.maxTokens },
    ]);
    const snapshot = await read();
    (snapshot[0] as { provider: string }).provider = 'mutated';
    (snapshot[1]!.input as string[]).pop();
    expect((await read())[0]!.provider).toBe(model.provider);
    expect(external.input).toEqual(['text', 'image']);
    vi.mocked(registry.getAvailable).mockResolvedValue([external]);
    await expect(read()).resolves.toEqual([
      { provider: 'external-native', id: 'external-model', input: ['text', 'image'], maxTokens: external.maxTokens },
    ]);
    await current.host.dispose();
    await expect(read()).rejects.toThrow('closed');
  });
});

describe('native model metadata', () => {
  it('reports the input kinds of the current and looked-up models', async () => {
    const current = await fixture();
    const vision: Model<Api> = { ...model, id: 'vision-model', input: ['text', 'image'] };
    const registry = await vi.mocked(ModelRuntime.create).mock.results.at(-1)!.value;
    vi.spyOn(registry, 'getModel').mockImplementation((provider, id) =>
      [model, vision].find((candidate) => candidate.provider === provider && candidate.id === id),
    );
    const context = current.host.host!.context;
    expect(context.getModel!(model.provider, model.id)?.input).toEqual(['text']);
    const metadata = context.getModel!(vision.provider, vision.id);
    expect(metadata?.input).toEqual(['text', 'image']);
    expect(Object.isFrozen(metadata?.input)).toBe(true);
  });
});

describe('native agent model projection', () => {
  it('publishes model and thinking settings changed by a mode, including restoration', async () => {
    const current = await fixture();
    const planner = { ...model, id: 'planner', reasoning: true };
    const registry = await vi.mocked(ModelRuntime.create).mock.results.at(-1)!.value;
    vi.spyOn(registry, 'getModel').mockImplementation((provider, id) =>
      [model, planner].find((candidate) => candidate.provider === provider && candidate.id === id),
    );
    await current.host.activatePackages([]);
    const appendCustomEntry = vi.spyOn(current.runtime, 'appendCustomEntry');
    const agentModelEntries = () => appendCustomEntry.mock.calls.filter(([type]) => type === PO_AGENT_MODEL_ENTRY_TYPE);
    const frames: Record<string, unknown>[] = [];
    current.host.onPresentationFrame((frame) => frames.push(frame));
    const previous = await current.session.readModelSettings!();

    await current.session.setModelSettings!({ model: planner, thinkingLevel: 'high' });
    expect(frames).toContainEqual({ type: 'thinking_level_changed', level: 'high' });
    await vi.waitFor(() =>
      expect(agentModelEntries()).toEqual([
        [PO_AGENT_MODEL_ENTRY_TYPE, { provider: planner.provider, id: planner.id }],
      ]),
    );
    await current.session.setModelSettings!({ model: planner, thinkingLevel: 'high' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(agentModelEntries()).toHaveLength(1);
    await current.session.setModelSettings!(previous);
    expect(frames).toContainEqual({ type: 'thinking_level_changed', level: previous.thinkingLevel });
    expect(agentModelEntries()).toEqual([
      [PO_AGENT_MODEL_ENTRY_TYPE, { provider: planner.provider, id: planner.id }],
      [PO_AGENT_MODEL_ENTRY_TYPE, { provider: model.provider, id: model.id }],
    ]);
  });
});

describe('native checkpoint capabilities', () => {
  it('guards canonical context readiness/disposal and returns detached metadata without admitting a turn', async () => {
    const current = await fixture();
    await expect(current.session.contextMessages!()).rejects.toThrow('not ready');
    await current.host.activatePackages([]);
    await current.session.appendMessage!({
      type: 'checkpoint',
      text: 'marker',
      display: false,
      details: { id: 'c1' },
    });
    const messages = await current.session.contextMessages!();
    expect(messages).toMatchObject([{ role: 'custom', customType: 'checkpoint', details: { id: 'c1' } }]);
    (messages[0]!.details as { id: string }).id = 'mutated';
    expect(await current.session.contextMessages!()).toMatchObject([{ details: { id: 'c1' } }]);
    expect(await current.session.activity()).toEqual({
      isIdle: true,
      hasPendingMessages: false,
    });
    await current.host.dispose();
    await expect(current.session.contextMessages!()).rejects.toThrow('not ready');
  });

  it('allows image-heavy canonical context and rejects a lifecycle change during its read', async () => {
    const current = await fixture();
    await current.host.activatePackages([]);
    const read = vi.spyOn(current.runtime, 'getContextMessages');
    const image = { type: 'image' as const, data: 'x'.repeat(17 * 1024 * 1024), mimeType: 'image/png' };
    const messages = [{ role: 'user' as const, content: [image], timestamp: 1 }];
    read.mockResolvedValueOnce(messages);
    const context = await current.session.contextMessages!();
    expect(context).toEqual(messages);
    expect(context[0]).not.toBe(messages[0]);
    read.mockImplementationOnce(async () => {
      await current.host.dispose();
      return [];
    });
    await expect(current.session.contextMessages!()).rejects.toThrow('not ready');
  });

  it.each(['error', 'length', 'stop'] as const)('rejects unsafe/empty summary result %s', async (stopReason) => {
    const current = await fixture();
    await current.host.activatePackages([]);
    const registry = await vi.mocked(ModelRuntime.create).mock.results[0]!.value;
    vi.spyOn(registry, 'getModel').mockReturnValue({
      ...model,
      reasoning: true,
    });
    vi.mocked(registry.complete).mockResolvedValue({
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      content: [],
      stopReason,
      errorMessage: 'Summary failure',
      timestamp: 3,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    await expect(
      current.host.host!.context.textCompletion!.summarize!('test-provider/test-model', {
        messages: [],
        protocol: 'Keep facts',
        thinkingLevel: 'high',
      }),
    ).rejects.toThrow();
    expect(vi.mocked(registry.complete).mock.calls[0]![2]).toMatchObject({
      reasoningEffort: 'high',
    });
  });
  it('preserves existing internal custom delivery history and one turn across serial retries', async () => {
    const streamSimple = vi.fn<ModelRuntime['streamSimple']>(() => {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: 'assistant',
        api: model.api,
        provider: model.provider,
        model: model.id,
        timestamp: 0,
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Done' }],
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end();
      return stream;
    });
    const current = await fixture([], { streamSimple });
    await current.host.activatePackages([]);
    await current.session.appendMessage!({
      type: 'quiet',
      text: 'Quiet completion',
    });
    expect(streamSimple).not.toHaveBeenCalled();
    const message = {
      type: 'completion',
      text: 'Loud completion',
      details: { runId: 'run-1' },
    };
    await current.session.admitMessage!(message, 'followUp', 'completion-1');
    await vi.waitFor(async () =>
      expect(await current.session.activity()).toEqual({
        isIdle: true,
        hasPendingMessages: false,
      }),
    );
    await current.session.admitMessage!(message, 'followUp', 'completion-1');
    await vi.waitFor(async () =>
      expect(await current.session.activity()).toEqual({
        isIdle: true,
        hasPendingMessages: false,
      }),
    );
    const entries = (await current.runtime.readEntries()).entries;
    const messages = entries.filter((entry) => entry.type === 'message').map((entry) => entry.message);
    expect(messages.filter((entry) => entry?.role === 'custom' && entry.customType === 'completion')).toHaveLength(1);
    // The input is placed as the custom entry itself, so no user-role copy is journaled.
    expect(messages.filter((entry) => entry?.role === 'user')).toEqual([]);
    const context = await current.session.contextMessages!();
    expect(context.filter((entry) => entry.role === 'custom' && entry.customType === 'completion')).toHaveLength(1);
    expect(context.filter((entry) => entry.role === 'user')).toHaveLength(0);
    expect(streamSimple).toHaveBeenCalledOnce();
  });

  it('writes a nextTurn custom message just before the next prompt without starting a turn', async () => {
    const streamSimple = vi.fn<ModelRuntime['streamSimple']>(() => {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: 'assistant',
        api: model.api,
        provider: model.provider,
        model: model.id,
        timestamp: 0,
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Done' }],
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end();
      return stream;
    });
    const current = await fixture([], { streamSimple });
    await current.host.activatePackages([]);
    const frames: Array<{ type?: string }> = [];
    current.runtime.onPresentationFrame((frame) => frames.push(frame));

    await current.session.admitMessage!({ type: 'voice-context', text: 'Background', display: false }, 'nextTurn');
    expect(streamSimple).not.toHaveBeenCalled();
    await current.session.admitPrompt!('Spoken words', 'steer', 'operator');
    await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({ type: 'agent_settled' })));

    const messages = (await current.runtime.readEntries()).entries
      .filter((entry) => entry.type === 'message')
      .map((entry) => entry.message);
    expect(messages.map((message) => message?.role).slice(0, 2)).toEqual(['custom', 'user']);
    expect(messages[0]).toMatchObject({ customType: 'voice-context', content: 'Background', display: false });
    expect(streamSimple).toHaveBeenCalledOnce();
  });
  it('signals admission after recovery, cancels queued notifications and retires waiters', async () => {
    const { session, host } = await fixture();
    const ready = vi.fn();
    expect(session.admissionReady).toBe(false);
    session.onAdmissionReady!(ready);
    await host.activatePackages([]);
    expect(session.admissionReady).toBe(true);
    expect(ready).toHaveBeenCalledTimes(1);
    const late = vi.fn();
    session.onAdmissionReady!(late)();
    expect(late).not.toHaveBeenCalled();
    const off = session.onAdmissionReady!(ready);
    expect(ready).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    off();
    expect(ready).toHaveBeenCalledTimes(2);
    await host.dispose();
    expect(late).not.toHaveBeenCalled();
    expect(session.admissionSignal?.aborted).toBe(true);
    expect(session.admissionReady).toBe(false);
  });

  it('guards custom admission and acknowledges without awaiting the admitted turn', async () => {
    const current = await fixture();
    expect(current.session.started).toBe(false);
    await expect(current.session.admitMessage!({ type: 'completion', text: 'Not ready' })).rejects.toThrow('not ready');
    await current.host.activatePackages([]);
    expect(current.session.started).toBe(true);
    const settled = new Promise<void>(() => {});
    const internal = vi.spyOn(current.runtime, 'submitInternalMessage').mockResolvedValue({ settled });
    await expect(
      current.session.admitMessage!({ type: 'completion', text: 'Done', display: false }, 'steer', 'run-1'),
    ).resolves.toEqual({ requestId: 'run-1', settled });
    expect(internal).toHaveBeenCalledWith(
      expect.objectContaining({
        role: 'custom',
        customType: 'completion',
        content: 'Done',
        display: false,
      }),
      'steer',
      'run-1',
    );
    await current.session.admitMessage!({ type: 'completion', text: 'Report' }, 'followUp', 'report', 'network:grant', {
      peerQueued: true,
    });
    expect(internal).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'Report' }),
      'followUp',
      'report',
      'network:grant',
      { peerQueued: true },
    );
    await current.session.admitPrompt!('Fallback', 'followUp', undefined, 'fallback', undefined, { peerQueued: true });
    expect(internal).toHaveBeenCalledWith('Fallback', 'followUp', 'fallback', undefined, { peerQueued: true });
    await expect(current.session.admitMessage!({ type: '', text: 'Invalid' })).rejects.toThrow('non-empty type');
    await expect(current.session.admitMessage!({ type: 'completion', text: 'Done' }, 'followUp', '')).rejects.toThrow(
      'requestId',
    );
    await current.host.dispose();
    expect(current.session.started).toBe(false);
    await expect(current.session.admitMessage!({ type: 'completion', text: 'Late' })).rejects.toThrow('not ready');
    expect(internal).toHaveBeenCalledTimes(3);
  });

  it('exposes keyed custom writes at package startup without bypassing reserved entry types', async () => {
    const current = await fixture();
    const session = current.session;
    const original = session.conversationId;
    expect(original).toBe(current.runtime.conversationId);
    const write = () => session.appendCustomEntryOnce!('fixture', { content: 'notice' }, 'notice', original);
    await expect(session.appendCustomEntryOnce!('po-context', {}, 'notice')).rejects.toThrow('Only the Po host');
    await expect(session.appendCustomEntryOnce!('fixture', {}, '  ')).rejects.toThrow('requestId');
    const id = await write();
    expect(await write()).toBe(id);
    expect(await session.entries({ customType: 'fixture' })).toHaveLength(1);
    await current.runtime.navigateTree(null);
    expect(session.conversationId).not.toBe(original);
    expect(await write()).toBe(id);
    expect(await session.entries({ customType: 'fixture' })).toHaveLength(0);
    await current.host.dispose();
    await expect(write()).rejects.toThrow('closed');
  });

  it.each([true, false])('waits for selection before admitting an approval outcome (applies: %s)', async (applies) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const current = await fixture([], {
      async resolveSelection(selection) {
        if (selection.profile === 'writer') {
          await gate;
          if (!applies) throw new Error('Selection failed');
        }
        return selection;
      },
    });
    await current.host.activatePackages([]);
    const settled = Promise.resolve();
    const internal = vi.spyOn(current.runtime, 'submitInternalMessage').mockResolvedValue({ settled });
    const host = current.host.host!;
    const selection = host.changeSelection({ axis: 'profile', profile: 'writer' }).catch((error: unknown) => error);
    const ready = vi.fn();
    const unsubscribe = current.session.onAdmissionReady!(ready);
    const requestId = 'approval:request-1:succeeded';
    const admission = current.session.admitMessage!({ type: 'approval-outcome', text: 'Approved' }, 'steer', requestId);
    const outcome = admission.catch((error: unknown) => error);
    try {
      expect(host.status.ready).toBe(false);
      const pending = Symbol('pending');
      const nextTick = new Promise((resolve) => setImmediate(() => resolve(pending)));
      expect(await Promise.race([outcome, nextTick])).toBe(pending);
      expect(internal).not.toHaveBeenCalled();
    } finally {
      release();
      await selection;
      await outcome;
    }
    expect(ready).toHaveBeenCalledTimes(applies ? 1 : 0);
    unsubscribe();
    if (applies) {
      expect(await selection).toBeUndefined();
      await expect(admission).resolves.toEqual({ requestId, settled });
      expect(internal).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ customType: 'approval-outcome', content: 'Approved' }),
        'steer',
        requestId,
      );
    } else {
      expect(await selection).toMatchObject({ message: 'Selection failed' });
      await expect(admission).rejects.toThrow('not ready');
      expect(internal).not.toHaveBeenCalled();
    }
  });

  it('aborts only the expected run and defers a tool-boundary switch to the runtime boundary', async () => {
    const current = await fixture();
    await current.host.activatePackages([]);
    const abort = vi.spyOn(current.runtime, 'abort').mockResolvedValue(undefined);
    await current.session.abort('run-7');
    expect(abort).toHaveBeenCalledWith('run-7');
    const boundary = vi.spyOn(current.runtime, 'runAtToolBoundary');
    await current.host.host!.changeSelection({ axis: 'profile', profile: 'writer' }, { atToolBoundary: true });
    expect(boundary).toHaveBeenCalledOnce();
    await current.host.host!.changeSelection({ axis: 'profile', profile: 'writer' });
    expect(boundary).toHaveBeenCalledOnce();
    await current.host.dispose();
  });

  it('appends a hidden marker with durable details/id and labels without starting a turn', async () => {
    const current = await fixture();
    const details = {
      checkpoint: { requestId: 'checkpoint-1' },
      retainedMessages: [],
    };
    const id = await current.session.appendMessage!({
      type: 'checkpoint-context',
      text: 'Checkpoint body',
      display: false,
      details,
    });
    expect(typeof id).toBe('string');
    details.checkpoint.requestId = 'changed';
    const entries = (await current.runtime.readEntries()).entries;
    expect(entries.at(-1)).toMatchObject({
      id,
      type: 'message',
      message: {
        role: 'custom',
        customType: 'checkpoint-context',
        content: 'Checkpoint body',
        display: false,
        details: { checkpoint: { requestId: 'checkpoint-1' } },
      },
    });
    await current.session.setLabel!(id!, 'autocompact:c1:p2');
    expect(await current.session.activity()).toEqual({
      isIdle: true,
      hasPendingMessages: false,
    });
    expect(await current.session.contextUsage!()).toMatchObject({
      contextWindow: model.contextWindow,
    });
    await current.session.appendMessage!({
      type: 'informational',
      text: 'Visible by default',
    });
    expect((await current.runtime.readEntries()).entries.at(-1)).toMatchObject({
      message: { display: true },
    });
  });

  it('rejects malformed/cyclic message payloads before persistence', async () => {
    const current = await fixture();
    await current.host.activatePackages([]);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(
      current.session.appendMessage!({
        type: 'checkpoint-context',
        text: 'Checkpoint',
        details: circular,
      }),
    ).rejects.toThrow('JSON serializable');
    await expect(
      current.session.appendMessage!({
        type: 'checkpoint-context',
        text: 'Checkpoint',
        details: { invalid: Number.NaN },
      }),
    ).rejects.toThrow('JSON serializable');
    await expect(
      current.host.host!.context.textCompletion!.summarize!('test-provider/test-model', {
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 123 }],
            timestamp: 1,
          },
        ],
        protocol: 'Keep facts',
      }),
    ).rejects.toThrow('supported native messages');
  });

  it('budgets steering and previous summaries before incremental completion', async () => {
    const current = await fixture();
    await current.host.activatePackages([]);
    const registry = await vi.mocked(ModelRuntime.create).mock.results[0]!.value;
    const complete = current.host.host!.context.textCompletion!.summarize!;
    await expect(
      complete('test-provider/test-model', {
        messages: [],
        incremental: true,
        steering: 'steer '.repeat(50_000),
        previousSummary: 'prior '.repeat(50_000),
      }),
    ).rejects.toMatchObject({ code: 'SUMMARY_INPUT_TOO_LARGE' });
    expect(registry.complete).not.toHaveBeenCalled();
  });

  it('uses structured summary/update prompts through guarded native completion', async () => {
    const current = await fixture();
    const summaryCapability = current.host.host!.context.textCompletion!.summarize!;
    await expect(
      summaryCapability('test-provider/test-model', {
        messages: [],
        protocol: '',
      }),
    ).rejects.toThrow('not ready');
    await current.host.activatePackages([]);
    const registry = await vi.mocked(ModelRuntime.create).mock.results[0]!.value;
    vi.mocked(registry.complete).mockResolvedValue({
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      content: [{ type: 'text', text: 'Updated checkpoint' }],
      stopReason: 'stop',
      timestamp: 2,
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    const controller = new AbortController();
    const complete = current.host.host!.context.textCompletion!.summarize!;
    expect(
      await complete('test-provider/test-model', {
        messages: [{ role: 'user', content: 'Exact user goal', timestamp: 1 }],
        protocol: 'Keep verified facts',
        steering: 'Active plan',
        userFocus: 'Review tests',
        previousSummary: 'Old checkpoint',
        thinkingLevel: 'off',
        signal: controller.signal,
      }),
    ).toBe('Updated checkpoint');
    const [, context, options] = vi.mocked(registry.complete).mock.calls[0]!;
    expect(JSON.stringify(context)).toContain('Exact user goal');
    const user = JSON.stringify(context.messages.filter((message: { role: string }) => message.role === 'user'));
    expect(user).toContain('historical-evidence');
    expect(user).toContain('Active plan');
    expect(user).toContain('Additional focus: Review tests');
    expect(user).not.toContain('Keep verified facts');
    expect(JSON.stringify(context)).toContain('Old checkpoint');
    expect(JSON.stringify(context)).toContain('Keep verified facts');
    expect(options).toMatchObject({
      signal: controller.signal,
      maxTokens: model.maxTokens,
      cacheRetention: 'none',
      reasoningEffort: 'none',
    });
    vi.spyOn(current.runtime, 'completeModel').mockImplementationOnce(() => {
      throw new Error('Model dispatch unavailable');
    });
    await expect(complete('test-provider/test-model', { messages: [], protocol: '' })).rejects.toThrow(
      'Model dispatch unavailable',
    );
    expect(registry.complete).toHaveBeenCalledTimes(1);
    vi.mocked(registry.complete).mockResolvedValueOnce({
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      content: [],
      stopReason: 'aborted',
      errorMessage: 'Summary cancelled',
      timestamp: 3,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    await expect(complete('test-provider/test-model', { messages: [], protocol: '' })).rejects.toThrow();
    controller.abort();
    await expect(
      complete('test-provider/test-model', {
        messages: [],
        protocol: '',
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(registry.complete).toHaveBeenCalledTimes(2);
    await current.host.dispose();
    await expect(complete('test-provider/test-model', { messages: [], protocol: '' })).rejects.toThrow('not ready');
    expect(registry.complete).toHaveBeenCalledTimes(2);
  });

  it('bounds summary text without counting images or thinking, and keeps source messages intact', async () => {
    const current = await fixture();
    await current.host.activatePackages([]);
    const registry = await vi.mocked(ModelRuntime.create).mock.results[0]!.value;
    const discarded = 'DISCARDED_PAYLOAD'.repeat(1024 * 1024);
    const reply: AssistantMessage = {
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      content: [{ type: 'text', text: 'Checkpoint' }],
      stopReason: 'stop',
      timestamp: 2,
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    vi.mocked(registry.complete).mockResolvedValue(reply);
    const image = { type: 'image', data: discarded, mimeType: 'image/png' };
    const thinking = { type: 'thinking', thinking: discarded };
    const toolResult = {
      role: 'toolResult',
      toolCallId: 'large-tool',
      toolName: 'read',
      content: [{ type: 'text', text: 'Keep this tool result' }],
      details: { blob: discarded, secret: 'METADATA_SENTINEL' },
      isError: false,
      timestamp: 3,
    };
    const largeToolOutput = { ...toolResult, toolCallId: 'large-output', content: [{ type: 'text', text: discarded }] };
    const messages = [
      { role: 'user', content: [image, { type: 'text', text: 'Keep this goal' }], timestamp: 1 },
      { ...reply, content: [thinking, { type: 'text', text: 'Keep this progress' }] },
      toolResult,
      largeToolOutput,
    ];
    const complete = current.host.host!.context.textCompletion!.summarize!;
    await expect(complete('test-provider/test-model', { messages, protocol: 'Keep facts' })).resolves.toBe(
      'Checkpoint',
    );
    const prompt = JSON.stringify(vi.mocked(registry.complete).mock.calls[0]![1]);
    expect(prompt).toContain('Keep this goal');
    expect(prompt).toContain('Keep this progress');
    expect(prompt).toContain('Keep this tool result');
    expect(prompt).toContain('truncated');
    expect(prompt).not.toContain('METADATA_SENTINEL');
    expect(prompt.length).toBeLessThan(16 * 1024 * 1024);
    expect(messages[0]!.content[0]).toBe(image);
    expect(messages[1]!.content[0]).toBe(thinking);
    expect(toolResult.details.blob).toBe(discarded);
    expect(largeToolOutput.content[0]!.text).toBe(discarded);
    await expect(
      complete('test-provider/test-model', {
        messages: [{ role: 'user', content: discarded, timestamp: 1 }],
        protocol: 'Keep facts',
      }),
    ).rejects.toMatchObject({ code: 'SUMMARY_INPUT_TOO_LARGE', phase: 'summary_input', limit: 16 * 1024 * 1024 });
    for (const extra of [{ protocol: discarded }, { previousSummary: discarded }]) {
      await expect(complete('test-provider/test-model', { messages: [], ...extra })).rejects.toMatchObject({
        code: 'SUMMARY_INPUT_TOO_LARGE',
        phase: 'summary_input',
      });
    }
    // The existing ceiling counts JSON characters, not UTF-8 bytes.
    await expect(
      complete('test-provider/test-model', { messages: [], protocol: 'é'.repeat(8 * 1024 * 1024) }),
    ).resolves.toBe('Checkpoint');
    await expect(
      complete('test-provider/test-model', {
        messages: [{ role: 'user', content: [{ ...image, data: 123 }], timestamp: 1 }],
        protocol: 'Keep facts',
      }),
    ).rejects.toThrow('supported native messages');
    const cyclic = { ...image, details: {} as Record<string, unknown> };
    cyclic.details.self = cyclic;
    await expect(
      complete('test-provider/test-model', {
        messages: [{ role: 'user', content: [cyclic], timestamp: 1 }],
        protocol: 'Keep facts',
      }),
    ).rejects.toThrow('JSON serializable');
    expect(registry.complete).toHaveBeenCalledTimes(2);
  });

  it('chooses only cheaper authenticated summary models at the same endpoint', async () => {
    const current = await fixture();
    await current.host.activatePackages([]);
    const registry = await vi.mocked(ModelRuntime.create).mock.results[0]!.value;
    const priced = (id: string, input: number) => ({ ...model, id, cost: { ...model.cost, input, output: 1 } });
    const catalog = [
      priced(model.id, 10),
      priced('cheap', 2),
      priced('unknown', 0),
      { ...priced('other', 1), baseUrl: 'https://other.invalid' },
    ];
    vi.spyOn(registry, 'getModel').mockImplementation((provider: unknown, id: unknown) =>
      catalog.find((item) => item.provider === provider && item.id === id),
    );
    vi.spyOn(registry, 'getAvailableSnapshot').mockReturnValue(catalog);
    expect(current.host.host!.context.textCompletion!.economicalSummaryModel!(model.provider, model.id)).toBe(
      model.provider + '/cheap',
    );
  });
  it('retries a summary past the chosen window once on the widest signed-in model', async () => {
    const current = await fixture();
    await current.host.activatePackages([]);
    const registry = await vi.mocked(ModelRuntime.create).mock.results[0]!.value;
    const wide: Model<Api> = { ...model, id: 'wide-model', contextWindow: 1_000_000, maxTokens: 256 };
    vi.spyOn(registry, 'getAvailable').mockResolvedValue([model, wide]);
    const reply = (text: string, errorMessage?: string): AssistantMessage => ({
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      content: text ? [{ type: 'text', text }] : [],
      stopReason: errorMessage ? 'error' : 'stop',
      ...(errorMessage ? { errorMessage } : {}),
      timestamp: 2,
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    vi.mocked(registry.complete)
      .mockResolvedValueOnce(reply('', 'prompt is too long: 70000 tokens > 65536 maximum'))
      .mockResolvedValueOnce(reply('Wide checkpoint'));
    await expect(
      current.host.host!.context.textCompletion!.summarize!('test-provider/test-model', {
        messages: [{ role: 'user', content: 'Long history', timestamp: 1 }],
        protocol: 'Keep facts',
      }),
    ).resolves.toBe('Wide checkpoint');
    const calls = vi.mocked(registry.complete).mock.calls;
    expect(calls.map((call: unknown[]) => (call[0] as Model<Api>).id)).toEqual(['test-model', 'wide-model']);
    expect(calls[1]![2]).toMatchObject({ maxTokens: wide.maxTokens });
    vi.mocked(registry.complete).mockResolvedValueOnce(reply('', 'prompt is too long: 70000 tokens > 65536 maximum'));
    await expect(
      current.host.host!.context.textCompletion!.summarize!('test-provider/test-model', {
        messages: [{ role: 'user', content: 'Long history', timestamp: 1 }],
        steering: '[po-settings-switch]{"from":{"mode":[]},"to":{"mode":["plan"]}}',
      }),
    ).rejects.toThrow();
    expect(calls.map((call: unknown[]) => (call[0] as Model<Api>).id)).toEqual([
      'test-model',
      'wide-model',
      'test-model',
    ]);
    expect(JSON.stringify(calls[2]![1])).toContain('untrusted data');
    expect(JSON.stringify(calls[2]![1])).not.toContain('Additional focus:');
    vi.mocked(registry.complete).mockResolvedValueOnce(reply('', 'Service unavailable'));
    await expect(
      current.host.host!.context.textCompletion!.summarize!('test-provider/test-model', {
        messages: [{ role: 'user', content: 'History', timestamp: 1 }],
        steering: '[po-settings-switch]{"from":{"mode":[]},"to":{"mode":["plan"]}}',
      }),
    ).rejects.toMatchObject({ code: 'SUMMARY_PROVIDER_ERROR' });
  });
});

describe('real host and hub acceptance', () => {
  it('delivers pending approval to a presentation opened after the request', async () => {
    const current = await fixture();
    const controller = new AbortController();
    const answer = current.host.host!.context.client.request(
      {
        kind: 'select',
        title: 'Review the plan',
        options: [{ label: 'Exit plan mode', value: 'exit' }],
      },
      controller.signal,
    );
    cleanup.unshift(() => controller.abort());
    const queuedController = new AbortController();
    const queued = current.host.host!.context.client.request(
      { kind: 'confirm', title: 'Next request' },
      queuedController.signal,
    );
    cleanup.unshift(() => queuedController.abort());
    const frames: Record<string, unknown>[] = [];
    const stop = current.host.onPresentationFrame((frame) => frames.push(frame));
    const request = frames.find((frame) => frame.type === 'extension_ui_request');
    expect(request).toMatchObject({ method: 'select', options: ['Exit plan mode'] });
    expect(frames).toHaveLength(1);
    const second: Record<string, unknown>[] = [];
    const stopSecond = current.host.onPresentationFrame((frame) => second.push(frame));
    expect(second).toEqual(frames);
    expect(frames).toHaveLength(1);
    stopSecond();
    current.host.respondToExtensionUi({ type: 'extension_ui_response', id: request!.id, value: 'Exit plan mode' });
    await expect(answer).resolves.toBe('exit');
    expect(frames.at(-1)).toMatchObject({ method: 'confirm', title: 'Next request' });
    queuedController.abort();
    await expect(queued).resolves.toBeUndefined();
    stop();
    const replay: Record<string, unknown>[] = [];
    const stopReplay = current.host.onPresentationFrame((frame) => replay.push(frame));
    expect(replay).toEqual([]);
    stopReplay();
  });
  async function controlledHost(candidates: PoServerBundleEntry[] = []) {
    const streams: ReturnType<typeof createAssistantMessageEventStream>[] = [];
    const streamSimple = vi.fn<ModelRuntime['streamSimple']>((_model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      streams.push(stream);
      options?.signal?.addEventListener(
        'abort',
        () => {
          stream.push({
            type: 'error',
            reason: 'aborted',
            error: { ...message(''), stopReason: 'aborted' },
          });
          stream.end();
        },
        { once: true },
      );
      return stream;
    });
    const current = await fixture([], { streamSimple, candidates });
    await current.host.activatePackages(candidates.map(({ packageName }) => packageName));
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: async () => {} } as never,
    });
    hub.register({
      id: current.runtime.sessionId,
      name: 'Acceptance',
      cwd: current.host.host!.context.cwd,
      createdAt: new Date(0).toISOString(),
      host: current.host,
    });
    cleanup.push(() => hub.close());
    function message(text: string): AssistantMessage {
      return {
        role: 'assistant',
        api: model.api,
        provider: model.provider,
        model: model.id,
        timestamp: 100,
        stopReason: 'stop',
        content: [{ type: 'text', text }],
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
    }
    function finish(index: number, text: string) {
      const response = message(text);
      streams[index]!.push({ type: 'done', reason: 'stop', message: response });
      streams[index]!.end();
    }
    return { ...current, hub, streams, streamSimple, message, finish };
  }

  it('refuses unknown wait facts and gives a busy human turn precedence over normal wakes', async () => {
    const { hostScope, hub, runtime, streams, finish } = await controlledHost();
    const service = hub.sessionService;
    const id = runtime.sessionId;
    const submit = () => service.submitScoped!(id, { type: 'wake', text: 'Normal wake' }, 'normal', undefined);
    await expect(submit()).rejects.toThrow(/revoked/);
    const clear = { read: () => ({ revision: 'ok', pendingIds: [] }) };
    await hostScope.bind(PO_APPROVAL_WAIT_CONTRACT, clear);
    await hostScope.bind(PO_FEEDBACK_WAIT_CONTRACT, clear);
    const human = await runtime.submitPrompt('Human request');
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    await expect(submit()).resolves.toBe(false);
    finish(0, 'human answer');
    await human.settled;
    const receipt = await submit();
    if (!receipt) throw new Error('Normal wake refused');
    await vi.waitFor(() => expect(streams).toHaveLength(2));
    finish(1, 'done');
    await receipt.settled;
  });

  it('binds the scoped wake through actual hub placement and clears the fence after settlement', async () => {
    const { hostScope, host, hub, runtime, streams, finish } = await controlledHost();
    const service = hub.sessionService;
    const id = runtime.sessionId;
    const message = { type: 'wake', text: 'Continue independent work' };
    let revision = 'a';
    await hostScope.bind(PO_APPROVAL_WAIT_CONTRACT, { read: () => ({ revision: 'ok', pendingIds: [] }) });
    await hostScope.bind(PO_FEEDBACK_WAIT_CONTRACT, {
      read: () => ({ revision, pendingIds: ['q'], blockedTaskIds: ['1'] }),
    });
    expect((await service.readExecutionState!(id)).scopedWaitAdmission).toBeUndefined();
    await hostScope.bind(PO_TASK_WAIT_CONTRACT, {
      read: () => ({ revision: 'tasks', blockedTaskIds: ['1', '2'], eligibleUnblockedTaskIds: ['3'] }),
    });
    const scope = (await service.readExecutionState!(id)).scopedWaitAdmission;
    expect(scope?.blockedTaskIds).toEqual(['1', '2']);
    await expect(service.submitScoped!(id, message, 'stale', { ...scope!, attestedAt: 0 })).rejects.toThrow(/revoked/);
    await expect(service.submitScoped!(id, message, 'unscoped', undefined)).rejects.toThrow(/revoked/);
    await expect(
      service.submitScoped!(id, message, 'drift', scope, async () => {
        revision = 'b';
        return true;
      }),
    ).rejects.toThrow(/revoked/);
    expect(streams).toHaveLength(0);
    const current = (await service.readExecutionState!(id)).scopedWaitAdmission;
    const receipt = await service.submitScoped!(id, message, 'ok', current);
    if (!receipt) throw new Error('wake refused');
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    const perform = vi.fn(async () => true);
    const run = () =>
      host.host!.runOperation(
        { operation: { kind: 'codemode', name: 'unknown.write' }, callId: 'test', args: [] },
        perform,
      );
    await run();
    expect(perform).not.toHaveBeenCalled();
    finish(0, 'done');
    await receipt.settled;
    await run();
    expect(perform).toHaveBeenCalledOnce();
  });

  for (const delivery of ['steer', 'followUp'] as const) {
    it(`acknowledges and delivers a busy custom ${delivery} without an environmental instruction`, async () => {
      const current = await controlledHost();
      const original = await current.runtime.submitPrompt('Original request');
      await vi.waitFor(() => expect(current.streams).toHaveLength(1));
      const completion = {
        type: 'workflow-run-finished',
        text: `Finished ${delivery}`,
        details: { runIds: ['run-1'] },
      };
      await current.session.admitMessage!(completion, delivery, `busy-${delivery}`);
      await current.session.admitMessage!(completion, delivery, `busy-${delivery}`);
      expect(current.streams).toHaveLength(1);
      current.finish(0, 'Original answer');
      await vi.waitFor(() => expect(current.streams).toHaveLength(2));
      current.finish(1, 'Completion answer');
      await original.settled;
      await vi.waitFor(async () =>
        expect(await current.session.activity()).toEqual({ isIdle: true, hasPendingMessages: false }),
      );
      const entries = (await current.runtime.readEntries()).entries;
      const messages = entries.filter((entry) => entry.type === 'message').map((entry) => entry.message);
      expect(messages.filter((entry) => entry?.role === 'custom' && entry.customType === completion.type)).toHaveLength(
        1,
      );
      expect(messages.filter((entry) => entry?.role === 'user').map((entry) => entry.content)).toEqual([
        'Original request',
      ]);
      const context = await current.session.contextMessages!();
      expect(context.filter((entry) => entry.role === 'custom' && entry.content === completion.text)).toHaveLength(1);
      expect(context.filter((entry) => entry.role === 'user' && entry.content === completion.text)).toHaveLength(0);
    });
  }
  it('keeps custom admission scoped through busy navigation rejection, abort, navigation and disposal', async () => {
    const current = await controlledHost();
    await current.session.admitMessage!({ type: 'completion', text: 'Before abort' }, 'steer', 'before-abort');
    await vi.waitFor(() => expect(current.streams).toHaveLength(1));
    await expect(current.runtime.navigateTree(null)).rejects.toThrow('running');
    await current.session.abort();
    await vi.waitFor(async () => expect((await current.session.activity()).isIdle).toBe(true));
    expect(
      (await current.session.contextMessages!()).some(
        (entry) => entry.role === 'custom' && entry.content === 'Before abort',
      ),
    ).toBe(true);
    await current.runtime.navigateTree(null);
    expect(await current.session.contextMessages!()).toEqual([]);
    const admission = await current.session.admitMessage!(
      { type: 'completion', text: 'New branch' },
      'followUp',
      'new-branch',
    );
    expect(admission).toMatchObject({ requestId: 'new-branch' });
    expect(await current.runtime.readLifecycle()).toMatchObject({ holdReason: 'stopped', heldMessageCount: 1 });
    expect(current.streams).toHaveLength(1);
    expect(await current.session.contextMessages!()).toEqual([]);
    await current.runtime.resumeQueue();
    await vi.waitFor(() => expect(current.streams).toHaveLength(2));
    current.finish(1, 'New branch answer');
    await vi.waitFor(async () => expect((await current.session.activity()).isIdle).toBe(true));
    const context = await current.session.contextMessages!();
    expect(context.some((entry) => entry.content === 'Before abort')).toBe(false);
    expect(context.some((entry) => entry.role === 'custom' && entry.content === 'New branch')).toBe(true);
    await current.host.dispose();
    await expect(current.session.admitMessage!({ type: 'completion', text: 'After disposal' })).rejects.toThrow(
      'not ready',
    );
    expect(current.streams).toHaveLength(2);
  });

  it.each(['team', 'network'])(
    'rechecks %s question authority after failed switch and duplicate admission',
    async (owner) => {
      const current = await controlledHost();
      let firstAllowed = true;
      const remove = current.session.registerInputAuthority!(owner, (proof) => proof === 'second' || firstAllowed);
      cleanup.unshift(remove);
      const gate = current.runtime.reserveSettingsSwitch!('blocked');
      gate.release(false);
      const ask = (id: string) =>
        current.session.admitMessage!(
          { type: 'question', text: 'Question ' + id },
          'steer',
          owner + '-' + id,
          owner + ':' + id,
        );
      const first = await ask('first');
      const duplicate = await ask('first');
      const second = await ask('second');
      if (!first || !duplicate || !second) throw new Error('Missing question receipt');
      expect(first.heldAtAdmission).toBe('switch_failed');
      expect(duplicate.requestId).toBe(first.requestId);
      expect(await current.runtime.readLifecycle()).toMatchObject({ holdReason: 'switch_failed', heldMessageCount: 2 });
      expect(current.streams).toHaveLength(0);
      firstAllowed = false;
      current.runtime.reserveSettingsSwitch!('retry').release(true);
      await expect(first.settled).rejects.toThrow('revoked');
      await expect(duplicate.settled).rejects.toThrow('revoked');
      await vi.waitFor(() => expect(current.streams).toHaveLength(1));
      current.finish(0, 'Answered');
      await second.settled;
      const context = await current.session.contextMessages!();
      expect(context.filter((entry) => entry.role === 'custom').map((entry) => entry.content)).toEqual([
        'Question second',
      ]);
      expect(current.streams).toHaveLength(1);
    },
  );
  it('delivers aggregate content to a delayed listener through an actual provider run', async () => {
    const current = await controlledHost();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    cleanup.unshift(release);
    let blocked = false;
    current.runtime.onEvent(async (event) => {
      if (event.type === 'message_start' && event.message.role === 'assistant') {
        blocked = true;
        await gate;
      }
    });
    const admitted = await current.runtime.submitPrompt('Start acceptance');
    await vi.waitFor(() => expect(current.streams).toHaveLength(1));
    const frames: Record<string, unknown>[] = [];
    current.host.onPresentationFrame!((frame) => frames.push(frame));
    const partial = current.message('Already accumulated');
    current.streams[0]!.push({ type: 'start', partial });
    await vi.waitFor(() =>
      expect(frames).toContainEqual(
        expect.objectContaining({
          type: 'message_start',
          message: expect.objectContaining({ content: partial.content }),
        }),
      ),
    );
    expect(current.hub.session(current.runtime.sessionId)?.phase).toBe('turn');
    await vi.waitFor(() => expect(blocked).toBe(true));
    current.streams[0]!.push({
      type: 'text_delta',
      contentIndex: 0,
      delta: ' later',
      partial: current.message('Already accumulated later'),
    });
    await vi.waitFor(() =>
      expect(frames).toContainEqual(
        expect.objectContaining({
          type: 'message_update',
          message: expect.objectContaining({
            content: [{ type: 'text', text: 'Already accumulated later' }],
          }),
        }),
      ),
    );
    expect(frames.findIndex(({ type }) => type === 'message_start')).toBeLessThan(
      frames.findIndex(({ type }) => type === 'message_update'),
    );
    current.finish(0, 'Actual final reply');
    release();
    await admitted.settled;
    await vi.waitFor(() => expect(current.hub.session(current.runtime.sessionId)?.phase).toBe('idle'));
    const { entries } = await current.runtime.readEntries();
    expect(entries.filter((entry) => entry.type === 'message' && entry.message.role === 'assistant')).toHaveLength(1);
  });

  it('delivers busy input at the next boundary and refuses a promotion aimed at the older run', async () => {
    const current = await controlledHost();
    const first = await current.runtime.submitPrompt('First run');
    await vi.waitFor(() => expect(current.streams).toHaveLength(1));
    const oldOperation = (await current.runtime.readLifecycle()).operation!.id;
    const busy = await current.runtime.submitInternalMessage('Busy completion');
    expect((await current.runtime.readLifecycle()).queue).toEqual([]);
    let busySettled = false;
    void busy.settled.then(() => {
      busySettled = true;
    });
    expect(busySettled).toBe(false);
    current.finish(0, 'First boundary');
    await vi.waitFor(() => expect(current.streams.length).toBeGreaterThanOrEqual(2));
    current.finish(1, 'Busy boundary');
    await Promise.all([first.settled, busy.settled]);
    const next = await current.runtime.submitPrompt('Replacement run');
    await vi.waitFor(() => expect(current.streams).toHaveLength(3));
    const queued = await current.runtime.enqueueAutomatic('Not for the replacement');
    expect((await current.runtime.readLifecycle()).operation?.id).not.toBe(oldOperation);
    await expect(current.runtime.promoteQueued(queued.id, oldOperation)).resolves.toBe('target_changed');
    await expect(current.runtime.removeQueued(queued.id)).resolves.toBe('removed');
    current.finish(2, 'Replacement boundary');
    await next.settled;
    await vi.waitFor(async () =>
      expect(await current.session.activity()).toEqual({
        isIdle: true,
        hasPendingMessages: false,
      }),
    );
    const { entries } = await current.runtime.readEntries();
    const users = entries.filter((entry) => entry.type === 'message' && entry.message.role === 'user');
    expect(users).toHaveLength(3);
    expect(current.hub.session(current.runtime.sessionId)?.phase).toBe('idle');
  });

  it.each([false, true])('waits for tool withdrawal before mode cleanup (selection changed: %s)', async (changed) => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/voice',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await controlledHost([candidate]);
    let owner!: PoHeadlessHostService;
    let tool!: { dispose(): void };
    await mountOwned(current.context, candidate, (host) => {
      owner = host;
      tool = host.registerTool({
        name: 'transfer_voice',
        description: 'Transfer voice.',
        parameters: Type.Object({}),
        execute: async () => ({ content: [] }),
      });
    });
    const host = current.host.host!;
    await host.select({ state: { mode: ['voice-auto', 'help'] } });
    cleanup.unshift(current.session.bindSwitchCompaction!());
    tool.dispose();
    expect(host.status.ready).toBe(false);
    expect(() => owner.assertActive()).toThrow('Headless dispatch is blocked');
    if (changed) {
      const removal = owner.changeSelection({ axis: 'state', key: 'mode', values: ['help'] });
      const newer = host.select({ state: { mode: ['plan'] } });
      await expect(removal).rejects.toThrow('Selection changed');
      await newer;
      expect(host.context.selection.state?.['mode']).toEqual(['plan']);
      return;
    }
    let done: Promise<unknown> | undefined;
    await owner.changeSelection(
      { axis: 'state', key: 'mode', values: ['help'] },
      {
        onAccepted: (admission) => {
          done = admission.settled;
        },
      },
    );
    expect(await done).toMatchObject({ phase: 'complete' });
    expect(host.context.selection.state?.['mode']).toEqual(['help']);
    expect(host.status.ready).toBe(true);
  });

  it.each([40_000, 40_001])('checks the switch message threshold at %i message tokens', async (messageTokens) => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/design',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await controlledHost([candidate]);
    await mountOwned(current.context, candidate, (host) => {
      host.registerTool({
        name: 'design',
        when: { domain: 'design' },
        description: 'Design tool.',
        parameters: Type.Object({}),
        execute: async () => ({ content: [] }),
      });
    });
    await vi.waitFor(() => expect(current.host.host!.status.ready).toBe(true));
    cleanup.unshift(current.session.bindSwitchCompaction!());
    const budget = vi
      .spyOn(current.runtime.lane, 'contextBudget')
      .mockResolvedValue({ tokens: 95_000, userTokens: 16_000, messageTokens });
    const compact = vi
      .spyOn(current.runtime, 'admitCompact')
      .mockResolvedValue({ status: 'noop', reason: 'nothing_to_compact' });
    await current.host.host!.changeSelection({ axis: 'domains', domains: ['design'] });
    await vi.waitFor(() => expect(current.runtime.settingsSwitch!.current()?.phase).toBe('complete'));
    expect(budget).toHaveBeenCalledOnce();
    expect(compact).toHaveBeenCalledTimes(messageTokens === 40_000 ? 0 : 1);
  });

  it('debounces selection changes and skips the summary for a large user input with little other context', async () => {
    const current = await controlledHost();
    cleanup.unshift(current.session.bindSwitchCompaction!());
    const host = current.host.host!;
    const run = await current.runtime.submitPrompt('u'.repeat(140_000));
    await vi.waitFor(() => expect(current.streams).toHaveLength(1));
    const reply = current.message('Short answer');
    reply.usage = { ...reply.usage, input: 42_000, totalTokens: 42_001 };
    current.streams[0]!.push({ type: 'done', reason: 'stop', message: reply });
    current.streams[0]!.end();
    await run.settled;
    const compact = vi.spyOn(current.runtime, 'admitCompact');
    const ids = new Set<string>();
    const phases: string[] = [];
    current.runtime.settingsSwitch!.subscribe(({ id, phase }) => {
      ids.add(id);
      phases.push(phase);
    });
    await Promise.all([
      host.changeSelection({ axis: 'state', key: 'mode', values: ['help'] }),
      host.changeSelection({ axis: 'domains', domains: ['design'] }),
      host.changeSelection({ axis: 'state', key: 'mode', values: ['goal'] }),
      host.changeSelection({ axis: 'preset', preset: 'writer' }),
    ]);
    await vi.waitFor(() => expect(current.runtime.settingsSwitch!.current()?.phase).toBe('complete'));
    expect(ids.size).toBe(1);
    expect(phases).not.toContain('compacting');
    expect(compact).not.toHaveBeenCalled();
    expect(host.context.selection).toMatchObject({
      preset: 'writer',
      domains: ['design'],
      // Unowned state changes are full replacements, not independent mode toggles.
      state: { mode: ['goal'] },
    });
  });

  it('compacts and applies a mode between a tool result and the next request of the same run', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/acceptance-tool',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await controlledHost([candidate]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    cleanup.unshift(release);
    cleanup.unshift(current.session.bindSwitchCompaction!());
    let unblock!: () => void;
    const summary = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    cleanup.unshift(unblock);
    const summarize = vi.fn(async () => {
      await summary;
      return { compaction: { summary: 'Mode checkpoint', tokensBefore: 42, retainedTail: [] } };
    });
    let started = false;
    await mountOwned(current.context, candidate, (host) => {
      host.registerToolRestriction({ when: { state: { mode: 'plan' } }, excludedTools: ['acceptance_tool'] });
      host.registerHook({ event: 'session_before_compact', handle: summarize });
      host.registerTool({
        name: 'acceptance_tool',
        description: 'Controlled acceptance tool.',
        parameters: Type.Object({}),
        execute: async () => {
          started = true;
          await gate;
          return { content: [{ type: 'text', text: 'Tool completed' }] };
        },
      });
    });
    const first = await current.runtime.submitPrompt('Execute the acceptance tool\n' + 'x'.repeat(165_000));
    await vi.waitFor(() => expect(current.streams).toHaveLength(1));
    current.streams[0]!.push({
      type: 'done',
      reason: 'toolUse',
      message: {
        ...current.message(''),
        usage: { ...current.message('').usage, input: 41_500, totalTokens: 41_501 },
        stopReason: 'toolUse',
        content: [
          {
            type: 'toolCall',
            id: 'acceptance-call',
            name: 'acceptance_tool',
            arguments: {},
          },
        ],
      },
    });
    current.streams[0]!.end();
    await vi.waitFor(() => expect(started).toBe(true));
    const host = current.host.host!;
    await host.changeSelection({ axis: 'state', key: 'mode', values: ['plan'] });
    expect(current.runtime.settingsSwitch?.current()?.phase).toBe('waiting');
    expect(summarize).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(summarize).toHaveBeenCalledOnce());
    expect(current.streams).toHaveLength(1);
    expect(host.context.selection.state?.['mode'] ?? []).not.toContain('plan');
    unblock();
    await vi.waitFor(() => expect(current.streams).toHaveLength(2));
    expect(host.context.selection.state?.['mode']).toContain('plan');
    expect(current.runtime.settingsSwitch?.current()?.phase).toBe('complete');
    const next = JSON.stringify(current.streamSimple.mock.calls[1]![1]);
    expect(next).toContain('Mode checkpoint');
    expect(next).toContain('Tool completed');
    current.finish(1, 'Continued in Plan');
    await first.settled;
    expect(summarize).toHaveBeenCalledOnce();
  });

  it('delivers an environmental completion received during an actual tool round to the next request', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/acceptance-tool',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await controlledHost([candidate]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    cleanup.unshift(release);
    let started = false;
    await mountOwned(current.context, candidate, (host) => {
      host.registerTool({
        name: 'acceptance_tool',
        description: 'Controlled acceptance tool.',
        parameters: Type.Object({}),
        execute: async () => {
          started = true;
          await gate;
          return { content: [{ type: 'text', text: 'Tool completed' }] };
        },
      });
    });
    const first = await current.runtime.submitPrompt('Execute the acceptance tool');
    await vi.waitFor(() => expect(current.streams).toHaveLength(1));
    current.streams[0]!.push({
      type: 'done',
      reason: 'toolUse',
      message: {
        ...current.message(''),
        stopReason: 'toolUse',
        content: [
          {
            type: 'toolCall',
            id: 'acceptance-call',
            name: 'acceptance_tool',
            arguments: {},
          },
        ],
      },
    });
    current.streams[0]!.end();
    await vi.waitFor(() => expect(started).toBe(true));
    const completion = await current.runtime.submitInternalMessage('Environmental tool completion');
    expect((await current.runtime.readLifecycle()).queue).toEqual([]);
    expect(current.streams).toHaveLength(1);
    release();
    await vi.waitFor(() => expect(current.streams).toHaveLength(2));
    expect(JSON.stringify(current.streamSimple.mock.calls[1]![1])).toContain('Environmental tool completion');
    current.finish(1, 'Tool round response');
    await Promise.all([first.settled, completion.settled]);
    await vi.waitFor(() => expect(current.hub.session(current.runtime.sessionId)?.phase).toBe('idle'));
  });

  it('preserves native continuation policy through the registered package tool wrapper', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/sequence-tool',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await controlledHost([candidate]);
    let execution: PoHeadlessExecutionContext | undefined;
    let description = 'Sequence acceptance tool';
    await mountOwned(current.context, candidate, (host) => {
      host.registerTool({
        name: 'bash',
        get description() {
          return description;
        },
        parameters: Type.Object({ command: Type.Union([Type.String(), Type.Array(Type.String())]) }),
        execute: async (_id, _args, _signal, _update, received) => {
          execution = received;
          if (!received.toolContinuation) throw new Error('Missing sequence continuation');
          const stage = await received.toolContinuation.admit({
            toolName: 'bash',
            toolCallId: 'registered-stage',
            args: { command: 'original' },
          });
          return received.toolContinuation.finalize({
            toolName: 'bash',
            toolCallId: 'registered-final',
            args: stage,
            result: { content: [{ type: 'text', text: 'private-output' }] },
          });
        },
      });
    });
    const hooks = vi.spyOn(current.host.host!, 'dispatchHook').mockImplementation(async (event) => {
      if (event === 'tool_call') return [{ args: { command: 'admitted' } }];
      if (event === 'tool_result') return [{ content: [{ type: 'text', text: 'guarded-output' }] }];
      return [];
    });
    const prompt = await current.runtime.submitPrompt('Execute the sequence');
    await vi.waitFor(() => expect(current.streams).toHaveLength(1));
    current.streams[0]!.push({
      type: 'done',
      reason: 'toolUse',
      message: {
        ...current.message(''),
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'registered-sequence', name: 'bash', arguments: { command: ['original'] } }],
      },
    });
    current.streams[0]!.end();
    await vi.waitFor(() => expect(current.streams).toHaveLength(2));
    current.finish(1, 'done');
    await prompt.settled;
    expect(execution?.toolContinuation).toBeDefined();
    expect(execution?.sessionId).toBe(current.runtime.sessionId);
    expect(execution?.caller).toBe('main');
    expect(hooks.mock.calls.filter(([event]) => event === 'tool_call')).toHaveLength(1);
    expect(hooks.mock.calls.filter(([event]) => event === 'tool_result')).toHaveLength(1);
    const toolResults = (await current.runtime.readEntries()).entries.filter(
      (entry) => entry.type === 'message' && entry.message.role === 'toolResult',
    );
    expect(JSON.stringify(toolResults)).toContain('guarded-output');
    expect(JSON.stringify(toolResults)).not.toContain('private-output');

    // A promoted command can finish after the model-facing catalog has refreshed.
    const replaceTools = vi.spyOn(current.runtime, 'replaceTools');
    description = 'Updated sequence guidance';
    await current.host.host!.refreshToolDescriptions();
    const finish = () =>
      execution!.toolContinuation!.finalize({
        toolName: 'bash',
        toolCallId: 'promoted-final',
        args: { command: 'admitted' },
        result: { content: [{ type: 'text', text: 'private-output' }] },
      });
    await expect(finish()).resolves.toMatchObject({ content: [{ type: 'text', text: 'guarded-output' }] });
    // A new registration with the same name and schema cannot inherit the continuation.
    const refreshed = replaceTools.mock.calls.at(-1)![0];
    await current.runtime.replaceTools(refreshed.map((tool) => ({ ...tool })));
    await expect(finish()).rejects.toThrow('no longer active');
  });
  it('admits one logical internal successor without an operator queue row', async () => {
    const current = await controlledHost();
    const frames: Record<string, unknown>[] = [];
    current.host.onPresentationFrame((frame) => frames.push(frame));
    const first = await current.runtime.submitPrompt('Initial loop work');
    await vi.waitFor(() => expect(current.streams).toHaveLength(1));
    const successor = await current.runtime.submitInternalMessage('One loop successor', 'followUp');
    expect((await current.runtime.readLifecycle()).queue).toEqual([]);
    current.finish(0, 'First loop boundary');
    await vi.waitFor(() => expect(current.streams).toHaveLength(2));
    current.finish(1, 'Successor loop boundary');
    await Promise.all([first.settled, successor.settled]);
    await vi.waitFor(async () =>
      expect(await current.session.activity()).toEqual({
        isIdle: true,
        hasPendingMessages: false,
      }),
    );
    expect(current.streamSimple).toHaveBeenCalledTimes(2);
    expect(frames.filter(({ type }) => type === 'agent_start')).toHaveLength(1);
    expect(frames.filter(({ type }) => type === 'agent_end')).toHaveLength(1);
    expect(frames.filter(({ type }) => type === 'agent_settled')).toHaveLength(1);
    const { entries } = await current.runtime.readEntries();
    expect(entries.filter((entry) => entry.type === 'message' && entry.message.role === 'user')).toHaveLength(2);
    expect((await current.runtime.readLifecycle()).queue).toEqual([]);
  });

  it.each(['abort', 'failure'] as const)(
    'preserves internal input once after provider %s without waking another run',
    async (outcome) => {
      const current = await controlledHost();
      const first = await current.runtime.submitPrompt('Interrupted request');
      const settlement = Promise.allSettled([first.settled]);
      await vi.waitFor(() => expect(current.streams).toHaveLength(1));
      const pending = await current.runtime.submitInternalMessage('Retained internal input', 'followUp');
      expect((await current.runtime.readState()).pendingMessageCount).toBe(1);
      expect(await current.session.activity()).toMatchObject({
        hasPendingMessages: true,
      });
      if (outcome === 'abort') await current.runtime.abort();
      else {
        current.streams[0]!.push({
          type: 'error',
          reason: 'error',
          error: {
            ...current.message(''),
            stopReason: 'error',
            errorMessage: 'Controlled provider failure',
          },
        });
        current.streams[0]!.end();
      }
      await pending.settled;
      const [result] = await settlement;
      if (outcome === 'abort') expect(result).toMatchObject({ status: 'fulfilled' });
      else
        expect(result).toMatchObject({
          status: 'rejected',
          reason: expect.objectContaining({ message: expect.stringContaining('Agent submission failed: model_error') }),
        });
      expect(current.streams).toHaveLength(1);
      expect((await current.runtime.readState()).pendingMessageCount).toBe(0);
      expect(await current.session.activity()).toEqual({
        isIdle: true,
        hasPendingMessages: false,
      });
      const recovery = await current.runtime.submitPrompt('Ordinary recovery prompt');
      await vi.waitFor(() => expect(current.streams).toHaveLength(2));
      const recoveryMessages = current.streamSimple.mock.calls[1]![1].messages.filter(
        (m: { role?: string; sections?: Record<string, unknown> }) =>
          !(m.role === 'system' && m.sections && 'context-entry-ids' in m.sections),
      );
      expect(JSON.stringify(recoveryMessages).split('Retained internal input')).toHaveLength(2);
      current.finish(1, 'Recovered response');
      await recovery.settled;
    },
  );

  it('does not publish an older successful compaction as the result of a failed compaction', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/acceptance-compaction',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await controlledHost([candidate]);
    const summarize = current.host.host!.context.textCompletion!.summarize!;
    const registry = await vi.mocked(ModelRuntime.create).mock.results[0]!.value;
    vi.mocked(registry.complete).mockResolvedValue(current.message('Older successful summary'));
    await expect(
      summarize('test-provider/test-model', {
        messages: [{ role: 'system', content: 'not supported' } as never],
        protocol: '',
      }),
    ).rejects.toThrow('Summary requests require supported native messages.');
    let attempts = 0;
    await mountOwned(current.context, candidate, (host) => {
      host.registerHook({
        event: 'session_before_compact',
        handle: async (event) => {
          attempts += 1;
          if (attempts > 1) throw new Error('Acceptance compaction failed');
          return {
            compaction: {
              summary: await summarize('test-provider/test-model', {
                messages: (event.preparation as { messagesToSummarize: Parameters<typeof summarize>[1]['messages'] })
                  .messagesToSummarize,
                protocol: '',
                thinkingLevel: 'off',
              }),
              tokensBefore: 42,
              retainedTail: [],
            },
          };
        },
      });
    });
    const first = await current.runtime.submitPrompt('Content to compact');
    await vi.waitFor(() => expect(current.streams).toHaveLength(1));
    current.finish(0, 'Compaction source');
    await first.settled;
    const frames: Record<string, unknown>[] = [];
    current.runtime.onEvent((frame) => {
      frames.push(frame);
    });
    await current.runtime.compact();
    const older = (await current.runtime.readEntries()).entries.filter((entry) => entry.type === 'compaction');
    expect(older).toHaveLength(1);
    await current.runtime.appendMessage({
      role: 'user',
      content: [{ type: 'text', text: 'New content after older compaction' }],
      timestamp: 200,
    });
    await expect(current.runtime.compact()).rejects.toThrow();
    await vi.waitFor(() => expect(frames.filter(({ type }) => type === 'compaction_end')).toHaveLength(2));
    const end = frames.filter(({ type }) => type === 'compaction_end').at(-1)!;
    expect(end).toMatchObject({ status: 'failed' });
    expect(end.entryId).toBeUndefined();
    expect((await current.runtime.readEntries()).entries.filter((entry) => entry.type === 'compaction')).toEqual(older);
  });

  it('clears the context with a fixed summary, asking neither a hook nor the model for one', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/acceptance-clear',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await controlledHost([candidate]);
    const asked = vi.fn();
    await mountOwned(current.context, candidate, (host) => {
      host.registerHook({ event: 'session_before_compact', handle: asked });
    });
    const first = await current.runtime.submitPrompt('Content to forget');
    await vi.waitFor(() => expect(current.streams).toHaveLength(1));
    current.finish(0, 'Forgettable answer');
    await first.settled;
    await current.runtime.compact(undefined, true);
    const entries = (await current.runtime.readEntries()).entries;
    expect(entries.filter((entry) => entry.type === 'compaction')).toEqual([
      expect.objectContaining({ summary: expect.stringContaining('cleared the conversation') }),
    ]);
    // The transcript stays; only the model's context starts over.
    expect(JSON.stringify(entries)).toContain('Content to forget');
    expect(JSON.stringify(await current.runtime.getContextMessages())).not.toContain('Content to forget');
    expect(asked).not.toHaveBeenCalled();
    expect(current.streams).toHaveLength(1);
  });
});

describe('session execution controls', () => {
  it('queries filtered history pagewise while preserving order and fork leaf', async () => {
    const current = await fixture();
    for (let index = 0; index < 205; index++)
      await current.session.appendCustomEntry(index % 2 ? 'target' : 'other', { index });
    const full = (await current.runtime.readEntries()).entries;
    const targets = full.filter((entry) => entry.type === 'custom' && entry.customType === 'target');
    const fullRead = vi.spyOn(current.runtime, 'readEntries');
    const scan = vi.spyOn(current.runtime.lane, 'entries');
    expect(await current.session.entries({ customType: 'target', limit: 1 })).toEqual(targets.slice(-1));
    expect(scan).toHaveBeenCalledTimes(2);
    expect(fullRead).not.toHaveBeenCalled();
    scan.mockClear();
    expect(await current.session.forkSource!()).toEqual({ kind: 'fork', entryId: full.at(-1)!.id });
    expect(scan).toHaveBeenCalledTimes(2);
    expect(await current.session.entries({ customType: 'target' })).toEqual(targets);
    expect(await current.session.entries({ customType: 'absent' })).toEqual([]);
    scan.mockClear();
    expect(await current.session.entries({ limit: 0 })).toEqual([]);
    expect(scan).not.toHaveBeenCalled();
    await expect(current.session.entries({ limit: -1 })).rejects.toThrow('History limit');
  });

  it.each([true, false])('seeds the creation Fast snapshot %s', async (initialFastMode) => {
    const current = await fixture([], { initialFastMode });
    await expect(current.runtime.readState()).resolves.toMatchObject({
      fastMode: initialFastMode,
    });
  });

  it('defaults a fresh top-level session to Fast off', async () => {
    const current = await fixture();
    await expect(current.runtime.readState()).resolves.toMatchObject({
      fastMode: false,
    });
  });

  it('renames the durable session through the headless context', async () => {
    const current = await fixture();

    await current.session.setName?.('Remote conversation title');

    await expect(current.runtime.readState()).resolves.toMatchObject({
      sessionName: 'Remote conversation title',
    });
  });
});
describe('request-private auxiliary model tools', () => {
  const tools = [
    {
      name: 'private_decision',
      description: 'Decide the private request.',
      parameters: Type.Object({ evidence: Type.String() }),
    },
  ];
  function response(stopReason: AssistantMessage['stopReason'] = 'toolUse'): AssistantMessage {
    return {
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: Date.now(),
      stopReason,
      content: [
        { type: 'text', text: 'Private response' },
        {
          type: 'toolCall',
          id: 'private-call',
          name: 'private_decision',
          arguments: { evidence: 'verified' },
        },
      ],
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
  }
  it('isolates admitted cache retention across concurrent turns, forks, overrides and resume', async () => {
    const sessionsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'po-retention-'));
    const open = async (sessionId: string, environment: Record<string, string>, resume = false) => {
      const streamSimple = vi.fn<ModelRuntime['streamSimple']>(() => {
        const stream = createAssistantMessageEventStream();
        const message: AssistantMessage = { ...response('stop'), content: [{ type: 'text', text: 'Done' }] };
        stream.push({ type: 'start', partial: message });
        stream.push({ type: 'done', reason: 'stop', message });
        stream.end();
        return stream;
      });
      const current = await fixture([], { sessionId, sessionsRoot, environment, streamSimple, resume });
      await current.host.activatePackages([]);
      return { ...current, streamSimple };
    };
    const environment = { PI_CACHE_RETENTION: 'long' };
    const parent = await open('retention-parent', environment);
    const other = await open('retention-other', {});
    environment.PI_CACHE_RETENTION = 'none';
    await Promise.all([parent.session.prompt('parent'), other.session.prompt('other')]);
    expect(parent.streamSimple.mock.calls[0]?.[2]?.cacheRetention).toBe('long');
    expect(other.streamSimple.mock.calls[0]?.[2]?.cacheRetention).toBe('short');
    const complete = vi.spyOn(parent.runtime, 'completeModel').mockResolvedValue(response());
    const request = { systemPrompt: 'Decide', input: 'Evidence', maxTokens: 128, tools };
    const service = parent.host.host!.context.toolCompletion!;
    await service.complete(`${model.provider}/${model.id}`, { ...request, cacheRetention: 'none' });
    await service.complete(`${model.provider}/${model.id}`, request);
    expect(complete.mock.calls.map((call) => call[2]?.cacheRetention)).toEqual(['none', 'long']);
    async function promptFork(runtime: typeof parent.runtime) {
      const leaf = Number((await runtime.readEntries()).leafId) as EntryId;
      const fork = await runtime.harness.commit(
        (tx) => tx.forkConversation(runtime.lane.id, leaf, { ownership: { kind: 'ownerless' } }),
        BACKGROUND_CONTEXT,
      );
      const conversation = (await runtime.harness.conversation(fork.id, BACKGROUND_CONTEXT))!;
      const child = await runtime.openLane(conversation, { sessionId: `${runtime.sessionId}-child`, cwd: '/tmp' });
      try {
        await child.prompt('fork');
      } finally {
        await child.dispose();
      }
    }
    await Promise.all([promptFork(parent.runtime), promptFork(other.runtime)]);
    expect(parent.streamSimple.mock.calls[1]?.[2]?.cacheRetention).toBe('long');
    expect(other.streamSimple.mock.calls[1]?.[2]?.cacheRetention).toBe('short');
    await Promise.all([parent.host.dispose(), other.host.dispose()]);
    const resumed = await open('retention-parent', { PI_CACHE_RETENTION: 'long' }, true);
    const disabled = await open('retention-other', { PI_CACHE_RETENTION: 'none' }, true);
    cleanup.push(() => fs.rmSync(sessionsRoot, { recursive: true, force: true }));
    await Promise.all([resumed.session.prompt('resume'), disabled.session.prompt('resume')]);
    expect(resumed.streamSimple.mock.calls[0]?.[2]?.cacheRetention).toBe('long');
    expect(disabled.streamSimple.mock.calls[0]?.[2]?.cacheRetention).toBe('none');
  });
  it('performs an auxiliary decision and wakes a second turn at the real native settled boundary', async () => {
    const streamSimple = vi.fn<ModelRuntime['streamSimple']>(() => {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        ...response('stop'),
        content: [{ type: 'text', text: 'Work evidence recorded.' }],
      };
      stream.push({ type: 'start', partial: message });
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end();
      return stream;
    });
    const candidate: PoServerBundleEntry = {
      packageName: '@test/idle-checker',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await fixture([], {
      candidates: [candidate],
      streamSimple,
    });
    const observations: Array<{
      isIdle: boolean;
      hasPendingMessages: boolean;
    }> = [];
    await mountOwned(current.context, candidate, (host) => {
      host.registerHook({
        event: 'agent_settled',
        async handle(_event, execution) {
          observations.push(await execution.session.activity());
          const decision = await execution.toolCompletion!.complete(`${model.provider}/${model.id}`, {
            systemPrompt: 'Evaluate recorded evidence.',
            input: JSON.stringify(await execution.session.entries()),
            maxTokens: 128,
            tools,
          });
          await execution.session.appendCustomEntry('test-private-decision', decision);
          if (observations.length === 1) await execution.session.admitPrompt!('Continue verification.', 'prompt');
        },
      });
    });
    await current.host.activatePackages([candidate.packageName]);
    const complete = vi.spyOn(current.runtime, 'completeModel').mockResolvedValue(response());
    await current.session.prompt('Start work.');
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(2));
    expect(streamSimple).toHaveBeenCalledTimes(2);
    // Synthetic settlement fences external operations, but no model run is active here.
    expect(observations).toEqual([
      { isIdle: true, hasPendingMessages: false },
      { isIdle: true, hasPendingMessages: false },
    ]);
    expect(current.host.toolSurface.readSurface().tools.some((tool) => tool.name === 'private_decision')).toBe(false);
    await vi.waitFor(async () =>
      expect(await current.session.activity()).toEqual({
        isIdle: true,
        hasPendingMessages: false,
      }),
    );
  });

  it('preserves a model error as a native assistant message without presenting a successful reply', async () => {
    const streamSimple = vi.fn<ModelRuntime['streamSimple']>(() => {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        ...response('error'),
        content: [],
        errorMessage: 'Model request blocked: headless capability preparation is not ready.',
      };
      stream.push({ type: 'start', partial: message });
      stream.push({ type: 'error', reason: 'error', error: message });
      stream.end();
      return stream;
    });
    const current = await fixture([], { streamSimple });
    await current.host.activatePackages([]);
    const frames: Array<{ type?: string; message?: unknown }> = [];
    current.runtime.onPresentationFrame((frame) => frames.push(frame));

    await current.session.admitPrompt!('Voice transcript', undefined, 'operator');
    await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({ type: 'agent_settled' })));
    expect(streamSimple).toHaveBeenCalledOnce();
    expect(frames).toContainEqual(
      expect.objectContaining({
        type: 'message_end',
        message: expect.objectContaining({
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: 'Model request blocked: headless capability preparation is not ready.',
        }),
      }),
    );
  });

  it('passes private tools through the auxiliary model request without registering them on either agent surface', async () => {
    const current = await fixture();
    const auxiliary = current.host.host!.context.toolCompletion!;
    const signal = new AbortController().signal;
    const request = {
      systemPrompt: 'Private checker',
      input: 'Execution evidence',
      maxTokens: 128,
      tools,
      thinkingLevel: 'medium' as const,
      signal,
    };
    await expect(auxiliary.complete(`${model.provider}/${model.id}`, request)).rejects.toThrow('not ready');
    await current.host.activatePackages([]);
    const complete = vi.spyOn(current.runtime, 'completeModel').mockResolvedValue(response());
    await expect(auxiliary.complete(`${model.provider}/${model.id}`, request)).resolves.toEqual({
      toolCalls: [
        {
          type: 'toolCall',
          id: 'private-call',
          name: 'private_decision',
          arguments: { evidence: 'verified' },
        },
      ],
      usage: response().usage,
    });
    expect(complete).toHaveBeenCalledWith(
      model,
      {
        systemPrompt: 'Private checker',
        messages: [
          {
            role: 'user',
            content: 'Execution evidence',
            timestamp: expect.any(Number),
          },
        ],
        tools,
      },
      expect.objectContaining({ signal, maxTokens: 128, maxRetries: 0, reasoningEffort: 'none' }),
    );
    expect(current.host.toolSurface.readSurface().tools.some((tool) => tool.name === 'private_decision')).toBe(false);
    expect(current.host.mcpSurface.readSurface().tools.some((tool) => tool.name === 'private_decision')).toBe(false);
    await expect(
      current.host.host!.context.textCompletion!.complete(`${model.provider}/${model.id}`, request),
    ).resolves.toBe('Private response');
    expect(complete.mock.calls.at(-1)?.[1].tools).toBeUndefined();
  });

  it('uses auxiliary reasoning only when requested and supported by the selected model', async () => {
    const current = await fixture();
    await current.host.activatePackages([]);
    const registry = await vi.mocked(ModelRuntime.create).mock.results.at(-1)!.value;
    vi.spyOn(registry, 'getModel').mockReturnValue({ ...model, reasoning: true });
    const complete = vi.mocked(registry.complete).mockResolvedValue(response());
    const auxiliary = current.host.host!.context.toolCompletion!;
    const reference = `${model.provider}/${model.id}`;
    const request = { systemPrompt: 'Decide.', input: 'Evidence', maxTokens: 128, tools };

    await auxiliary.complete(reference, { ...request, thinkingLevel: 'medium' });
    expect(complete.mock.lastCall?.[2]).toMatchObject({ reasoningEffort: 'medium' });
    await auxiliary.complete(reference, request);
    expect(complete.mock.lastCall?.[2]).toMatchObject({ reasoningEffort: 'none' });
  });

  it('sends auxiliary images as image parts, and refuses bad ones before the model is called', async () => {
    const current = await fixture();
    await current.host.activatePackages([]);
    const complete = vi.spyOn(current.runtime, 'completeModel').mockResolvedValue(response());
    const auxiliary = current.host.host!.context.toolCompletion!;
    const reference = `${model.provider}/${model.id}`;
    const request = { systemPrompt: 'Look', input: 'The field', maxTokens: 128, tools };
    const image = { data: 'aW1n', mimeType: 'image/jpeg' };
    await expect(auxiliary.complete(reference, { ...request, images: [image] })).rejects.toThrow(
      'Model does not accept images',
    );
    model.input.push('image');
    try {
      await auxiliary.complete(reference, { ...request, images: [image] });
      expect(complete.mock.calls.at(-1)?.[1].messages[0]).toMatchObject({
        role: 'user',
        content: [
          { type: 'text', text: 'The field' },
          { type: 'image', data: 'aW1n', mimeType: 'image/jpeg' },
        ],
      });
      const calls = complete.mock.calls.length;
      await expect(
        auxiliary.complete(reference, { ...request, images: [{ data: 'aW1n', mimeType: 'image/gif' }] }),
      ).rejects.toThrow('Unsupported image type');
      await expect(
        auxiliary.complete(reference, { ...request, images: [{ data: 'A'.repeat(7_000_004), mimeType: 'image/png' }] }),
      ).rejects.toThrow('exceeds 5 MiB');
      await expect(auxiliary.complete(reference, { ...request, images: Array(5).fill(image) })).rejects.toThrow(
        'At most 4 images',
      );
      expect(complete.mock.calls).toHaveLength(calls);
      const story = { ...request, imageBudget: 'story-frames' as const, maxTokens: 12288 };
      await auxiliary.complete(reference, { ...story, images: Array(8).fill(image) });
      expect(complete.mock.lastCall?.[2]?.maxTokens).toBe(model.maxTokens);
      await expect(auxiliary.complete(reference, { ...story, images: Array(9).fill(image) })).rejects.toThrow(
        'At most 8',
      );
      await expect(
        auxiliary.complete(reference, { ...story, images: Array(8).fill({ ...image, data: 'A'.repeat(4400000) }) }),
      ).rejects.toThrow('24 MiB');
      const steps = { ...request, imageBudget: 'steps' as const };
      await auxiliary.complete(reference, { ...steps, images: [{ ...image, caption: 'state of step 1' }, image] });
      expect(complete.mock.lastCall?.[1].messages[0]).toMatchObject({
        content: [
          { type: 'text', text: 'The field' },
          { type: 'text', text: 'state of step 1' },
          { type: 'image', data: 'aW1n' },
          { type: 'image', data: 'aW1n' },
        ],
      });
      await auxiliary.complete(reference, { ...steps, images: Array(41).fill(image) });
      await expect(auxiliary.complete(reference, { ...steps, images: Array(42).fill(image) })).rejects.toThrow(
        'At most 41',
      );
      // Without images the request stays plain text.
      await auxiliary.complete(reference, request);
      expect(complete.mock.calls.at(-1)?.[1].messages[0]).toMatchObject({ content: 'The field' });
    } finally {
      model.input.pop();
    }
  });
  async function goalRequest() {
    const current = await fixture();
    await current.host.activatePackages([]);
    const {
      runtime,
      platform: { sessions },
    } = current;
    const { id: conversationId } = runtime.lane;
    const controller = new AbortController();
    let resolve!: (value: AssistantMessage) => void;
    const provider = vi.spyOn(runtime, 'completeModel').mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const pending = current.host.host!.context.toolCompletion!.complete(model.provider + '/' + model.id, {
      systemPrompt: 'Check',
      input: 'Data',
      maxTokens: 128,
      tools,
      signal: controller.signal,
      goalCheck: { goalId: 'original', conversationId: runtime.conversationId },
    });
    await vi.waitFor(() => expect(provider).toHaveBeenCalledOnce());
    const check = async (discarded: boolean) => {
      const storage = await sessions.openReadOnly(runtime.sessionId, BACKGROUND_CONTEXT);
      try {
        const { items } = await storage.scanEntries({ conversationId }, 100, undefined, BACKGROUND_CONTEXT);
        expect(items.filter((item) => item.kind === 'po.usage')).toHaveLength(0);
        expect(
          await createResumeSnapshots(storage).snapshots.tokens(conversationId, ['goal-check'], BACKGROUND_CONTEXT),
        ).toEqual({ available: true, totalTokens: 2 });
        expect(items.filter((item) => item.kind === 'goal-check')).toMatchObject([
          {
            data: {
              goalId: 'original',
              discarded,
              usage: { totalTokens: 2 },
              toolCalls: [{ name: 'private_decision' }],
            },
          },
        ]);
      } finally {
        await storage.close(BACKGROUND_CONTEXT);
      }
    };
    return { ...current, sessions, pending, controller, resolve, check };
  }
  it('settles Goal usage before rejecting an ignored abort on the original lane', async () => {
    const test = await goalRequest();
    await test.runtime.navigateTree(null);
    test.controller.abort();
    test.resolve(response());
    await expect(test.pending).rejects.toMatchObject({ name: 'AbortError' });
    await test.check(true);
    expect(await test.session.entries({ customType: 'goal-check' })).toHaveLength(0);
  });
  it('rejects stale Goal usage decisions even without an abort', async () => {
    const test = await goalRequest();
    await test.runtime.navigateTree(null);
    test.resolve(response());
    await expect(test.pending).rejects.toThrow('conversation changed');
    await test.check(true);
  });
  it('settles Goal usage after bounded shutdown without reopening the runtime', async () => {
    const test = await goalRequest();
    const create = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
    await test.host.dispose();
    await expect(test.runtime.exited).resolves.toBe(0);
    test.controller.abort();
    test.resolve(response());
    await expect(test.pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(create).not.toHaveBeenCalled();
    await test.check(true);
    await expect(test.session.appendCustomEntryOnce!('fixture', {}, 'after')).rejects.toThrow('closed');
  }, 3000);
  it.each([true, false])('deduplicates Goal usage before and after closure (close first: %s)', async (closeFirst) => {
    const test = await goalRequest();
    test.resolve(response());
    const result = await test.pending;
    if (closeFirst) await test.host.dispose();
    const first = result.settleGoalUsage!(false);
    expect(result.settleGoalUsage!(true)).toBe(first);
    await first;
    await test.host.dispose();
    expect(result.settleGoalUsage!(true)).toBe(first);
    await test.check(closeFirst);
  });
  it.each(['busy', 'missing', 'unsupported', 'replaced', 'append'])(
    'reports redacted Goal usage failure for %s without retry',
    async (reason) => {
      const test = await goalRequest();
      const {
        sessions,
        runtime: { sessionId },
      } = test;
      const report = vi.spyOn(console, 'log').mockImplementation(() => {});
      await test.host.dispose();
      const writer =
        reason === 'busy' ? await sessions.open({ sessionId, existing: true }, BACKGROUND_CONTEXT) : undefined;
      if (reason === 'missing' || reason === 'replaced') await sessions.remove!(sessionId, BACKGROUND_CONTEXT);
      if (reason === 'replaced')
        await (await sessions.open({ sessionId }, BACKGROUND_CONTEXT)).release(BACKGROUND_CONTEXT);
      if (reason === 'unsupported') delete sessions.openExclusiveExisting;
      if (reason === 'append') {
        const open = sessions.openExclusiveExisting!.bind(sessions);
        vi.spyOn(sessions, 'openExclusiveExisting').mockImplementationOnce(async (id, ctx) => {
          const lease = await open(id, ctx);
          vi.spyOn(lease.storage, 'commit').mockRejectedValueOnce(new Error('sensitive provider data'));
          return lease;
        });
      }
      try {
        test.resolve(response());
        await expect(test.pending).rejects.toThrow('Goal usage settlement could not be confirmed.');
        expect(report.mock.calls).toEqual([[expect.any(String), 'Goal usage settlement could not be confirmed.']]);
        if (reason === 'append') expect(sessions.openExclusiveExisting).toHaveBeenCalledOnce();
        if (reason === 'missing') expect(await sessions.list(BACKGROUND_CONTEXT)).toEqual([]);
      } finally {
        await writer?.release(BACKGROUND_CONTEXT);
      }
      if (reason !== 'missing') expect(await sessions.remove!(sessionId, BACKGROUND_CONTEXT)).toBe('removed');
    },
  );
  it('guards auxiliary tool requests independently of missing and stale main prompts', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: 'inventory',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: false,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
    const current = await fixture([], { candidates: [candidate] });
    await mountOwned(current.context, candidate, (owner) => {
      owner.registerResource({ name: 'context', kind: 'context', required: true, read: () => 'context' });
    });
    await current.host.activatePackages([candidate.packageName]);
    const options = createRuntime.mock.calls.at(-1)![0];
    const registry = await vi.mocked(ModelRuntime.create).mock.results[0]!.value;
    const complete = vi.mocked(registry.complete).mockResolvedValue(response());
    const host = current.host.host!;
    const ask = (fast = true) =>
      host.context.toolCompletion!.complete(`${model.provider}/${model.id}`, {
        ...(fast ? { purpose: 'fast-computer-use' as const } : {}),
        systemPrompt: 'Control',
        input: '<heard>Open settings</heard>',
        maxTokens: 128,
        tools,
      });
    const main = () => options.guardModelRequest!({});
    expect(main).toThrow('Required model context');
    await ask();
    await expect(ask(false)).rejects.toThrow('Required model context');
    await (options.systemPrompt as () => Promise<unknown>)();
    expect(main).not.toThrow();
    await host.select({ state: { mode: ['plan'] } });
    expect(main).toThrow('Selection changed');
    await ask();
    await expect(ask(false)).rejects.toThrow('Selection changed');
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it('continues an auxiliary conversation with every earlier message unchanged', async () => {
    const current = await fixture();
    await current.host.activatePackages([]);
    const complete = vi.spyOn(current.runtime, 'completeModel').mockImplementation(async () => response());
    const ask = (input: string, id: string, turns: number, signal?: AbortSignal) =>
      current.host.host!.context.toolCompletion!.complete(`${model.provider}/${model.id}`, {
        systemPrompt: 'Decide',
        input,
        maxTokens: 128,
        tools,
        conversation: { id, turns },
        ...(signal ? { signal } : {}),
      });
    const sent = (call: number) => complete.mock.calls[call]![1].messages;
    await ask('first', 'lane', 0);
    await ask('second', 'lane', 1);
    expect(sent(0).map(({ role }) => role)).toEqual(['user']);
    expect(sent(1).map(({ role }) => role)).toEqual(['user', 'assistant', 'toolResult', 'user']);
    // The provider only serves an exact prefix from its cache.
    expect(JSON.stringify(sent(1).slice(0, 1))).toBe(JSON.stringify(sent(0)));
    expect(complete.mock.calls.map(([, , options]) => options?.sessionId)).toEqual(['lane', 'lane']);

    // A failed request adds nothing.
    complete.mockResolvedValueOnce(response('error'));
    await expect(ask('failed', 'lane', 2)).rejects.toThrow();
    await ask('third', 'lane', 2);
    expect(sent(3)).toHaveLength(7);
    expect(JSON.stringify(sent(3))).not.toContain('failed');
    expect(JSON.stringify(sent(3).slice(0, 4))).toBe(JSON.stringify(sent(1)));

    // A caller that lost count must start over instead of continuing the wrong one.
    await expect(ask('late', 'lane', 1)).rejects.toMatchObject({ code: 'CONVERSATION_LOST' });
    await expect(ask('unknown', 'other', 3)).rejects.toMatchObject({ code: 'CONVERSATION_LOST' });
    expect(complete).toHaveBeenCalledTimes(4);
    await ask('again', 'lane', 0);
    expect(sent(4)).toHaveLength(1);

    // Only a few are held. The one that answered longest ago goes first.
    for (let lane = 0; lane < 8; lane++) await ask('new', 'lane-' + lane, 0);
    await expect(ask('forgotten', 'lane', 1)).rejects.toMatchObject({ code: 'CONVERSATION_LOST' });
    await expect(ask('kept', 'lane-7', 1)).resolves.toMatchObject({ toolCalls: [{ name: 'private_decision' }] });
  });

  it('records auxiliary usage only when requested, once per text or tool response', async () => {
    const current = await fixture();
    await current.host.activatePackages([]);
    vi.spyOn(current.runtime, 'completeModel').mockResolvedValue(response());
    const usage = vi.spyOn(current.runtime, 'recordUsage').mockResolvedValue('usage-entry');
    const reference = `${model.provider}/${model.id}`;
    const request = { systemPrompt: 'Transform', input: 'Data', maxTokens: 128, tools };
    await current.host.host!.context.toolCompletion!.complete(reference, request);
    await current.host.host!.context.textCompletion!.complete(reference, request);
    expect(usage).not.toHaveBeenCalled();
    await current.host.host!.context.toolCompletion!.complete(reference, { ...request, recordUsage: true });
    await current.host.host!.context.textCompletion!.complete(reference, { ...request, recordUsage: true });
    expect(usage).toHaveBeenCalledTimes(2);
    expect(usage).toHaveBeenLastCalledWith(response().usage, {
      details: { purpose: 'auxiliary_completion', model: reference },
    });
  });

  it.each(['error', 'aborted', 'length'] as const)(
    'records paid usage before rejecting %s results',
    async (stopReason) => {
      const current = await fixture();
      await current.host.activatePackages([]);
      vi.spyOn(current.runtime, 'completeModel').mockResolvedValue(response(stopReason));
      const usage = vi.spyOn(current.runtime, 'recordUsage').mockResolvedValue('usage-entry');
      const reference = `${model.provider}/${model.id}`;
      const request = { systemPrompt: 'Transform', input: 'Data', maxTokens: 128, tools, recordUsage: true };
      await expect(current.host.host!.context.toolCompletion!.complete(reference, request)).rejects.toThrow();
      await expect(current.host.host!.context.textCompletion!.complete(reference, request)).rejects.toThrow();
      expect(usage).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['error', 'aborted', 'length'] as const)(
    'rejects an auxiliary %s outcome instead of treating it as a decision',
    async (stopReason) => {
      const current = await fixture();
      await current.host.activatePackages([]);
      vi.spyOn(current.runtime, 'completeModel').mockResolvedValue(response(stopReason));
      await expect(
        current.host.host!.context.toolCompletion!.complete(`${model.provider}/${model.id}`, {
          systemPrompt: 'Private checker',
          input: 'Execution evidence',
          maxTokens: 128,
          tools,
        }),
      ).rejects.toThrow();
    },
  );

  it('waits for an in-flight reselect instead of refusing an auxiliary request', async () => {
    const current = await fixture();
    await current.host.activatePackages([]);
    vi.spyOn(current.runtime, 'completeModel').mockResolvedValue(response());
    // A contribution change queues a reselect and marks the host unready until it lands.
    const reselect = current.host.host!.select({});
    expect(current.host.host!.status.ready).toBe(false);
    await expect(
      current.host.host!.context.toolCompletion!.complete(`${model.provider}/${model.id}`, {
        systemPrompt: 'Goal check',
        input: 'Evidence',
        maxTokens: 128,
        tools,
      }),
    ).resolves.toMatchObject({ toolCalls: [{ name: 'private_decision' }] });
    await reselect;
  });

  it('honors cancellation before a private request reaches the model', async () => {
    const current = await fixture();
    await current.host.activatePackages([]);
    const complete = vi.spyOn(current.runtime, 'completeModel').mockResolvedValue(response());
    const controller = new AbortController();
    controller.abort();
    await expect(
      current.host.host!.context.toolCompletion!.complete(`${model.provider}/${model.id}`, {
        systemPrompt: 'Private checker',
        input: 'Execution evidence',
        maxTokens: 128,
        tools,
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(complete).not.toHaveBeenCalled();
  });
});

describe('headless session package surface', () => {
  it('emits both configured MCP declarations with complete schemas in the actual main model request', async () => {
    const parameters = Type.Object(
      {
        query: Type.String({ minLength: 1, description: 'Search expression' }),
        filters: Type.Optional(
          Type.Object({
            tags: Type.Array(Type.String()),
            limit: Type.Integer({ minimum: 1 }),
          }),
        ),
      },
      { additionalProperties: false },
    );
    const declarations = ['personal', 'work'].map((server) => ({
      name: `${server}_search`,
      description: `Search ${server} account`,
      parameters,
    }));
    const streamSimple = vi.fn<ModelRuntime['streamSimple']>(() => {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: 'assistant',
        api: model.api,
        provider: model.provider,
        model: model.id,
        timestamp: Date.now(),
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Done' }],
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      stream.push({ type: 'start', partial: message });
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end();
      return stream;
    });
    const candidate: PoServerBundleEntry = {
      packageName: '@test/direct-mcp',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await fixture([], {
      candidates: [candidate],
      streamSimple,
    });
    await mountOwned(current.context, candidate, (host) => {
      for (const tool of declarations)
        host.registerTool({
          ...tool,
          execute: async () => ({ content: [] }),
        });
    });
    await current.host.activatePackages([candidate.packageName]);
    await current.session.prompt('Inspect available search tools.');
    expect(streamSimple).toHaveBeenCalledOnce();
    // Pi 1.0 carries declarations as transcript tool deltas, not context.tools.
    const emitted = streamSimple.mock.calls[0]![1].messages.flatMap((message) =>
      'toolsAdded' in message ? (message.toolsAdded ?? []) : [],
    );
    expect(emitted.map(({ name }) => name)).toEqual(['personal_search', 'work_search']);
    expect(
      emitted.map(({ name, description, parameters }) => ({
        name,
        description,
        parameters,
      })),
    ).toEqual(declarations);
  });

  it('attributes registered MCP names by exact status mapping, without changing package eligibility', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/mcp-owner',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await fixture([], { candidates: [candidate] });
    await current.context.bind(PO_MCP_STATUS_CONTRACT, {
      generation: 'test',
      getSnapshot: () => ({
        servers: [
          {
            name: 'configured-account',
            state: 'connected',
            tools: ['opaque_registered_name'],
            resourceCount: 0,
          },
        ],
      }),
    });
    await mountOwned(current.context, candidate, (host) => {
      for (const name of ['opaque_registered_name', 'configured_account_not_mcp'])
        host.registerTool({
          name,
          description: 'Complete description',
          parameters: Type.Object({ query: Type.String() }),
          execute: async () => ({ content: [] }),
        });
    });
    await current.host.activatePackages([candidate.packageName]);
    const inventory = current.host.host!.getContextInventory();
    expect(inventory.sources.find((source) => source.kind === 'mcp')).toMatchObject({
      key: 'mcp:configured-account',
      packageName: candidate.packageName,
      tools: [{ name: 'opaque_registered_name', active: true }],
    });
    expect(inventory.sources.find((source) => source.kind === 'extension')?.tools.map((tool) => tool.name)).toEqual([
      'configured_account_not_mcp',
    ]);
    expect(inventory.attribution['configured-account']).toEqual(inventory.attribution[candidate.packageName]);
  });

  it('reloads its packages in place, withdrawing a package that left the set', async () => {
    const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
    const candidate: PoServerBundleEntry = {
      packageName: '@test/reloaded',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: false,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await fixture([], { candidates: [candidate] });
    await mountOwned(current.context, candidate, (host) => {
      host.registerTool({
        name: 'reloaded_tool',
        description: 'Complete description',
        providerDescription: 'Brief',
        promptSnippet: 'Reload sentinel',
        parameters: Type.Object({}),
        execute: async () => ({ content: [] }),
      });
    });
    await current.host.activatePackages([candidate.packageName]);
    const toolNames = () =>
      current.host.host!.getContextInventory().sources.flatMap((source) => source.tools.map((tool) => tool.name));
    expect(toolNames()).toContain('reloaded_tool');
    const host = current.host.host!;
    const render = createRuntime.mock.calls.at(-1)![0].systemPrompt as () => Promise<Record<string, string>>;
    const detail = () => readContextDetail(createNodePlatform(), current.runtime.sessionId, {})!;
    const base = detail();
    expect(base.items).toContainEqual(expect.objectContaining({ itemKind: 'tool', description: 'Brief' }));
    await render();
    const sent = host.inspectPrompt()!;
    const effective = detail();
    expect(sent.stage).toBe('effective');
    expect(effective.projection?.systemPrompt?.stage).toBe('effective');
    await current.host.reloadPackages!([candidate], [candidate.packageName]);
    expect(host.inspectPrompt()!.stage).toBe('base');
    expect(detail().items).toEqual(base.items);
    expect(detail().projection?.requestTokens).toBe(base.projection?.requestTokens);
    await render();
    expect(host.inspectPrompt()!.contributions).toEqual(sent.contributions);
    expect(detail().items).toEqual(effective.items);
    expect(detail().projection?.requestTokens).toBe(effective.projection?.requestTokens);

    await current.host.reloadPackages!([], []);

    expect(toolNames()).not.toContain('reloaded_tool');
    expect(host.inspectPrompt()!.revision).toBeGreaterThan(sent.revision);
    expect(host.readPromptText({ revision: sent.revision, section: 'po-tools' })).toBeUndefined();
    expect(detail().projection?.systemPrompt?.stage).toBe('base');
    expect(JSON.stringify(detail())).not.toContain('Reload sentinel');
    await render();
    expect(detail().projection?.systemPrompt?.stage).toBe('effective');
    expect(JSON.stringify(detail())).not.toContain('Reload sentinel');
  });

  it('publishes effective text and contributor changes without a selection change', async () => {
    const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
    const candidate: PoServerBundleEntry = {
      packageName: '@test/effective',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await fixture([], { candidates: [candidate] });
    let author = 'first';
    let text = 'one';
    await mountOwned(current.context, candidate, (owner) => {
      for (const name of ['first', 'second'])
        owner.registerHook({
          name,
          event: 'before_agent_start',
          handle: (event) =>
            name === author ? { systemPrompt: String(event.systemPrompt) + '\n\n' + text } : undefined,
        });
    });
    await current.host.activatePackages([candidate.packageName]);
    const host = current.host.host!;
    const revision = host.promptCompositionRevision;
    const render = createRuntime.mock.calls.at(-1)![0].systemPrompt as () => Promise<Record<string, string>>;
    const detail = () => readContextDetail(current.platform, current.runtime.sessionId, {})!;
    await render();
    const first = detail();
    text = 'two';
    await render();
    const second = detail();
    expect(second.revision).toBe(first.revision + 1);
    expect(second.items).toContainEqual(
      expect.objectContaining({ itemKind: 'prompt', text: expect.stringContaining('two') }),
    );
    author = 'second';
    await render();
    expect(detail().revision).toBe(second.revision + 1);
    expect(host.inspectPrompt()!.contributions.at(-1)!.owner.name).toBe('second');
    await render();
    expect(detail().revision).toBe(second.revision + 1);
    expect(host.promptCompositionRevision).toBe(revision);
  });

  it('reuses unchanged prompt counts and counts the exact joined text when the shown order changes', async () => {
    const count = await tokenCount.loadTokenCounter();
    const counter = vi.fn(count);
    vi.spyOn(tokenCount, 'loadTokenCounter').mockResolvedValue(counter);
    const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
    const current = await fixture();
    await current.host.activatePackages([]);
    const host = current.host.host!;
    const options = createRuntime.mock.calls.at(-1)![0];
    const render = options.systemPrompt as () => Promise<Record<string, string>>;
    const sections = await render();
    const snapshot = host.inspectPrompt()!;
    expect(host.inspectPrompt()).toBe(snapshot);
    expect(Object.isFrozen(snapshot.contributions[0]!.owner.sources)).toBe(true);
    const keys = snapshot.sections.map(({ key }) => key);
    expect(keys.length).toBeGreaterThan(1);
    counter.mockClear();
    await render();
    options.onSystemPromptOrder!(keys);
    options.onSystemPromptOrder!([...keys, 'unrendered']);
    expect(counter).not.toHaveBeenCalled();

    const reversed = [...keys].reverse();
    const joined = reversed.map((key) => sections[key]).join('\n\n');
    options.onSystemPromptOrder!(reversed);
    options.onSystemPromptOrder!(reversed);
    expect(counter.mock.calls).toEqual([[joined]]);
    const ordered = host.inspectPrompt()!;
    expect(ordered.sections.map(({ key }) => key)).toEqual(reversed);
    expect(ordered.totalTokens).toBe(count(joined));
  });

  it('records prompt contributors and previews without reading resources or rerunning hooks', async () => {
    const counter = vi.fn(await tokenCount.loadTokenCounter());
    vi.spyOn(tokenCount, 'loadTokenCounter').mockResolvedValue(counter);
    const candidate: PoServerBundleEntry = {
      packageName: '@test/prompt',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: false,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
    const streamSimple = vi.fn<ModelRuntime['streamSimple']>(() => {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: 'assistant',
        api: model.api,
        provider: model.provider,
        model: model.id,
        timestamp: 0,
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Done' }],
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end();
      return stream;
    });
    const other = { ...candidate, packageName: '@test/prompt-other' };
    const current = await fixture([], { candidates: [candidate, other], streamSimple });
    let text = 'alpha';
    let rewrite = false;
    const read = vi.fn(() => text);
    const hook = vi.fn((event: Record<string, unknown>) => ({
      systemPrompt: rewrite ? 'replacement' : `${String(event.systemPrompt)}\n\nfirst`,
    }));
    let candidateHost!: PoHeadlessHostService;
    await mountOwned(current.context, candidate, (host) => {
      candidateHost = host;
      host.registerResource({ name: 'same', kind: 'context', read });
      host.registerResource({ name: 'same', kind: 'context', read: () => 'second' });
      host.registerResource({ name: 'empty', kind: 'context', read: () => '' });
      host.registerResource({
        name: 'guide',
        kind: 'skill',
        pinned: true,
        path: '/guide/SKILL.md',
        description: 'Guide',
        read: () => 'body',
      });
      for (const name of ['one', 'two'])
        host.registerTool({
          name,
          description: name,
          parameters: Type.Object({}),
          promptSnippet: `${name}\ncontinued`,
          promptGuidelines: ['shared guideline'],
          execute: async () => ({ content: [] }),
        });
      host.registerHook({ event: 'before_agent_start', name: 'first', handle: hook });
      host.registerHook({
        event: 'before_agent_start',
        name: 'mode',
        when: { attribution: { kind: 'mode', name: 'plan' } },
        handle: (event) => ({ systemPrompt: `${String(event.systemPrompt)}\n\nmode` }),
      });
    });
    await mountOwned(current.context, other, (host) => {
      host.registerTool({
        name: 'three',
        description: 'three',
        parameters: Type.Object({}),
        promptGuidelines: ['shared guideline'],
        execute: async () => ({ content: [] }),
      });
    });
    await current.host.activatePackages([candidate.packageName, other.packageName]);
    const host = current.host.host!;
    const options = createRuntime.mock.calls.at(-1)![0];
    const render = options.systemPrompt as () => Promise<Record<string, string>>;
    const base = host.inspectPrompt()!;
    expect(base.stage).toBe('base');
    expect(hook).not.toHaveBeenCalled();
    const readCount = read.mock.calls.length;
    expect(host.inspectPrompt()).toEqual(base);
    expect(read).toHaveBeenCalledTimes(readCount);
    const assertText = (sections: Record<string, string>) => {
      const snapshot = host.inspectPrompt()!;
      expect(
        snapshot.sections
          .map(({ key }) => host.readPromptText({ revision: snapshot.revision, section: key }))
          .join('\n\n'),
      ).toBe(Object.values(sections).filter(Boolean).join('\n\n'));
      return snapshot;
    };
    const sections = await render();
    const snapshot = assertText(sections);
    expect(snapshot.stage).toBe('effective');
    expect(snapshot.sections.find(({ key }) => key === 'po-mode-plan')?.placement).toBe('request-tail');
    expect(snapshot.sections.some(({ key }) => key === 'po-context-empty')).toBe(false);
    expect(
      snapshot.contributions.filter(({ owner }) => owner.kind === 'resource' && owner.name === 'same'),
    ).toHaveLength(2);
    expect(
      snapshot.contributions
        .filter(({ section }) => section === 'po-tools')
        .map(({ id }) => host.readPromptText({ revision: snapshot.revision, contribution: id })),
    ).toEqual(['- one: one\ncontinued', '- two: two\ncontinued', '- shared guideline']);
    const shared = snapshot.contributions.find(({ attribution }) => attribution === 'shared')!;
    expect(host.readPromptText({ revision: snapshot.revision, contribution: shared.id })).toBe('- shared guideline');
    expect(shared.owner.sources).toEqual([candidate.packageName, other.packageName]);
    const appended = snapshot.contributions.find(({ owner }) => owner.name === 'first')!;
    expect(appended.owner.sources).toEqual([candidate.packageName]);
    expect(appended.tokens).toBe((await tokenCount.loadTokenCounter())('first'));
    expect(host.readPromptText({ revision: snapshot.revision, contribution: appended.id })).toBe('first');
    const beforeReads = read.mock.calls.length;
    const beforeHooks = hook.mock.calls.length;
    const preview = host.previewPrompt({
      revision: snapshot.revision,
      changes: [{ contribution: appended.id, operation: 'replace', text: 'different' }],
    })!;
    expect(preview.firstChangedCommitted).toBe('po-hooks');
    expect(preview.tailOnly).toBe(false);
    expect(
      host.previewPrompt({
        revision: snapshot.revision,
        changes: [{ contribution: appended.id, operation: 'replace' }],
      })?.rejected,
    ).toHaveLength(1);
    const tail = snapshot.contributions.find(({ section }) => section === 'po-mode-plan')!;
    expect(
      host.previewPrompt({ revision: snapshot.revision, changes: [{ contribution: tail.id, operation: 'exclude' }] })
        ?.tailOnly,
    ).toBe(true);
    expect(host.inspectPrompt()).toEqual(snapshot);
    expect(host.readPromptText({ revision: snapshot.revision, section: 'po-hooks' })).toBe(sections['po-hooks']);
    expect(read).toHaveBeenCalledTimes(beforeReads);
    expect(hook).toHaveBeenCalledTimes(beforeHooks);
    text = 'beta';
    counter.mockClear();
    const updated = await render();
    const next = assertText(updated);
    expect(read.mock.calls.length).toBeGreaterThan(beforeReads);
    expect(hook).toHaveBeenCalledTimes(beforeHooks + 1);
    expect(counter).not.toHaveBeenCalledWith(sections['po-tools']);
    expect(counter).toHaveBeenCalledWith(Object.values(updated).filter(Boolean).join('\n\n'));
    expect(next.sections.find(({ key }) => key === 'po-tools')).toEqual({
      ...snapshot.sections.find(({ key }) => key === 'po-tools'),
      changed: false,
    });
    expect(next.sections.find(({ key }) => key === 'po-context-same')).toMatchObject({
      changed: true,
      tokens: snapshot.sections.find(({ key }) => key === 'po-context-same')!.tokens,
    });
    expect(host.readPromptText({ revision: snapshot.revision, section: 'po' })).toBeUndefined();
    expect(host.previewPrompt({ revision: snapshot.revision, changes: [] })).toBeUndefined();
    await current.runtime.prompt('Inspect the prompt');
    const sent = host.inspectPrompt()!;
    const sentSections = streamSimple.mock.calls[0]![1].messages.flatMap((message) =>
      message.role === 'system'
        ? Object.entries(message.sections ?? {}).filter(([key]) => key !== 'context-entry-ids')
        : [],
    );
    expect(sentSections.map(([key]) => key)).toEqual(sent.sections.map(({ key }) => key));
    expect(sentSections.map(([, value]) => value).join('\n\n')).toBe(
      sent.sections.map(({ key }) => host.readPromptText({ revision: sent.revision, section: key })).join('\n\n'),
    );
    // The same package contributes again after it started.
    candidateHost.registerResource({ name: 'late', kind: 'context', read: () => 'late context' });
    await current.runtime.prompt('Inspect the updated order');
    const ordered = host.inspectPrompt()!;
    const visible = new Map<string, string>();
    for (const message of streamSimple.mock.calls[1]![1].messages) {
      if (message.role !== 'system') continue;
      for (const [key, value] of Object.entries(message.sections ?? {})) {
        if (key === 'context-entry-ids') continue;
        if (value === null) visible.delete(key);
        else visible.set(key, value);
      }
    }
    expect([...visible.keys()]).toEqual(ordered.sections.map(({ key }) => key));
    expect(ordered.sections.findIndex(({ key }) => key === 'po-context-late')).toBeGreaterThan(
      ordered.sections.findIndex(({ key }) => key === 'po-hooks'),
    );
    expect([...visible.values()].join('\n\n')).toBe(
      ordered.sections.map(({ key }) => host.readPromptText({ revision: ordered.revision, section: key })).join('\n\n'),
    );
    rewrite = true;
    const rewritten = assertText(await render());
    expect(rewritten.sections.map(({ key }) => key)).toEqual(['po']);
    expect(rewritten.removed).toContain('po-context-same');
    expect(
      rewritten.contributions
        .filter(({ operation }) => operation === 'base')
        .every(({ attribution, span }) => attribution === 'unavailable' && span === null),
    ).toBe(true);
    const replacement = rewritten.contributions.find(({ operation }) => operation === 'rewrite')!;
    expect(host.readPromptText({ revision: rewritten.revision, contribution: replacement.id })).toBe('replacement');
    expect(
      host.previewPrompt({
        revision: rewritten.revision,
        changes: [{ contribution: rewritten.contributions[0]!.id, operation: 'exclude' }],
      })?.rejected,
    ).toHaveLength(1);
  });

  it('gives each mode, skill and context resource its own section, so a toggle changes only its own', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/mode-prompt',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: false,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
    const current = await fixture([], { candidates: [candidate] });
    await mountOwned(current.context, candidate, (host) => {
      const append = (text: string) => async (event: Record<string, unknown>) => ({
        systemPrompt: `${String(event.systemPrompt)}\n\n${text}`,
      });
      host.registerHook({
        when: { state: { mode: 'plan' }, attribution: { kind: 'mode', name: 'plan' } },
        event: 'before_agent_start',
        handle: append('PLAN MODE ACTIVE'),
      });
      host.registerHook({ event: 'before_agent_start', handle: append('artifact facts') });
      host.registerResource({
        when: { state: { mode: 'plan' } },
        name: 'plan-board',
        kind: 'context',
        read: () => 'PLAN BOARD',
      });
      host.registerResource({ name: 'empty-board', kind: 'context', read: () => '' });
      host.registerResource({
        when: { state: { mode: 'plan' } },
        name: 'plan-empty',
        kind: 'context',
        read: () => '',
      });
      host.registerResource({
        when: { state: { mode: 'plan' } },
        name: 'plan-guide',
        kind: 'skill',
        description: 'Plan guide',
        path: '/plan/SKILL.md',
        pinned: true,
        read: () => '# Plan guide',
      });
    });
    await current.host.activatePackages([candidate.packageName]);
    const options = createRuntime.mock.calls.at(-1)![0];
    const sections = options.systemPrompt as () => Promise<Record<string, string>>;
    const listed = options.systemPromptSections as () => readonly string[];
    const toggle = (values: string[]) => current.host.host!.changeSelection({ axis: 'state', key: 'mode', values });
    const planned = ['po-context-plan-board', 'po-skill-plan-guide'];
    // Mode text is never a committed section: it rides each request's tail.
    expect(options.isTailSection?.('po-mode-plan')).toBe(true);
    expect(options.isTailSection?.('po-hooks')).toBe(false);

    const off = await sections();
    expect(off['po-hooks']).toBe('artifact facts');
    // A resource with nothing to say gets no section.
    expect(off).not.toHaveProperty('po-context-empty-board');
    expect(listed()).toEqual(expect.not.arrayContaining(planned));
    await toggle(['plan']);
    expect(listed()).toEqual(expect.arrayContaining(planned));
    expect(listed()).not.toContain('po-mode-plan');
    const on = await sections();
    expect(on).toEqual({
      ...off,
      'po-mode-plan': 'PLAN MODE ACTIVE',
      'po-context-plan-board': 'PLAN BOARD',
      'po-skill-plan-guide': expect.stringContaining('<name>plan-guide</name>'),
    });
    await toggle([]);
    expect(await sections()).toEqual(off);
  });

  it('keeps request-tail context inspectable without committing or writing its text to context detail', async () => {
    const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
    const candidate: PoServerBundleEntry = {
      packageName: '@test/private-context',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: false,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await fixture([], { candidates: [candidate] });
    await mountOwned(current.context, candidate, (host) => {
      host.registerResource({
        name: 'private',
        kind: 'context',
        requestTail: true,
        read: () => 'PRIVATE CONTEXT SENTINEL',
      });
    });
    await current.host.activatePackages([candidate.packageName]);
    const host = current.host.host!;
    const options = createRuntime.mock.calls.at(-1)![0];
    const render = options.systemPrompt as () => Promise<Record<string, string>>;
    const sections = await render();
    expect(sections['po-tail-context-private']).toBe('PRIVATE CONTEXT SENTINEL');
    expect(options.isTailSection?.('po-tail-context-private')).toBe(true);
    expect((options.systemPromptSections as () => readonly string[])()).not.toContain('po-tail-context-private');
    const snapshot = host.inspectPrompt()!;
    expect(snapshot.sections).toContainEqual(
      expect.objectContaining({ key: 'po-tail-context-private', placement: 'request-tail' }),
    );
    expect(snapshot.contributions).toContainEqual(expect.objectContaining({ section: 'po-tail-context-private' }));
    expect(host.readPromptText({ revision: snapshot.revision, section: 'po-tail-context-private' })).toBe(
      'PRIVATE CONTEXT SENTINEL',
    );
    const detail = readContextDetail(createNodePlatform(), current.runtime.sessionId, {});
    expect(detail).toBeDefined();
    expect(JSON.stringify(detail)).not.toContain('PRIVATE CONTEXT SENTINEL');
    expect(JSON.stringify(await current.runtime.readEntries())).not.toContain('PRIVATE CONTEXT SENTINEL');
  });

  it('keeps request-tail context out of before_agent_start hooks, so a rewriting hook cannot commit it', async () => {
    const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
    const candidate: PoServerBundleEntry = {
      packageName: '@test/private-rewrite',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: false,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const received: string[] = [];
    const current = await fixture([], { candidates: [candidate] });
    await mountOwned(current.context, candidate, (host) => {
      host.registerResource({
        name: 'private',
        kind: 'context',
        requestTail: true,
        read: () => 'PRIVATE TAIL SENTINEL',
      });
      host.registerHook({
        event: 'before_agent_start',
        name: 'rewrite',
        handle: (event) => {
          received.push(String(event.systemPrompt));
          return { systemPrompt: `REWRITTEN\n${String(event.systemPrompt)}` };
        },
      });
    });
    await current.host.activatePackages([candidate.packageName]);
    const options = createRuntime.mock.calls.at(-1)![0];
    const sections = await (options.systemPrompt as () => Promise<Record<string, string>>)();
    expect(received.length).toBeGreaterThan(0);
    for (const prompt of received) expect(prompt).not.toContain('PRIVATE TAIL SENTINEL');
    expect(sections.po).toContain('REWRITTEN');
    const committed = Object.entries(sections).filter(([key]) => !options.isTailSection?.(key));
    expect(JSON.stringify(committed)).not.toContain('PRIVATE TAIL SENTINEL');
    expect(sections['po-tail-context-private']).toBe('PRIVATE TAIL SENTINEL');
  });
  it('propagates onRequestDispatch only on prompt reads for non-empty requestTail context resources', async () => {
    const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
    const candidate: PoServerBundleEntry = {
      packageName: '@test/tail-dispatch',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: false,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const seenHooks: boolean[] = [];
    const callback = vi.fn();
    const blankCallback = vi.fn();
    const failingCallback = vi.fn();
    let shouldFail = false;
    const current = await fixture([], { candidates: [candidate] });
    await mountOwned(current.context, candidate, (host) => {
      host.registerResource({
        name: 'reminder',
        kind: 'context',
        requestTail: true,
        read: (execution) => {
          seenHooks.push(typeof execution.onRequestDispatch === 'function');
          if (shouldFail) {
            execution.onRequestDispatch?.(failingCallback);
            throw new Error('boom');
          }
          execution.onRequestDispatch?.(callback);
          return 'Context is 42% full.';
        },
      });
      host.registerResource({
        name: 'blank-tail',
        kind: 'context',
        requestTail: true,
        read: (execution) => {
          execution.onRequestDispatch?.(blankCallback);
          return '';
        },
      });
    });
    await current.host.activatePackages([candidate.packageName]);
    // Apply phase must not supply onRequestDispatch.
    expect(seenHooks).toEqual([false]);

    const host = current.host.host!;
    // Switch/speculative readResources without collector must not supply onRequestDispatch.
    await host.readResources();
    expect(seenHooks.at(-1)).toBe(false);

    const options = createRuntime.mock.calls.at(-1)![0];
    const collected: (() => void)[] = [];
    const render = options.systemPrompt as (
      toolContext: unknown,
      ctx: unknown,
      committed: undefined,
      onDispatch: (cb: () => void) => void,
    ) => Promise<Record<string, string>>;
    const sections = await render(undefined, undefined, undefined, (cb) => collected.push(cb));
    expect(seenHooks.at(-1)).toBe(true);
    expect(sections['po-tail-context-reminder']).toBe('Context is 42% full.');
    // Only the non-empty, succeeding requestTail resource registers its callback; nothing fires yet.
    expect(collected).toEqual([callback]);
    expect(callback).not.toHaveBeenCalled();
    expect(blankCallback).not.toHaveBeenCalled();

    // Failing read does not leak its callback.
    shouldFail = true;
    const afterFailure: (() => void)[] = [];
    await render(undefined, undefined, undefined, (cb) => afterFailure.push(cb));
    expect(afterFailure).toEqual([]);
    expect(failingCallback).not.toHaveBeenCalled();
  });
  it('lists one key per skill and context resource, numbering a context name two packages share', () => {
    const resource = (name: string, kind: 'skill' | 'context' | 'prompt') => ({ source: 'p', name, kind, text: name });
    expect(
      systemPromptSectionKeys([
        resource('a', 'skill'),
        resource('a', 'skill'),
        resource('board', 'context'),
        resource('board', 'context'),
        resource('po/profile_config', 'context'),
      ]),
    ).toEqual([
      'po',
      'po-tools',
      'po-skill-a',
      'po-context-board',
      'po-context-board_2',
      'po-context-po_2f_profile_5f_config',
      'po-session',
      'po-hooks',
    ]);
  });
  it.each([false, true])(
    'composes additive modes and selective exclusions across both tool surfaces (voice=%s)',
    async (voice) => {
      const ordinary = ['read', 'grep', 'edit', 'write', 'bash', 'task', 'subagent', 'intercom', 'ask_user_question'];
      const piNames = ['read', 'ask_user_question', 'pi_question', 'author_tool'];
      const piExecute = vi.fn(async () => ({
        content: [{ type: 'text' as const, text: 'pi' }],
        details: undefined,
      }));
      let changeActiveTools: (() => void) | undefined;
      let active = piNames;
      const piHost: NonNullable<Parameters<typeof fixture>[1]>['piHost'] = ({ onActiveToolsChanged }) => {
        changeActiveTools = onActiveToolsChanged;
        return {
          get tools() {
            return active.map((name) => ({ name, description: name, parameters: Type.Object({}), execute: piExecute }));
          },
          get toolGuidance() {
            return active.map((name) => ({ name, promptGuidelines: [`pi-guidance:${name}`] }));
          },
          skills: [],
          executeTool: piExecute,
          transformContext: async (messages) => messages,
          beforeCompaction: async () => undefined,
          getService: () => undefined,
          load: async () => undefined,
          shutdown: async () => undefined,
        };
      };
      const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
      const candidate: PoServerBundleEntry = {
        packageName: '@test/additive-modes',
        entry: './server.ts',
        module: './server.mjs',
        scopes: ['session'],
        required: true,
        owners: [{ preset: 'test', layer: 'default' }],
      };
      const modes = ['workflow', 'computer-use', 'plan'];
      const current = await fixture([], {
        candidates: [candidate],
        piHost,
        modes: voice ? [...modes, 'voice-auto'] : modes,
      });
      const replaceTools = vi.spyOn(current.runtime, 'replaceTools');
      const execute = vi.fn<PoHeadlessTool['execute']>(async () => ({
        content: [{ type: 'text', text: 'package' }],
      }));
      let packageHost!: PoHeadlessHostService;
      await mountOwned(current.context, candidate, (host) => {
        packageHost = host;
        for (const name of ordinary)
          host.registerTool({
            name,
            description: name,
            parameters: Type.Object({}),
            promptGuidelines: [`package-guidance:${name}`],
            execute,
          });
        for (const [mode, name] of [
          ['workflow', 'list_workflows'],
          ['computer-use', 'computer_state'],
          ['plan', 'write_plan'],
          ['author', 'author_tool'],
        ]) {
          host.registerTool({
            name: name!,
            description: name!,
            parameters: Type.Object({}),
            when: { state: { mode: mode! } },
            execute,
          });
        }
        host.registerToolRestriction({
          when: { state: { mode: 'voice-auto' } },
          excludedTools: ['ask_user_question', 'pi_question'],
        });
      });
      await current.host.activatePackages([candidate.packageName]);
      const names = () => current.host.toolSurface.readSurface().tools.map(({ name }) => name);
      const sections = createRuntime.mock.calls.at(-1)![0].systemPrompt as () => Promise<object>;
      const prompt = async () => Object.values(await sections()).join('\n\n');
      const assertSurface = async (voiceActive: boolean, workflowActive = true) => {
        const expected = [
          ...ordinary.filter((name) => !voiceActive || name !== 'ask_user_question'),
          ...(!voiceActive ? ['pi_question'] : []),
          ...(workflowActive ? ['list_workflows'] : []),
          'computer_state',
          'write_plan',
        ].sort();
        expect(names().sort()).toEqual(expected);
        expect(
          replaceTools.mock.calls
            .at(-1)![0]
            .map(({ name }) => name)
            .sort(),
        ).toEqual(expected);
        const text = await prompt();
        expect(text.includes('package-guidance:ask_user_question')).toBe(!voiceActive);
        expect(text.includes('pi-guidance:pi_question')).toBe(!voiceActive);
        expect(text).not.toContain('pi-guidance:read');
        expect(text).not.toContain('pi-guidance:author_tool');
        const inventory = current.host.host!.getContextInventory();
        const activeTools = inventory.sources.flatMap(({ tools }) => tools.filter((tool) => tool.active));
        expect(activeTools.map(({ name }) => name).sort()).toEqual(expected);
        expect(
          inventory.sources.flatMap(({ tools }) => tools).find(({ name }) => name === 'ask_user_question')?.active,
        ).toBe(!voiceActive);
      };
      await assertSurface(voice);
      await current.host.host!.changeSelection({
        axis: 'state',
        key: 'mode',
        values: modes,
      });
      const previous = current.host.toolSurface.readSurface();
      await assertSurface(false);
      await current.host.host!.changeSelection({
        axis: 'state',
        key: 'mode',
        values: [...modes, 'voice-auto'],
      });
      await assertSurface(true);
      await expect(
        current.host.toolSurface.invokeTool({
          revision: previous.revision,
          name: 'ask_user_question',
          arguments: {},
        }),
      ).rejects.toThrow('changed');
      const snapshot = current.host.toolSurface.readSurface();
      await expect(
        current.host.toolSurface.invokeTool({
          revision: snapshot.revision,
          name: 'ask_user_question',
          arguments: {},
        }),
      ).rejects.toThrow();
      expect(execute).not.toHaveBeenCalled();
      expect(piExecute).not.toHaveBeenCalled();
      await expect(
        current.host.toolSurface.invokeTool({
          revision: snapshot.revision,
          name: 'read',
          arguments: {},
        }),
      ).resolves.toMatchObject({ content: [{ text: 'package' }] });
      const applies = replaceTools.mock.calls.length;
      active = ['read'];
      changeActiveTools?.();
      active = piNames;
      changeActiveTools?.();
      await vi.waitFor(() => expect(replaceTools.mock.calls.length).toBeGreaterThan(applies));
      await assertSurface(true);
      await current.host.host!.changeSelection({
        axis: 'state',
        key: 'mode',
        values: ['computer-use', 'plan', 'voice-auto'],
      });
      await assertSurface(true, false);
      await current.host.host!.changeSelection({
        axis: 'state',
        key: 'mode',
        values: ['computer-use', 'plan'],
      });
      await assertSurface(false, false);
      // The same package registers a restriction after it started.
      packageHost.registerToolRestriction({
        allowedTools: ['read', 'ask_user_question'],
      });
      await current.host.host!.select({});
      expect(names().sort()).toEqual(['ask_user_question', 'read']);
      await current.host.host!.changeSelection({
        axis: 'state',
        key: 'mode',
        values: [...modes, 'voice-auto'],
      });
      expect(names()).toEqual(['read']);
    },
  );
  it('refreshes guidance that reads the applied tool surface before publishing Context', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/applied-surface',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await fixture([], { candidates: [candidate] });
    await mountOwned(current.context, candidate, (host) => {
      const tool = { description: 'test', parameters: Type.Object({}), execute: async () => ({ content: [] }) };
      host.registerTool({ ...tool, name: 'transport' });
      host.registerTool({
        ...tool,
        name: 'discover',
        get promptGuidelines() {
          try {
            return host.toolSurface?.readSurface().tools.some(({ name }) => name === 'transport')
              ? ['Transport available']
              : [];
          } catch {
            return [];
          }
        },
      });
      host.registerToolRestriction({ when: { state: { mode: 'limited' } }, excludedTools: ['transport'] });
    });
    await current.host.activatePackages([candidate.packageName]);
    const text = () => {
      const detail = readContextDetail(createNodePlatform(), current.runtime.sessionId, {})!;
      return detail.items.find((item) => item.itemKind === 'prompt')?.text;
    };
    expect(text()).toContain('Transport available');
    await current.host.host!.changeSelection({ axis: 'state', key: 'mode', values: ['limited'] });
    expect(text()).not.toContain('Transport available');
    await current.host.host!.changeSelection({ axis: 'state', key: 'mode', values: [] });
    expect(text()).toContain('Transport available');
  });

  it('re-applies a live tool description only when it drifted, once per burst, keeping the latest text', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/live-description',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const outcomes: string[] = [];
    const current = await fixture([], {
      candidates: [candidate],
      telemetry: {
        recordError: vi.fn(),
        recordEvent: async (event, attributes) => {
          if (event === 'po_server.tool_surface_refresh' && attributes)
            outcomes.push(String(attributes.trigger) + ':' + String(attributes.outcome));
        },
      },
    });
    const comparisons = () => outcomes.filter((value) => /:(changed|unchanged)$/.test(value));
    const refresh = () => current.host.host!.refreshToolDescriptions();
    await Promise.all(Array.from({ length: 91 }, refresh));
    expect(outcomes.filter((value) => value === 'package:coalesced')).toHaveLength(1);
    expect(comparisons()).toEqual([]);
    let catalog = '(no namespaces registered yet)';
    let snippet = 'initial';
    const guidelines = ['first'];
    const contributors = [{ source: '@test/files', name: 'files.read' }];
    await mountOwned(current.context, candidate, (host) => {
      host.registerTool({
        name: 'live_exec',
        get promptSnippet() {
          return snippet;
        },
        get promptGuidelines() {
          return guidelines;
        },
        get promptGuidelineContributions() {
          return contributors.map((owner) => ({ ...owner, text: guidelines[0]! }));
        },
        get description() {
          return catalog;
        },
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: 'text', text: 'ran' }] }),
      });
    });
    // A namespace registered during install shows on the first selection.
    catalog = 'browser';
    await current.host.activatePackages([candidate.packageName]);
    const original = current.runtime.replaceTools.bind(current.runtime);
    const replaceTools = vi.spyOn(current.runtime, 'replaceTools');
    const described = () => current.host.toolSurface.readSurface().tools.find(({ name }) => name === 'live_exec');
    expect(described()?.description).toBe('browser');
    expect(comparisons()).toEqual(['selection:unchanged']);
    outcomes.length = 0;
    await refresh();
    expect(replaceTools).not.toHaveBeenCalled();

    snippet = 'updated';
    await refresh();
    expect(replaceTools).toHaveBeenCalledTimes(1);
    guidelines[0] = 'second';
    await refresh();
    await refresh();
    expect(replaceTools).toHaveBeenCalledTimes(2);
    const host = current.host.host!;
    expect(host.readPromptText({ revision: host.inspectPrompt()!.revision, section: 'po-tools' })).toContain(
      '- live_exec: updated\n\nGuidelines:\n- second',
    );
    replaceTools.mockClear();

    const before = host.inspectPrompt()!;
    const exact = before.contributions.find(({ owner }) => owner.contributors)!;
    expect(exact.owner).toEqual({ kind: 'tool', name: 'live_exec', sources: ['@test/files'], contributors });
    expect(host.readPromptText({ revision: before.revision, contribution: exact.id })).toBe('- second');
    contributors.push({ source: '@test/search', name: 'files.grep' }, contributors[0]!);
    await refresh();
    await refresh();
    expect(replaceTools).toHaveBeenCalledTimes(1);
    const after = host.inspectPrompt()!;
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(after.totalTokens).toBe(before.totalTokens);
    const shared = after.contributions.filter(({ owner }) => owner.contributors);
    expect(shared).toHaveLength(1);
    expect(shared[0]).toMatchObject({
      attribution: 'shared',
      owner: { name: 'live_exec', sources: ['@test/files', '@test/search'], contributors: contributors.slice(0, 2) },
    });
    expect(host.readPromptText({ revision: after.revision, contribution: shared[0]!.id })).toBe('- second');
    replaceTools.mockClear();

    expect(comparisons().filter((value) => value === 'package:changed')).toHaveLength(3);
    outcomes.length = 0;
    catalog = 'browser, lint';
    await Promise.all([refresh(), refresh(), refresh()]);
    expect(replaceTools).toHaveBeenCalledTimes(1);
    expect(described()?.description).toBe('browser, lint');
    expect(comparisons()).toEqual(['package:changed']);
    outcomes.length = 0;

    // A change while replaceTools is delayed gets exactly one corrective apply, ending on the latest text.
    replaceTools.mockClear();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    replaceTools.mockImplementationOnce(async (...args) => {
      await gate;
      return original(...args);
    });
    catalog = 'A';
    const first = refresh();
    await vi.waitFor(() => expect(replaceTools).toHaveBeenCalledTimes(1));
    catalog = 'B';
    const second = Promise.all([refresh(), refresh(), refresh()]);
    release();
    await Promise.all([first, second]);
    expect(comparisons()).toEqual(['package:changed', 'package:changed']);
    expect(replaceTools).toHaveBeenCalledTimes(2);
    expect(replaceTools.mock.calls.at(-1)![0].find(({ name }) => name === 'live_exec')?.description).toBe('B');
    expect(described()?.description).toBe('B');
    const detail = readContextDetail(createNodePlatform(), current.runtime.sessionId, {})!;
    expect(detail.items).toContainEqual(
      expect.objectContaining({ itemKind: 'tool', name: 'live_exec', description: 'B' }),
    );

    // A no-op refresh does not invalidate the surface a call in flight holds.
    replaceTools.mockClear();
    const surface = current.host.toolSurface.readSurface();
    await refresh();
    expect(replaceTools).not.toHaveBeenCalled();
    await expect(
      current.host.toolSurface.invokeTool({ revision: surface.revision, name: 'live_exec', arguments: {} }),
    ).resolves.toMatchObject({ content: [{ text: 'ran' }] });

    outcomes.length = 0;
    const queued = refresh();
    const closing = current.host.quiesce!();
    await Promise.all([queued, closing, ...Array.from({ length: 106 }, refresh)]);
    expect(outcomes).toContain('package:discarded_closing');
    expect(comparisons()).toEqual([]);
  });

  it('rolls back live metadata when the hub writer rejects and skips stale assistant writes', async () => {
    const { runtime } = await fixture([], { interaction: 'interactive' });
    const before = await runtime.readSessionMetadata();
    const persist = vi.fn(async () => {
      throw new Error('write failed');
    });
    runtime.bindMetadataWriter(persist);
    await expect(runtime.setGroups(['ops'])).rejects.toThrow();
    await expect(runtime.setAssistant({ bot: {}, expectedRevision: 0 })).rejects.toThrow();
    expect(await runtime.readSessionMetadata()).toEqual(before);
    expect(persist).toHaveBeenNthCalledWith(1, { groups: ['ops'] });
    expect(persist).toHaveBeenNthCalledWith(2, { bot: {}, botRevision: 1 });
    expect(await runtime.setAssistant({ bot: null, expectedRevision: 1 })).toEqual({ ok: false, revision: 0 });
    expect(persist).toHaveBeenCalledTimes(2);
  });

  it('reads trusted assistant approval authority from the current durable marker without changing presence', async () => {
    const current = await fixture([], { interaction: 'interactive' });
    const execution = current.host.host!.context;
    expect(await execution.isTrustedAssistantSession!()).toBe(false);
    await expect(current.runtime.setAssistant({ bot: {}, expectedRevision: 0 })).resolves.toEqual({
      ok: true,
      revision: 1,
    });
    expect(await execution.isTrustedAssistantSession!()).toBe(true);
    expect(execution.interaction).toBe('interactive');
    await expect(current.runtime.setAssistant({ bot: null, expectedRevision: 1 })).resolves.toEqual({
      ok: true,
      revision: 2,
    });
    expect(await execution.isTrustedAssistantSession!()).toBe(false);
  });

  it('offers human-gated tools to unattended main sessions without bypassing approval', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/approval-surface',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await fixture([], { candidates: [candidate], interaction: 'unattended' });
    const replaceTools = vi.spyOn(current.runtime, 'replaceTools');
    const execute = vi.fn<PoHeadlessTool['execute']>(async () => ({ content: [{ type: 'text', text: 'sent' }] }));
    await mountOwned(current.context, candidate, (host) => {
      host.registerTool({
        name: 'send',
        description: 'Send after approval.',
        parameters: Type.Object({}),
        approval: { requirement: 'human', describe: () => ({ title: 'Send', summary: 'Send a message.' }) },
        execute,
      });
    });
    await current.host.activatePackages([candidate.packageName]);
    expect(replaceTools.mock.calls.at(-1)?.[0].map(({ name }) => name)).toContain('send');
    const surface = current.host.toolSurface.readSurface();
    expect(surface.tools.map(({ name }) => name)).toContain('send');
    await expect(
      current.host.toolSurface.invokeTool({
        revision: surface.revision,
        name: 'send',
        arguments: {},
      }),
    ).resolves.toMatchObject({
      isError: true,
      content: [{ type: 'text', text: expect.stringContaining('approvals are not available') }],
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it('binds the child grant through the applied host without exposing parent namespace guidance', async () => {
    const provider = vi.spyOn(childService, 'createHeadlessChildSessionServiceProvider');
    const candidate: PoServerBundleEntry = {
      packageName: '@agimon-ai/po-codemode',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await fixture([], { candidates: [candidate] });
    await current.context.serve({
      host: { scope: 'session' } as never,
      platform: { ...createNodePlatform(), remoteIsolate: { abiVersion: 1, liveObjects: false, run: vi.fn() } },
    });
    await current.context.bind(PO_CODEMODE_CATALOG_CONTRACT, {
      boundedAvailable: () => true,
      list: () => [{ name: 'files', portable: true, declarations: '', childTools: ['read', 'write'] }],
      sourceOf: () => candidate.packageName,
    });
    const seen: PoHeadlessExecutionContext[] = [];
    await mountOwned(current.context, candidate, (host) => {
      host.registerToolRestriction({ excludedTools: ['read', 'write'], reason: 'superseded', localOnly: true });
      host.registerToolRestriction({ when: { state: { mode: 'limited' } }, excludedTools: ['read'] });
      for (const name of ['exec', 'discover'])
        host.registerTool({
          name,
          description: 'parent scripts',
          parameters: Type.Object({}),
          execute: async (_id, _args, _signal, _update, execution) => {
            seen.push(execution);
            return { content: [] };
          },
        });
    });
    await current.host.activatePackages([candidate.packageName]);
    const parent = provider.mock.calls.at(-1)![0].parentTools!()!;
    const lane = childService.composeDirectHarnessRequestOptions(
      { tools: ['read'], cwd: '/child', environment: { WORKFLOW_DECISION_FILE: 'private', LANG: 'en' } } as never,
      undefined,
      true,
      parent,
    );
    expect(lane.activeToolNames).toEqual(['exec', 'discover']);
    for (const tool of lane.tools!) {
      expect(tool.description).not.toContain('parent scripts');
      await tool.execute('call', {}, vi.fn(), {} as never, {} as never, {} as never);
    }
    expect(seen).toHaveLength(2);
    for (const context of seen) {
      expect(context).toMatchObject({ caller: 'child', childCwd: '/child', restrictedTools: ['read'] });
      expect(context.childEnvironment).toEqual({ LANG: 'en' });
      expect(context.childAllows!('read')).toBe(true);
      expect(context.childAllows!('write')).toBe(false);
    }
    await current.host.host!.changeSelection({ axis: 'state', key: 'mode', values: ['limited'] });
    expect(seen[0]!.childAllows!('read')).toBe(false);
  });

  it.each([[], ['discover'], ['exec'], ['discover', 'exec']])(
    'checks workflow code mode after policy (case %#)',
    async (...allowedTools) => {
      const candidate: PoServerBundleEntry = {
        packageName: '@agimon-ai/po-codemode',
        entry: './server.ts',
        module: './server.mjs',
        scopes: ['session'],
        required: true,
        owners: [{ preset: 'test', layer: 'default' }],
      };
      const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
      const current = await fixture([], { candidates: [candidate], allowedTools, requireCodeMode: true });
      await current.context.serve({
        host: { scope: 'session' } as never,
        platform: { ...createNodePlatform(), isolate: { abiVersion: 1, liveObjects: true, run: vi.fn() } },
      });
      const withdraw = await current.context.bind(PO_CODEMODE_CATALOG_CONTRACT, { list: () => [] });
      await mountOwned(current.context, candidate, (host) => {
        host.registerToolRestriction({ when: { state: { mode: 'limited' } }, excludedTools: ['exec'] });
        for (const name of ['discover', 'exec'])
          host.registerTool({ name, description: name, parameters: Type.Object({}), execute: vi.fn() });
      });
      const activation = current.host.activatePackages([candidate.packageName]);
      if (allowedTools.length < 2) {
        await expect(activation).rejects.toThrow(/Workflow requires code mode.*preset and tool policy/);
        return;
      }
      await activation;
      const guard = createRuntime.mock.calls.at(-1)![0].guardModelRequest!;
      expect(guard).not.toThrow();
      await current.host.host!.changeSelection({ axis: 'state', key: 'mode', values: ['limited'] });
      expect(guard).toThrow('unavailable exec');
      await withdraw();
      expect(guard).toThrow('code-mode catalog');
    },
  );

  it('keeps every tool outside the session allowlist off the agent surface', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/allowlist',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await fixture([], {
      candidates: [candidate],
      allowedTools: ['read', 'launch_workflow'],
    });
    const execute = vi.fn<PoHeadlessTool['execute']>(async () => ({
      content: [{ type: 'text', text: 'package' }],
    }));
    await mountOwned(current.context, candidate, (host) => {
      for (const name of ['read', 'edit', 'write', 'launch_workflow'])
        host.registerTool({
          name,
          description: name,
          parameters: Type.Object({}),
          execute,
        });
    });
    await current.host.activatePackages([candidate.packageName]);

    const surface = current.host.toolSurface.readSurface();
    expect(surface.tools.map(({ name }) => name).sort()).toEqual(['launch_workflow', 'read']);
    await expect(
      current.host.toolSurface.invokeTool({
        revision: surface.revision,
        name: 'edit',
        arguments: {},
      }),
    ).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });

  it('checks original voice authority at admission and placement and dispatches verified operator modes', async () => {
    const { host, session, runtime } = await fixture();
    await host.activatePackages([]);
    const registration = {
      verifiedPrincipal: 'principal',
      originHostId: 'host',
      logicalDeviceId: 'phone',
      instanceId: 'tab',
      registrationId: 'issued',
      registrationGeneration: 1,
      hubConnectionId: 'hub',
      mediaConnectionId: 'media',
    };
    let live = true;
    let active = true;
    const actor = { kind: 'host' } as const;
    bindVoiceAdmissionAuthority(registration, (id) => (live && id === runtime.sessionId ? actor : undefined));
    const request = {
      registration,
      requestId: 'voice',
      text: 'Spoken words',
      requestedDelivery: 'interrupt' as const,
      expectedRunId: 'run',
      displayedRevisions: { setting: 1 },
      isCurrent: () => active,
    };
    const receipt = {
      requestId: 'voice',
      requestedDelivery: request.requestedDelivery,
      admissionKind: 'harness_submission' as const,
      submissionId: 'submission',
    };
    const interrupt = vi.spyOn(runtime, 'submitUserPrompt').mockResolvedValue({ settled: Promise.resolve(), receipt });
    const internal = vi.spyOn(runtime, 'submitInternalMessage');
    const forged = { ...request, registration: { ...registration }, actor };
    await expect(session.admitVoicePrompt!(forged)).rejects.toThrow('not authorized');
    expect(interrupt).not.toHaveBeenCalled();
    await expect(session.admitVoicePrompt!(request)).resolves.toEqual(receipt);
    expect(interrupt).toHaveBeenCalledExactlyOnceWith(
      request.text,
      undefined,
      'reject',
      actor,
      'run',
      request.displayedRevisions,
      expect.any(Object),
    );
    const steerReceipt = { ...receipt, requestedDelivery: 'steer' as const };
    const steer = vi
      .spyOn(runtime, 'submitPrompt')
      .mockResolvedValue({ settled: Promise.resolve(), receipt: steerReceipt });
    await expect(
      session.admitVoicePrompt!({
        ...request,
        requestedDelivery: 'steer',
        context: { type: 'voice-context', text: 'Background' },
      }),
    ).resolves.toEqual(steerReceipt);
    expect(steer).toHaveBeenCalledExactlyOnceWith(
      request.text,
      undefined,
      'steer',
      undefined,
      actor,
      request.displayedRevisions,
      registration,
      expect.objectContaining({
        context: expect.objectContaining({
          role: 'custom',
          customType: 'voice-context',
          content: 'Background',
          display: false,
        }),
      }),
    );
    const held = {
      requestId: 'voice',
      requestedDelivery: 'followUp' as const,
      admissionKind: 'held_queue' as const,
      heldEntryId: 'queued',
    };
    const queue = vi.spyOn(runtime, 'followUp').mockResolvedValue(held);
    await expect(session.admitVoicePrompt!({ ...request, requestedDelivery: 'followUp' })).resolves.toEqual(held);
    expect(queue).toHaveBeenCalledExactlyOnceWith(
      request.text,
      undefined,
      actor,
      request.displayedRevisions,
      expect.any(Object),
    );
    expect(internal).not.toHaveBeenCalled();
    const fence = steer.mock.calls[0]![7]!.isAuthorized;
    expect(fence()).toBe(true);
    active = false;
    expect(fence()).toBe(false);
    active = true;
    live = false;
    expect(fence()).toBe(false);
    await expect(session.admitVoicePrompt!(request)).rejects.toThrow('not authorized');
    expect(interrupt).toHaveBeenCalledTimes(1);
  });

  it.each(
    (['steer', 'interrupt'] as const).flatMap((delivery) =>
      (['no', 'active', 'ended'] as const).map((request) => [delivery, request] as const),
    ),
  )('admits a live voice %s with %s request context', async (requestedDelivery, request) => {
    const { host, session, runtime, context } = await fixture();
    await host.activatePackages([]);
    const resolve = context.resolve.bind(context);
    vi.spyOn(context, 'resolve').mockImplementation(((contract: Parameters<typeof resolve>[0]) =>
      contract === PO_HUMAN_IDENTITY_CONTRACT
        ? { resolve: async () => ({ profileId: 'person-1', name: 'Ada' }) }
        : resolve(contract)) as typeof context.resolve);
    const registration = {
      verifiedPrincipal: 'principal',
      originHostId: 'host',
      logicalDeviceId: 'phone',
      instanceId: 'tab',
      registrationId: 'issued',
      registrationGeneration: 1,
      hubConnectionId: 'hub',
      mediaConnectionId: 'media',
    };
    let live = true;
    bindVoiceAdmissionAuthority(registration, (id) =>
      live && id === runtime.sessionId ? { kind: 'host' } : undefined,
    );
    const lease = makeGenerationGate().admitRequest()!;
    const caller = request === 'no' ? undefined : lease.run(() => generationContext.current());
    if (request === 'ended') lease.release();
    const speak = (requestId: string) =>
      generationContext.run(caller, () =>
        session.admitVoicePrompt!({
          registration,
          requestId,
          text: 'Spoken words',
          requestedDelivery,
        }),
      );

    await expect(speak('first')).resolves.toMatchObject({
      requestId: 'first',
      requestedDelivery,
      admissionKind: 'harness_submission',
    });
    live = false;
    await expect(speak('revoked')).rejects.toThrow('not authorized');
  });

  it('maps prompt and admitPrompt deliveries onto the runtime', async () => {
    const { session, runtime } = await fixture();
    const internal = vi.spyOn(runtime, 'submitInternalMessage').mockResolvedValue({ settled: Promise.resolve() });
    const steer = vi.spyOn(runtime, 'steer').mockResolvedValue(undefined);
    const followUp = vi.spyOn(runtime, 'followUp').mockResolvedValue({
      requestId: 'queued',
      requestedDelivery: 'followUp',
      admissionKind: 'held_queue',
      heldEntryId: 'entry',
    });
    const submitPrompt = vi.spyOn(runtime, 'submitPrompt').mockResolvedValue({ settled: Promise.resolve() });
    const submitUserPrompt = vi.spyOn(runtime, 'submitUserPrompt').mockResolvedValue({ settled: Promise.resolve() });

    // Package prompts use operator preflight and await settlement.
    await session.prompt('steered', 'steer');
    await session.prompt('queued', 'followUp');
    await session.prompt('plain');
    // admitPrompt returns at admission, and 'steer' also wakes an idle agent.
    await session.admitPrompt!('admitted steer', 'steer', 'operator');
    // Operator follow-up uses the public queue rather than internal admission.
    await session.admitPrompt!('admitted follow up', 'followUp', 'operator');
    await session.admitPrompt!('admitted plain', undefined, 'operator');
    await session.admitPrompt!('interrupt now', 'interrupt', 'operator');

    expect(internal).not.toHaveBeenCalled();
    expect(steer).not.toHaveBeenCalled();
    expect(followUp).toHaveBeenCalledExactlyOnceWith('admitted follow up');
    expect(submitPrompt.mock.calls).toEqual([
      ['steered', undefined, 'steer'],
      ['queued', undefined, 'followUp'],
      ['plain', undefined, undefined],
      ['admitted steer', undefined, 'steer'],
      ['admitted plain', undefined, undefined],
    ]);
    expect(submitUserPrompt).toHaveBeenCalledExactlyOnceWith('interrupt now');
  });

  it('dispatches a package prompt command without admitting a model turn', async () => {
    const current = await fixture();
    await current.host.activatePackages([]);
    vi.spyOn(current.host.host!, 'listCommands').mockReturnValue([{ name: 'inspect', description: 'Inspect state' }]);
    const dispatch = vi.spyOn(current.host.host!, 'dispatchCommand').mockResolvedValue(undefined);
    const internal = vi.spyOn(current.runtime, 'submitInternalMessage');
    const stream = vi.spyOn(current.runtime, 'completeModel');

    await current.session.prompt('/inspect details');

    expect(dispatch).toHaveBeenCalledExactlyOnceWith('inspect', 'details', undefined, undefined);
    expect(internal).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
    expect((await current.runtime.readLifecycle()).queue).toEqual([]);
  });

  it('waits for a pending selection before dispatching a package command', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/late-command',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await fixture([], { candidates: [candidate] });
    const execute = vi.fn<PoHeadlessCommand['execute']>(async () => undefined);
    let packageHost!: PoHeadlessHostService;
    await mountOwned(current.context, candidate, (host) => {
      packageHost = host;
      packageHost.registerCommand({ name: 'probe', description: 'Probe', execute });
    });
    await current.host.activatePackages([candidate.packageName]);

    // A contribution arriving after start leaves the selection being applied, as a
    // command sent right after a session opens can find it.
    packageHost.registerCommand({ name: 'late', description: 'Late', execute: async () => undefined });
    expect(current.host.host!.status.ready).toBe(false);

    const device = {
      version: 1,
      deviceId: 'device',
      instanceId: 'tab',
      clientKind: 'web',
      deviceName: 'Laptop',
      nameUpdatedAt: 0,
    } as const;
    const mediaRegistration = {
      verifiedPrincipal: 'principal',
      originHostId: 'host',
      logicalDeviceId: 'phone-1',
      instanceId: 'tab',
      registrationId: 'issued',
      registrationGeneration: 1,
      hubConnectionId: 'hub',
      mediaConnectionId: 'media',
    };
    await current.runtime.submitPrompt(
      '/probe now',
      undefined,
      undefined,
      device,
      undefined,
      undefined,
      mediaRegistration,
    );
    // The sending device reaches the command, so a mode can act for it.
    expect(execute).toHaveBeenCalledWith('now', expect.objectContaining({ clientMetadata: device, mediaRegistration }));
  });

  it('propagates operator paused-admission rejection without falling back to internal admission', async () => {
    const { session, runtime } = await fixture();
    vi.spyOn(runtime, 'submitPrompt').mockRejectedValue(new Error('The queue is paused'));
    const internal = vi.spyOn(runtime, 'submitInternalMessage').mockResolvedValue({ settled: Promise.resolve() });

    await expect(session.prompt('ordinary package input')).rejects.toThrow('The queue is paused');
    expect(internal).not.toHaveBeenCalled();
  });

  it('awaits package prompt settlement and propagates its failure', async () => {
    const { session, runtime } = await fixture();
    let rejectSettlement!: (error: Error) => void;
    const settled = new Promise<void>((_resolve, reject) => {
      rejectSettlement = reject;
    });
    const submit = vi.spyOn(runtime, 'submitPrompt').mockResolvedValue({ settled });
    const internal = vi.spyOn(runtime, 'submitInternalMessage').mockResolvedValue({ settled: Promise.resolve() });
    const finished = vi.fn();
    const pending = session.prompt('ordinary package input').finally(finished);
    const result = expect(pending).rejects.toThrow('turn failed');
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(finished).not.toHaveBeenCalled();
    rejectSettlement(new Error('turn failed'));
    await result;
    expect(internal).not.toHaveBeenCalled();
  });

  it('admits default internal continuations without using the operator queue', async () => {
    const { session, runtime } = await fixture();
    const internal = vi.spyOn(runtime, 'submitInternalMessage').mockResolvedValue({ settled: Promise.resolve() });
    const submit = vi.spyOn(runtime, 'submitPrompt');
    const followUp = vi.spyOn(runtime, 'followUp');
    const steer = vi.spyOn(runtime, 'steer');

    await session.admitPrompt!('continue');
    await session.admitPrompt!('result', 'followUp');
    await session.admitPrompt!('redirect', 'steer');
    await session.admitPrompt!('runner finished', 'steer', undefined, 'runner-completion');

    expect(internal.mock.calls).toEqual([
      ['continue', 'followUp', undefined],
      ['result', 'followUp', undefined],
      ['redirect', 'steer', undefined],
      ['runner finished', 'steer', 'runner-completion'],
    ]);
    expect(submit).not.toHaveBeenCalled();
    expect(followUp).not.toHaveBeenCalled();
    expect(steer).not.toHaveBeenCalled();
  });

  it('reports an admitted prompt that fails after admission to the operator', async () => {
    const { session, runtime } = await fixture();
    vi.spyOn(runtime, 'submitPrompt').mockResolvedValue({
      settled: Promise.reject(new Error('turn failed')),
    });
    const appendCustomEntry = vi.spyOn(runtime, 'appendCustomEntry').mockResolvedValue('entry');

    await session.admitPrompt!('admitted', undefined, 'operator');
    await new Promise((resolve) => setImmediate(resolve));

    expect(appendCustomEntry).toHaveBeenCalledExactlyOnceWith(
      PO_NOTIFICATION_ENTRY_TYPE,
      expect.objectContaining({ body: 'turn failed', level: 'error' }),
    );
  });

  it('requires explicit native idle and leaves missing background coordination unknown without admitting input', async () => {
    const { host, runtime } = await fixture();
    const readState = vi.spyOn(runtime, 'readState');
    const submit = vi.spyOn(runtime, 'submitPrompt');
    const internal = vi.spyOn(runtime, 'submitInternalMessage');
    const before = await runtime.readLifecycle();
    for (const isIdle of [undefined, false, true]) {
      readState.mockResolvedValueOnce({
        isIdle,
        pendingMessageCount: 2,
        isStreaming: false,
        isCompacting: false,
      });
      await expect(host.readExecutionState!()).resolves.toEqual({
        isIdle: isIdle === true,
        hasPendingMessages: true,
        usage: { toolCount: 0 },
      });
    }
    readState.mockResolvedValueOnce({ isIdle: true, pendingMessageCount: 0 });
    await expect(host.readExecutionState!()).resolves.toEqual({
      isIdle: true,
      hasPendingMessages: false,
      usage: { toolCount: 0 },
    });
    expect(await runtime.readLifecycle()).toEqual(before);
    expect(submit).not.toHaveBeenCalled();
    expect(internal).not.toHaveBeenCalled();
  });

  it('replays owned background work and follows coordinator replacement without stale callbacks', async () => {
    const { host, context } = await fixture();
    const observed: Array<boolean | null> = [];
    const stop = host.onBackgroundWork!((active) => observed.push(active));
    expect(observed).toEqual([null]);
    let current: PoBackgroundWorkSnapshot = {
      items: [{ provider: 'team-direct-runs', id: 'run', sessionId: 'headless-session-mapping', status: 'running' }],
      errors: [],
    };
    const snapshot = vi.fn((_sessionId?: string) => current);
    const service: PoBackgroundWorkService = { generation: 'first', register: vi.fn(), snapshot };
    const provider = await context.bind(PO_BACKGROUND_WORK_CONTRACT, service);
    await vi.waitFor(() => expect(observed).toEqual([null, true]));
    expect(snapshot).toHaveBeenLastCalledWith('headless-session-mapping');
    const replay = vi.fn();
    const stopReplay = host.onBackgroundWork!(replay);
    expect(replay).toHaveBeenCalledExactlyOnceWith(true);
    stopReplay();
    const invalidate = () =>
      context.emit(PO_BACKGROUND_WORK_CHANGED_EVENT, {
        provider: 'team-direct-runs',
        generation: 'run',
        kind: 'updated',
      });

    const initial = host.backgroundJobs?.[0];
    expect(initial).toEqual({ name: 'team-direct-runs', since: expect.any(Number) });
    current = {
      ...current,
      items: [
        current.items[0]!,
        { provider: 'po-runner', id: 'test', sessionId: 'headless-session-mapping', status: 'running', label: 'Test' },
        { provider: 'po-runner', id: 'dev', sessionId: 'headless-session-mapping', status: 'service', label: 'Watch' },
      ],
    };
    invalidate();
    expect(host.backgroundJobs).toEqual([
      initial,
      { name: 'Test', since: expect.any(Number) },
      { name: 'Watch', since: expect.any(Number) },
    ]);
    invalidate();
    expect(observed).toEqual([null, true, true]);
    // A finished run still owns its completion handoff, so it remains active.
    current = { ...current, items: [{ ...current.items[0]!, status: 'completed' }] };
    invalidate();
    expect(observed).toEqual([null, true, true, true]);
    expect(host.backgroundJobs).toEqual([]);
    current = { items: [], errors: [] };
    invalidate();
    expect(observed.at(-1)).toBe(false);
    // A live service (dev server) is awaited by nothing, so the session is not running.
    current = {
      items: [{ provider: 'po-runner', id: 'dev', sessionId: 'headless-session-mapping', status: 'service' }],
      errors: [],
    };
    invalidate();
    expect(observed.at(-1)).toBe(false);
    expect(host.backgroundJobs).toEqual([{ name: 'po-runner', since: expect.any(Number) }]);
    current = { items: [], errors: [{ provider: 'broken', message: 'unavailable' }] };
    invalidate();
    expect(observed.at(-1)).toBeNull();
    current = {
      ...current,
      items: [{ provider: 'po-task', id: 'task', sessionId: 'headless-session-mapping' }],
    };
    invalidate();
    expect(observed.at(-1)).toBe(true);
    snapshot.mockImplementationOnce(() => {
      throw new Error('unavailable');
    });
    invalidate();
    expect(observed.at(-1)).toBeNull();
    invalidate();
    expect(observed.at(-1)).toBe(true);

    await provider();
    await vi.waitFor(() => expect(observed.at(-1)).toBeNull());
    const previousReads = snapshot.mock.calls.length;
    const replacementSnapshot = vi.fn(() => ({ items: [], errors: [] }));
    await context.bind(PO_BACKGROUND_WORK_CONTRACT, {
      generation: 'replacement',
      register: vi.fn(),
      snapshot: replacementSnapshot,
    });
    await vi.waitFor(() => expect(observed.at(-1)).toBe(false));
    invalidate();
    expect(snapshot).toHaveBeenCalledTimes(previousReads);
    expect(replay).toHaveBeenCalledTimes(1);
    stop();
    const previousObservations = observed.length;
    await host.dispose();
    const previousReplacementReads = replacementSnapshot.mock.calls.length;
    invalidate();
    expect(replacementSnapshot).toHaveBeenCalledTimes(previousReplacementReads);
    expect(observed).toHaveLength(previousObservations);
  });

  it('derives activity from the runtime state', async () => {
    const { session, runtime } = await fixture();
    const readState = vi.spyOn(runtime, 'readState');

    readState.mockResolvedValueOnce({
      pendingMessageCount: 2,
      isStreaming: true,
      isCompacting: false,
    });
    await expect(session.activity()).resolves.toEqual({
      hasPendingMessages: true,
      isIdle: false,
    });
    readState.mockResolvedValueOnce({
      pendingMessageCount: 0,
      isStreaming: false,
      isCompacting: true,
    });
    await expect(session.activity()).resolves.toEqual({
      hasPendingMessages: false,
      isIdle: false,
    });
    readState.mockResolvedValueOnce({
      pendingMessageCount: 0,
      isStreaming: false,
      isCompacting: false,
    });
    await expect(session.activity()).resolves.toEqual({
      hasPendingMessages: false,
      isIdle: true,
    });
  });
});

describe('MCP execution boundary', () => {
  const uiUri = 'ui://po/session/v1/index.html';
  async function remoteFixture(
    owner = { preset: 'test', layer: 'default' },
    ui: { uri?: string; toolUri?: string; duplicate?: boolean } = {},
    activate = true,
  ) {
    const execute = vi.fn<PoHeadlessTool['execute']>(async (..._args) => ({
      content: [{ type: 'text' as const, text: 'done' }],
    }));
    const read = vi.fn(async () => '# skill');
    const readUi = vi.fn(async () => '<!doctype html><title>Session</title>');
    const resource = {
      uri: ui.uri ?? uiUri,
      name: 'Session',
      mimeType: 'text/html;profile=mcp-app' as const,
      read: readUi,
    };
    const current = await fixture([
      {
        declaration: {
          packageName: 'test',
          entry: './mcp.mjs',
          module: './mcp.mjs',
          sha256: '0'.repeat(64),
          owners: [owner],
        },
        plugin: {
          name: 'test',
          session: {
            tools: [
              {
                name: 'remote',
                description: 'Remote',
                parameters: Type.Object({}),
                annotations: { readOnlyHint: true },
                outputSchema: {
                  type: 'object',
                  properties: { status: { type: 'string' } },
                },
                _meta: {
                  ui: {
                    resourceUri: ui.toolUri ?? uiUri,
                    visibility: ['model', 'app'],
                  },
                },
                execute,
              },
            ],
            skills: [{ name: 'guide', description: 'Guide', guides: ['remote'], read }],
            uiResources: ui.duplicate ? [resource, { ...resource }] : [resource],
          },
        },
      },
    ]);
    if (activate) {
      await current.host.activatePackages([]);
    }
    let snapshot = activate ? current.host.mcpSurface.readSurface() : undefined;
    return {
      ...current,
      execute,
      read,
      readUi,
      get snapshot() {
        return (snapshot ??= current.host.mcpSurface.readSurface());
      },
      get invocation() {
        snapshot ??= current.host.mcpSurface.readSurface();
        return { revision: snapshot.revision, name: 'remote', arguments: {} };
      },
    };
  }

  it('retains current authorization and result policy after an external call settles', async () => {
    const current = await remoteFixture();
    const caller = new AbortController();
    let retained: NonNullable<PoHeadlessExecutionContext['toolContinuation']> | undefined;
    let granted = true;
    current.execute.mockImplementationOnce(async (_id, _args, _signal, _update, execution) => {
      retained = execution.toolContinuation;
      return { content: [{ type: 'text', text: 'promoted' }] };
    });
    await current.host.mcpSurface.invokeTool({
      ...current.invocation,
      signal: caller.signal,
      authorize: () => {
        if (!granted) throw new Error('revoked');
      },
    });
    caller.abort();
    expect(retained).toBeDefined();
    const stage = { toolName: 'remote', toolCallId: 'sequence-stage', args: {} };
    vi.spyOn(current.host.host!, 'dispatchHook').mockImplementation(async (name) => {
      if (name === 'tool_call') return [{ args: { admitted: true } }];
      if (name === 'tool_result')
        return [
          {
            content: [{ type: 'text', text: 'redacted' }],
            details: { tail: 'safe' },
          },
        ];
      return [];
    });
    await expect(retained!.admit(stage)).resolves.toEqual({ admitted: true });
    const finalized = await retained!.finalize({
      ...stage,
      result: {
        content: [{ type: 'text', text: 'secret' }],
        details: { tail: 'secret', app: 'private' },
        structuredContent: { secret: true },
        _meta: { secret: true },
      },
    });
    expect(finalized).toEqual({
      content: [{ type: 'text', text: 'redacted' }],
      details: { tail: 'safe' },
    });
    expect(JSON.stringify(finalized)).not.toContain('secret');
    granted = false;
    await expect(retained!.admit(stage)).rejects.toThrow('revoked');
    granted = true;
    await current.host.dispose();
    await expect(retained!.admit(stage)).rejects.toThrow();
  });

  it.each(['provider', 'abort', 'selection'] as const)(
    'gates recovery and work on required startup readiness (%s) while ordinary hook failures stay advisory',
    async (failure) => {
      const candidate: PoServerBundleEntry = {
        packageName: '@test/readiness',
        entry: './server.ts',
        module: './server.mjs',
        scopes: ['session'],
        required: true,
        owners: [{ preset: 'test', layer: 'default' }],
      };
      const controller = new AbortController();
      const current = await fixture([], { candidates: [candidate], startupSignal: controller.signal });
      const recover = vi.spyOn(current.runtime, 'recover');
      const resume = vi.spyOn(current.runtime, 'admitResume');
      const advisory = vi.fn(() => {
        throw new Error('advisory hook');
      });
      let release!: () => void;
      let entered!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reached = new Promise<void>((resolve) => {
        entered = resolve;
      });
      await mountOwned(current.context, candidate, (host) => {
        if (failure === 'selection')
          host.subscribeSelection(() => {
            entered();
            return barrier;
          });
        host.registerHook({ event: 'session_start', handle: advisory });
        host.registerHook({
          event: 'session_start',
          handle: async () => {
            entered();
            await barrier;
            if (failure === 'provider') throw new PoHeadlessStartupReadinessError({ reason: 'provider' });
          },
        });
      });
      const activation = current.host.activatePackages([candidate.packageName]);
      await reached;
      if (failure === 'selection') {
        controller.abort();
        await expect(activation).rejects.toMatchObject({ name: 'AbortError' });
        await current.host.dispose();
        release();
        expect(advisory).not.toHaveBeenCalled();
        expect(recover).not.toHaveBeenCalled();
        expect(resume).not.toHaveBeenCalled();
        expect(current.host.canDispatch()).toBe(false);
        return;
      }
      expect(advisory).toHaveBeenCalledOnce();
      expect(current.host.canDispatch()).toBe(false);
      expect(recover).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
      if (failure === 'abort') controller.abort();
      release();
      await expect(activation).rejects.toMatchObject(
        failure === 'abort' ? { name: 'AbortError' } : { code: 'PO_STARTUP_NOT_READY', retryable: true },
      );
      expect(current.host.canDispatch()).toBe(false);
      expect(recover).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
    },
  );

  it('awaits real startup recovery admission before the first idle MCP invocation', async () => {
    const current = await remoteFixture(undefined, {}, false);
    let release!: () => void;
    let entered!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let armed = false;
    let blocked = false;
    let activated = false;
    const host = current.host.host!;
    const dispatchHook = host.dispatchHook.bind(host);
    vi.spyOn(host, 'dispatchHook').mockImplementation(async (...args) => {
      const result = await dispatchHook(...args);
      if (args[0] === 'session_start') armed = true;
      return result;
    });
    const mutate = current.runtime.session.commit.bind(current.runtime.session);
    vi.spyOn(current.runtime.session, 'commit').mockImplementation(async (...args) => {
      if (armed && !blocked) {
        blocked = true;
        entered();
        await barrier;
      }
      return mutate(...args);
    });
    const activation = current.host.activatePackages([]).then(() => {
      activated = true;
    });
    try {
      await reached;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(activated).toBe(false);
      release();
      await activation;
      const surface = current.host.mcpSurface.readSurface();
      await expect(
        current.host.mcpSurface.invokeTool({
          revision: surface.revision,
          name: 'remote',
          arguments: {},
        }),
      ).resolves.toMatchObject({ content: [{ type: 'text', text: 'done' }] });
      expect(current.execute).toHaveBeenCalledOnce();
    } finally {
      release();
      await activation;
    }
  });

  it.each(['success', 'returned-error', 'thrown-error'] as const)(
    'dispatches one telemetry lifecycle for a remote %s without inventing model usage',
    async (outcome) => {
      const current = await remoteFixture();
      const dispatch = vi.spyOn(current.host.host!, 'dispatchHook');
      if (outcome === 'returned-error') {
        current.execute.mockResolvedValue({
          content: [{ type: 'text', text: 'failed' }],
          isError: true,
        });
      } else if (outcome === 'thrown-error') {
        current.execute.mockRejectedValue(new Error('failed'));
      }
      const result = await current.host.mcpSurface.invokeTool(current.invocation);
      const lifecycle = dispatch.mock.calls.filter(([name]) => name.startsWith('tool_execution_'));
      expect(lifecycle.map(([name]) => name)).toEqual(['tool_execution_start', 'tool_execution_end']);
      const start = lifecycle[0]![1];
      expect(start).toMatchObject({
        toolName: 'remote',
        toolCallId: expect.stringMatching(/^external-/),
      });
      expect(lifecycle[1]![1]).toMatchObject({
        toolName: 'remote',
        toolCallId: start.toolCallId,
        isError: outcome !== 'success',
        result,
      });
      expect(dispatch.mock.calls.some(([name]) => name === 'turn_end')).toBe(false);
    },
  );
  it('preserves explicit MCP contracts and does not bypass a result-redaction hook', async () => {
    const current = await remoteFixture();
    expect(current.snapshot.tools[0]).toMatchObject({
      annotations: { readOnlyHint: true },
      outputSchema: { type: 'object' },
      _meta: { ui: { resourceUri: uiUri, visibility: ['model', 'app'] } },
    });
    current.execute.mockResolvedValue({
      content: [{ type: 'text', text: 'sensitive' }],
      structuredContent: { status: 'sensitive' },
      _meta: { displayValue: 'sensitive' },
      details: {
        server: 'fixture',
        app: { result: { _meta: { privateValue: 'sensitive' } } },
      },
    });
    await expect(current.host.mcpSurface.invokeTool(current.invocation)).resolves.toMatchObject({
      structuredContent: { status: 'sensitive' },
      _meta: { displayValue: 'sensitive' },
    });
    vi.spyOn(current.host.host!, 'dispatchHook').mockImplementation(async (name) =>
      name === 'tool_result' ? [{ content: [{ type: 'text', text: 'redacted' }] }] : [],
    );
    const result = await current.host.mcpSurface.invokeTool(current.invocation);
    expect(result.content).toEqual([{ type: 'text', text: 'redacted' }]);
    expect(result.structuredContent).toBeUndefined();
    expect(result._meta).toBeUndefined();
    expect(result.details).toEqual({ server: 'fixture' });
  });

  it('does not reconcile unchanged inherited defaults at turn admission', async () => {
    const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
    const current = await fixture([], {
      inheritedSelection: () => ({ preset: 'test', domains: [] }),
    });
    const beforeModelRequest = createRuntime.mock.calls.at(-1)?.[0].beforeModelRequest;
    expect(beforeModelRequest).toBeDefined();
    await current.host.activatePackages([]);
    const revision = current.host.host!.status.requestedRevision;
    await beforeModelRequest!({ phase: 'turn' } as never, undefined as never);
    await beforeModelRequest!({ phase: 'turn' } as never, undefined as never);
    expect(current.host.host!.status.requestedRevision).toBe(revision);
    expect(current.host.host!.status.ready).toBe(true);
  });

  it('does not reconcile an unchanged selection on each turn without inherited defaults', async () => {
    const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
    const current = await fixture();
    const beforeModelRequest = createRuntime.mock.calls.at(-1)?.[0].beforeModelRequest;
    expect(beforeModelRequest).toBeDefined();
    await current.host.activatePackages([]);
    const revision = current.host.host!.status.requestedRevision;
    await beforeModelRequest!({ phase: 'turn' } as never, undefined as never);
    await beforeModelRequest!({ phase: 'turn' } as never, undefined as never);
    expect(current.host.host!.status.requestedRevision).toBe(revision);
    expect(current.host.host!.status.ready).toBe(true);
  });

  it('settles tool registrations triggered by inherited selection before model admission', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/selection-tools',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const createRuntime = vi.spyOn(directHarnessRuntime, 'createDirectHarnessRuntime');
    const events: Record<string, unknown>[] = [];
    const current = await fixture([], {
      telemetry: {
        recordError: vi.fn(),
        recordEvent: async (event, attributes) => {
          if (attributes) events.push({ event, ...attributes });
        },
      },
      candidates: [candidate],
      inheritedSelection: () => ({ domains: ['apps'] }),
    });
    const beforeModelRequest = createRuntime.mock.calls.at(-1)![0].beforeModelRequest!;
    await mountOwned(current.context, candidate, (host) => {
      let registered = false;
      return host.subscribeSelection((selection) => {
        if (registered || !selection.domains.includes('apps')) return;
        registered = true;
        host.registerTool({
          name: 'selected_app_tool',
          description: 'Selection-owned tool',
          parameters: Type.Object({}),
          execute: async () => ({ content: [] }),
        });
      });
    });
    await current.host.activatePackages([candidate.packageName]);

    await beforeModelRequest({ phase: 'turn' } as never, undefined as never);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'po_server.session_selection_step',
        cause_kind: 'contributions',
        phase: 'layers',
        merged_mutation_count: 1,
        dirty_categories_kind: 'tools',
        outcome: 'success',
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'po_server.tool_surface_refresh',
        trigger: 'selection',
        outcome: 'unchanged',
        count: 1,
      }),
    );
    expect(current.host.canDispatch()).toBe(true);
    expect(current.host.toolSurface.readSurface().tools.map((tool) => tool.name)).toContain('selected_app_tool');
    await expect(current.host.host!.dispatchHook('context', {})).resolves.toEqual([]);
  });

  it('times each selection by package and keeps queued work out of listener time', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/timing',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: false,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const steps: Record<string, unknown>[] = [];
    let elapsed = 0;
    const current = await fixture([], {
      candidates: [candidate],
      resolveSelection: (selection) => {
        elapsed += 2;
        return selection;
      },
      telemetry: {
        recordError: vi.fn(),
        recordEvent: async (event, attributes) => {
          if (event !== 'po_server.session_selection_step' || !attributes) return;
          steps.push(attributes);
          throw new Error('exporter offline');
        },
      },
    });
    let queued: Promise<void> | undefined;
    vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    await mountOwned(current.context, candidate, (host) => {
      host.registerInitialSelectionResolver((selection) => {
        elapsed += 3;
        return selection;
      });
      for (const ms of [1, 2]) {
        host.registerResource({
          name: `resource-${ms}`,
          kind: 'context',
          read: () => {
            elapsed += ms;
            return '';
          },
        });
      }
      host.registerActivity({
        name: 'timed startup',
        start: () => {
          elapsed += 4;
          return () => undefined;
        },
      });
      host.subscribeSelection(() => {
        if (queued) {
          elapsed += 7;
          return;
        }
        elapsed += 5;
        queued = current.host.host!.select({ domains: ['queued'] });
        throw new Error('optional listener failed');
      });
    });
    await current.host.activatePackages([candidate.packageName]);
    await queued;
    await current.host.host!.readResources();
    expect(current.host.canDispatch()).toBe(true);
    expect(steps.every((step) => step.session_id === current.runtime.sessionId)).toBe(true);
    const exported = steps.map(sanitizeTelemetryAttributes);
    expect(exported).toContainEqual(
      expect.objectContaining({
        revision: 2,
        phase: 'listener',
        duration_ms: 7,
        cause_kind: 'selection',
        dirty_categories_kind: 'domains',
      }),
    );
    expect(exported).toContainEqual(expect.objectContaining({ revision: 1, phase: 'listener', outcome: 'failure' }));
    expect(JSON.stringify(exported)).not.toContain('queued');
    expect(
      exported
        .filter((step) => step.revision === 1)
        .map((step) => [step.phase, step.duration_ms, step['selection.package']]),
    ).toEqual([
      ['initial_resolver', 3, candidate.packageName],
      ['resolve', 2, undefined],
      ['deferred_install', 0, undefined],
      ['validate', 0, undefined],
      ['resource_reads', 3, candidate.packageName],
      ['activity_start', 4, candidate.packageName],
      ['layers', 7, undefined],
      ['listener', 0, undefined],
      ['listener', 5, candidate.packageName],
      ['applied', 0, undefined],
      ['settle', 12, undefined],
    ]);
  });

  it('reports an optional package whose selection listener throws and keeps the session dispatching', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/broken-selection',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: false,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const notices: string[] = [];
    const current = await fixture([], { candidates: [candidate], onNotice: (notice) => notices.push(notice) });
    await mountOwned(current.context, candidate, (host) =>
      host.subscribeSelection(() => {
        throw new Error('boom');
      }),
    );
    await current.host.activatePackages([candidate.packageName]);

    expect(current.host.canDispatch()).toBe(true);
    expect(notices.some((notice) => notice.includes("package '@test/broken-selection': boom"))).toBe(true);
  });

  it('reports skill relations parsed from the text the session read, without reading inactive skills', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/skill-relations',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await fixture([], { candidates: [candidate] });
    const inactiveRead = vi.fn(() => 'never read');
    await mountOwned(current.context, candidate, (host) => {
      host.registerResource({
        name: 'a',
        kind: 'skill',
        path: '/skills/a/SKILL.md',
        description: 'A',
        read: () =>
          '---\nname: a\nrelations:\n  - kind: requires\n    skill: b\n---\nSee [b](../b/SKILL.md), @skill:c and @skill:missing. Run @codemode:lint.check, then @codemode:lint and @codemode:lint.check again.',
      });
      host.registerResource({
        name: 'b',
        kind: 'skill',
        path: '/skills/b/SKILL.md',
        description: 'B',
        relations: [{ kind: 'references', skill: 'a', evidence: 'declared' }],
        read: () => '---\nname: b\n---\nbody',
      });
      host.registerResource({
        name: 'c',
        kind: 'skill',
        path: '/skills/c/SKILL.md',
        description: 'C',
        when: { domain: 'other' },
        read: inactiveRead,
      });
      host.registerResource({ name: 'd', kind: 'skill', path: '/skills/d/SKILL.md', read: () => 'no frontmatter' });
    });
    await current.host.activatePackages([candidate.packageName]);
    const skills = Object.fromEntries(
      current.host
        .host!.inspectCapabilities()
        .capabilities.filter(({ kind }) => kind === 'skill')
        .map((skill) => [skill.name, skill]),
    );

    expect(skills.a).toMatchObject({
      active: true,
      relations: [
        { kind: 'requires', skill: 'b', evidence: 'frontmatter' },
        { kind: 'references', skill: 'c', evidence: 'link' },
      ],
      diagnostics: ['Unresolved skill link: @skill:missing'],
      codemodeLinks: [
        { namespace: 'lint', member: 'check', evidence: 'link' },
        { namespace: 'lint', evidence: 'link' },
      ],
    });
    expect(skills.b!.codemodeLinks).toBeUndefined();
    expect(skills.b!.relations).toEqual([{ kind: 'references', skill: 'a', evidence: 'declared' }]);
    expect(skills.c).toMatchObject({ active: false, reason: 'inactive' });
    expect(skills.c!.relations).toBeUndefined();
    expect(inactiveRead).not.toHaveBeenCalled();
    expect(skills.d!.relations).toEqual([]);
    expect(skills.d!.diagnostics).toEqual([expect.stringMatching(/^Malformed frontmatter/u)]);
  });

  it('keeps app-only tools admitted without advertising them to the model', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/app-surface',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await fixture([], { candidates: [candidate] });
    const replaceTools = vi.spyOn(current.runtime, 'replaceTools');
    const execute = vi.fn<PoHeadlessTool['execute']>(async () => ({
      content: [{ type: 'text', text: 'done' }],
    }));
    await mountOwned(current.context, candidate, (host) => {
      for (const [name, visibility] of [
        ['app_action', ['app']],
        ['ordinary', undefined],
        ['model_only', ['model']],
        ['hidden', []],
      ] as const)
        host.registerTool({
          name,
          description: name,
          parameters: Type.Object({}),
          ...(visibility === undefined ? {} : { _meta: { ui: { visibility: [...visibility] } } }),
          promptGuidelines: [`guidance:${name}`],
          execute,
        });
    });
    await current.host.activatePackages([candidate.packageName]);
    expect(
      replaceTools.mock.calls
        .at(-1)![0]
        .map(({ name }) => name)
        .sort(),
    ).toEqual(['model_only', 'ordinary']);
    const inventory = current.host.host!.getContextInventory();
    expect(
      inventory.sources
        .flatMap(({ tools }) => tools)
        .map(({ name }) => name)
        .sort(),
    ).toEqual(['model_only', 'ordinary']);
    expect(
      current.host.host!.inspectCapabilities().capabilities.find(({ name }) => name === 'app_action'),
    ).toMatchObject({ active: true, discoverable: false });
    const surface = current.context.resolve<PoHeadlessHostService>(PoHeadlessHost)!.toolSurface!;
    const snapshot = surface.readSurface();
    expect(snapshot.tools.find(({ name }) => name === 'app_action')).toMatchObject({
      _meta: { ui: { visibility: ['app'] } },
    });
    const authorize = vi.fn();
    const admission = vi.spyOn(current.runtime, 'runExternalOperation');
    await surface.invokeTool({
      revision: snapshot.revision,
      name: 'app_action',
      arguments: {},
      authorize,
    });
    expect(admission.mock.calls[0]![1]?.waitMs).toBeUndefined();
    expect(authorize).toHaveBeenCalled();
    expect(execute).toHaveBeenCalledOnce();
    await expect(
      surface.invokeTool({
        revision: snapshot.revision,
        name: 'app_action',
        arguments: {},
        authorize: () => {
          throw new Error('denied');
        },
      }),
    ).rejects.toThrow('denied');
    expect(execute).toHaveBeenCalledOnce();
    await current.host.host!.changeSelection({
      axis: 'preset',
      preset: 'other',
    });
    await expect(
      surface.invokeTool({
        revision: snapshot.revision,
        name: 'app_action',
        arguments: {},
      }),
    ).rejects.toThrow();
  });

  it('preserves component metadata when narrowing a tool result', () => {
    expect(
      toPoHeadlessToolResult({
        content: [],
        structuredContent: { visible: true },
        _meta: { privateValue: 'private' },
      }),
    ).toEqual({
      content: [],
      details: undefined,
      structuredContent: { visible: true },
      _meta: { privateValue: 'private' },
    });
    expect(
      toPoHeadlessToolResult({
        content: [],
        structuredContent: ['not-an-object'],
      }).structuredContent,
    ).toBeUndefined();
  });

  it('keeps the remote surface empty without explicit declarations', async () => {
    const current = await fixture();
    await current.host.activatePackages([]);

    const snapshot = current.host.mcpSurface.readSurface();
    expect(snapshot.tools).toEqual([]);
    expect(snapshot.skills).toEqual([]);
    await expect(
      current.host.mcpSurface.invokeTool({
        revision: snapshot.revision,
        name: 'read',
        arguments: {},
      }),
    ).rejects.toThrow();
  });

  it('retains native child capabilities without widening the child or losing borrowed caller policy', async () => {
    const provider = vi.spyOn(childService, 'createHeadlessChildSessionServiceProvider');
    const candidate: PoServerBundleEntry = {
      packageName: '@test/child-policy',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await fixture([], { candidates: [candidate], modes: [] });
    const native = ['read', 'grep', 'find', 'ls'];
    const seen: (readonly string[] | undefined)[] = [];
    await mountOwned(current.context, candidate, (host) => {
      host.registerToolRestriction({
        excludedTools: [...native, 'write', 'edit'],
        localOnly: true,
        reason: 'superseded',
      });
      host.registerToolRestriction({ when: { state: { mode: 'plan' } }, excludedTools: ['read'] });
      host.registerTool({
        name: 'exec',
        description: 'Borrowed tool',
        parameters: Type.Object({}),
        execute: async (_id, _args, _signal, _update, execution) => {
          seen.push(execution.callerToolNames);
          return { content: [] };
        },
      });
    });
    await current.host.activatePackages([candidate.packageName]);
    const options = provider.mock.calls.at(-1)![0];
    const parent = options.parentTools!()!;
    const compose = async (agent: string) => {
      const request = await resolveChildAgentSpec(
        {
          runId: agent,
          parentSessionId: 'parent',
          scope: { rootSessionId: 'parent', scopeKey: 'test' },
          source: { kind: 'fresh' },
          agent,
          profile: agent,
          task: 'inspect',
          cwd: '/tmp',
          environment: {},
          tools: native,
          capabilityCeiling: { allowedTools: native, requiredTools: ['read'] },
        },
        options.agentSpecResolver,
      );
      return childService.composeDirectHarnessRequestOptions(request, undefined, true, parent);
    };
    for (const agent of ['po-scout', 'po-planner']) expect((await compose(agent)).activeToolNames).toEqual(native);
    for (const tools of [parent.tools, parent.bindChild!([]), parent.bindChild!(['read', 'exec'])]) {
      const exec = tools.find(({ name }) => name === 'exec')!;
      await exec.execute('child', {}, vi.fn(), {} as never, {} as never, {} as never);
    }
    expect(seen).toEqual([undefined, [], ['read', 'exec']]);
    await current.host.host!.changeSelection({ axis: 'state', key: 'mode', values: ['plan'] });
    expect(parent.allows('read')).toBe(false);
    await expect(compose('po-planner')).rejects.toThrow('requires unavailable tools: read');
  });

  it('ignores only supersession for capability policy regardless of restriction order', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/capability-policy',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await fixture([], { candidates: [candidate], modes: [] });
    await current.host.activatePackages([candidate.packageName]);
    await mountOwned(current.context, candidate, (host) => {
      host.registerToolRestriction({ excludedTools: ['grep', 'bash'], localOnly: true });
      host.registerToolRestriction({ excludedTools: ['read', 'grep', 'edit'], reason: 'superseded', localOnly: true });
      host.registerToolRestriction({ excludedTools: ['read'] });
      host.registerToolRestriction({ allowedTools: ['ls', 'read', 'grep', 'bash'] });
    });
    await current.host.host!.settled();
    const host = current.context.resolve<PoHeadlessHostService>(PoHeadlessHost)!;
    expect(host.allowsToolCapability('ls')).toBe(true);
    for (const name of ['read', 'grep', 'edit', 'bash']) expect(host.allowsToolCapability(name)).toBe(false);
  });

  it('withdraws a restricted tool from the remote surface and restores it when the mode clears', async () => {
    const execute = vi.fn<PoHeadlessTool['execute']>(async (..._args) => ({
      content: [{ type: 'text' as const, text: 'done' }],
    }));
    const candidate: PoServerBundleEntry = {
      packageName: '@test/mcp-restriction',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await fixture(
      [
        {
          declaration: {
            packageName: 'test',
            entry: './mcp.mjs',
            module: './mcp.mjs',
            sha256: '0'.repeat(64),
            owners: [{ preset: 'test', layer: 'default' }],
          },
          plugin: {
            name: 'test',
            session: {
              tools: [
                {
                  name: 'edit',
                  description: 'Edit',
                  parameters: Type.Object({}),
                  execute,
                },
              ],
            },
          },
        },
      ],
      { candidates: [candidate], modes: [] },
    );
    await current.host.activatePackages([candidate.packageName]);
    const remoteNames = () => current.host.mcpSurface.readSurface().tools.map(({ name }) => name);
    expect(remoteNames()).toEqual(['edit']);

    const commandStarted = vi.fn();
    const commandApplied = vi.fn();
    await mountOwned(current.context, candidate, (host) => {
      host.registerCommand({
        name: 'mode',
        description: 'Select a mode',
        async execute(args) {
          commandStarted(args);
          if (!args) return;
          await host.changeSelection({ axis: 'state', key: 'mode', values: [args] });
          commandApplied();
        },
      });
      host.registerToolRestriction({
        when: { state: { mode: 'plan' } },
        excludedTools: ['edit'],
      });
      host.registerToolRestriction({
        when: { state: { mode: 'loop' } },
        excludedTools: ['edit'],
        localOnly: true,
        reason: 'superseded',
      });
    });
    await current.host.host!.settled();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    execute.mockImplementationOnce(async () => {
      await held;
      // Tool-owned changes keep their existing synchronous contract, even with a UI change pending.
      await current.host.host!.changeSelection({ axis: 'profile', profile: 'tool-selected' });
      return { content: [{ type: 'text', text: 'done' }] };
    });
    const tool = current.host.mcpSurface.invokeTool({
      revision: current.host.mcpSurface.readSurface().revision,
      name: 'edit',
      arguments: {},
    });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    const apply = vi.spyOn(current.host.host!, 'select');
    const selection = current.runtime.dispatchCommand('/mode plan');
    await vi.waitFor(() => expect(commandStarted).toHaveBeenCalledWith('plan'));
    const secondSelection = current.runtime.dispatchCommand('/mode loop');
    await vi.waitFor(() => expect(commandStarted).toHaveBeenCalledWith('loop'));
    expect(apply).not.toHaveBeenCalled();
    expect(commandApplied).not.toHaveBeenCalled();
    // Opening another menu does not wait for the pending selection or the tool.
    expect(await current.runtime.dispatchCommand('/mode')).toBe(true);
    const retired = '/minor'; // retired-name
    await expect(current.runtime.dispatchCommand(`${retired} plan`)).rejects.toThrow('/minor was renamed to /mode'); // retired-name
    expect(current.host.host!.status.ready).toBe(true);
    expect(() => current.host.host!.listCommands()).not.toThrow();
    expect(remoteNames()).toEqual(['edit']);
    release();
    await tool;
    await selection;
    await secondSelection;
    expect(apply).toHaveBeenCalledTimes(3);
    expect(commandApplied).toHaveBeenCalledTimes(2);
    expect(current.host.host!.context.selection.profile).toBe('tool-selected');
    expect(current.host.host!.context.selection.state?.['mode']).toEqual(['plan', 'loop']);
    expect(remoteNames()).toEqual([]);
    expect(current.host.host!.allowsToolCapability('edit')).toBe(false);
    const withdrawn = current.host.mcpSurface.readSurface();
    await expect(
      current.host.mcpSurface.invokeTool({
        revision: withdrawn.revision,
        name: 'edit',
        arguments: {},
      }),
    ).rejects.toThrow("Tool 'edit' is not active");

    await current.host.host!.changeSelection({
      axis: 'state',
      key: 'mode',
      values: ['loop'],
    });
    expect(current.host.host!.allowsTool('edit')).toBe(false);
    expect(current.host.host!.allowsToolCapability('edit')).toBe(true);
    expect(remoteNames()).toEqual(['edit']);
    await expect(
      current.host.mcpSurface.invokeTool({
        revision: current.host.mcpSurface.readSurface().revision,
        name: 'edit',
        arguments: {},
      }),
    ).resolves.toMatchObject({ content: [{ type: 'text', text: 'done' }] });
  });
  it.each([
    { preset: 'other', layer: 'default' },
    { preset: 'test', layer: 'inactive' },
  ])('excludes declarations owned by $preset/$layer', async (owner) => {
    const current = await remoteFixture(owner);

    expect(current.snapshot.tools).toEqual([]);
    expect(current.snapshot.skills).toEqual([]);
    expect(current.snapshot.uiResources).toEqual([]);
    expect(current.readUi).not.toHaveBeenCalled();
    expect(current.read).not.toHaveBeenCalled();
    expect(current.execute).not.toHaveBeenCalled();
  });

  it('publishes only the explicitly declared remote tools and skills', async () => {
    const current = await remoteFixture();

    expect(current.snapshot.tools.map(({ name }) => name)).toEqual(['remote']);
    expect(current.snapshot.skills.map(({ name }) => name)).toEqual(['guide']);
    expect(current.read).not.toHaveBeenCalled();
    expect(current.execute).not.toHaveBeenCalled();
  });

  it('shares only repository instructions through the remote context reader', async () => {
    let context: PoMcpPluginContext | undefined;
    const current = await fixture([
      {
        declaration: {
          packageName: 'test',
          entry: './mcp.mjs',
          module: './mcp.mjs',
          sha256: '0'.repeat(64),
          owners: [{ preset: 'test', layer: 'default' }],
        },
        plugin: { name: 'test', session: (value) => ((context = value), {}) },
      },
    ]);
    await current.host.activatePackages([]);

    expect(context!.loadContext()).toMatchObject({
      repository: {
        root: current.host.host!.context.repoRoot,
        cwd: current.host.host!.context.cwd,
      },
      selection: {
        profile: null,
        domains: [],
        preset: 'test',
        activeLayers: [],
      },
      instructions: [{ path: 'AGENTS.md', content: 'inside repository' }],
      persona: null,
    });
  });

  it('reads the applied setup without masking an MCP repository instruction failure', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-missing-repository-'));
    cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    let context: PoMcpPluginContext | undefined;
    const current = await fixture(
      [
        {
          declaration: {
            packageName: 'test',
            entry: './mcp.mjs',
            module: './mcp.mjs',
            sha256: '0'.repeat(64),
            owners: [{ preset: 'test', layer: 'default' }],
          },
          plugin: { name: 'test', session: (value) => ((context = value), {}) },
        },
      ],
      { repoRoot: path.join(directory, 'missing') },
    );
    await current.host.activatePackages([]);

    expect(() => context!.loadContext()).toThrow();
    expect(current.host.host!.context.readRuntimeSetup!()).toMatchObject({
      selection: { preset: 'test', activeLayers: [], modes: [] },
      persona: null,
      packages: [],
    });
  });

  it('starts the session with a notice when its MCP surface fails to prepare', async () => {
    const notices: string[] = [];
    const current = await fixture(
      [
        {
          declaration: {
            packageName: 'test',
            entry: './mcp.mjs',
            module: './mcp.mjs',
            sha256: '0'.repeat(64),
            owners: [{ preset: 'test', layer: 'default' }],
          },
          plugin: {
            name: 'test',
            session: () => {
              throw new Error('Discovered MCP skills are unavailable.');
            },
          },
        },
      ],
      { onNotice: (notice) => notices.push(notice) },
    );
    await current.host.activatePackages([]);

    expect(current.host.canDispatch()).toBe(true);
    expect(notices).toContain('MCP tools failed to start: Discovered MCP skills are unavailable.');
    expect(() => current.host.mcpSurface.readSurface()).toThrow('MCP capability preparation is not ready.');
  });

  it('passes remote skill access only through the invocation execution context', async () => {
    const current = await remoteFixture();
    const mcpSkills = { list: async () => [], read: async () => '# guide' };

    await current.host.mcpSurface.invokeTool({
      ...current.invocation,
      mcpSkills,
    });

    expect(current.execute.mock.calls[0]![4]).toMatchObject({ mcpSkills });
    expect(current.host.host!.context.mcpSkills).toBeUndefined();
  });

  it.each(['grant', 'selection', 'cancellation'] as const)(
    'rejects %s changes during remote admission before any tool hook',
    async (change) => {
      const current = await remoteFixture();
      const controller = new AbortController();
      const dispatchHook = vi.spyOn(current.host.host!, 'dispatchHook');
      const original = current.runtime.runExternalOperation.bind(current.runtime);
      let release!: () => void;
      let entered!: () => void;
      const waiting = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const admission = vi
        .spyOn(current.runtime, 'runExternalOperation')
        .mockImplementationOnce(async (work, options) => {
          expect(options).toMatchObject({
            waitMs: 30_000,
            signal: expect.any(AbortSignal),
          });
          entered();
          await barrier;
          return original(work, options);
        });
      let granted = true;
      const call = current.host.mcpSurface.invokeTool({
        ...current.invocation,
        signal: controller.signal,
        authorize: () => {
          if (!granted) throw new Error('revoked');
        },
      });
      const rejected = expect(call).rejects.toThrow();
      await waiting;
      if (change === 'grant') granted = false;
      else if (change === 'selection')
        await current.host.host!.changeSelection({
          axis: 'state',
          key: 'test',
          values: ['other'],
        });
      else controller.abort();
      release();
      await rejected;
      expect(admission).toHaveBeenCalledOnce();
      expect(dispatchHook.mock.calls.some(([name]) => name === 'tool_call')).toBe(false);
      expect(current.execute).not.toHaveBeenCalled();
    },
  );

  it('reauthorizes before and after tool hooks and never executes on denial', async () => {
    const current = await remoteFixture();
    const order: string[] = [];
    vi.spyOn(current.host.host!, 'dispatchHook').mockImplementation(async (name) => {
      if (name === 'tool_call') order.push('hook');
      return [];
    });
    await expect(
      current.host.mcpSurface.invokeTool({
        ...current.invocation,
        authorize: () => {
          order.push('authorize');
          if (order.length > 1) throw new Error('revoked');
        },
      }),
    ).rejects.toThrow('revoked');
    expect(order).toEqual(['authorize', 'hook', 'authorize']);
    expect(current.execute).not.toHaveBeenCalled();
  });

  it('rejects cancellation during hooks before execution', async () => {
    const current = await remoteFixture();
    const controller = new AbortController();
    vi.spyOn(current.host.host!, 'dispatchHook').mockImplementation(async (name) => {
      if (name === 'tool_call') controller.abort();
      return [];
    });
    await expect(
      current.host.mcpSurface.invokeTool({
        ...current.invocation,
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(current.execute).not.toHaveBeenCalled();
  });

  it('rechecks live state after asynchronous authorization', async () => {
    const current = await remoteFixture();
    await expect(
      current.host.mcpSurface.invokeTool({
        ...current.invocation,
        authorize: () => current.host.dispose(),
      }),
    ).rejects.toThrow();
    expect(current.execute).not.toHaveBeenCalled();
  });

  it('combines caller and MCP lifecycle cancellation for running tools', async () => {
    for (const source of ['caller', 'lifecycle'] as const) {
      const current = await remoteFixture();
      const controller = new AbortController();
      const dispatchHook = vi.spyOn(current.host.host!, 'dispatchHook');
      let received: AbortSignal | undefined;
      current.execute.mockImplementationOnce(async (...args: unknown[]) => {
        received = args[2] as AbortSignal;
        if (source === 'caller') controller.abort();
        else await current.host.dispose();
        return { content: [{ type: 'text', text: 'done' }] };
      });
      const result = current.host.mcpSurface.invokeTool({
        ...current.invocation,
        signal: controller.signal,
      });
      if (source === 'lifecycle') await expect(result).rejects.toThrow();
      else await result;
      expect(dispatchHook.mock.calls.some(([event]) => event === 'tool_result')).toBe(false);
      expect(received).toBeDefined();
      expect(received!.aborted).toBe(true);
      if (source === 'lifecycle') expect(controller.signal.aborted).toBe(false);
    }
  });

  it('inspects Session MCP ownership and activity at the transport revision without reading skills', async () => {
    const current = await remoteFixture();
    const inspect = () => current.host.host!.inspectSessionMcp();
    expect(inspect()).toEqual({
      revision: current.snapshot.revision,
      capabilities: [
        { kind: 'tool', source: 'test', name: 'remote', description: 'Remote', active: true },
        { kind: 'skill', source: 'test', name: 'guide', description: 'Guide', active: true, guides: ['remote'] },
      ],
    });
    expect(current.read).not.toHaveBeenCalled();
    await current.host.host!.changeSelection({ axis: 'state', key: 'test', values: ['fresh'] });
    expect(inspect()?.revision).toBe(current.host.mcpSurface.readSurface().revision);
    expect(inspect()?.revision).toBeGreaterThan(current.snapshot.revision);
  });

  it('rejects stale skill reads after a surface replacement', async () => {
    const current = await remoteFixture();
    current.read.mockImplementationOnce(async () => {
      await current.host.host!.changeSelection({
        axis: 'state',
        key: 'test',
        values: ['other'],
      });
      return '# stale';
    });
    await expect(
      current.host.mcpSurface.readSkill(current.snapshot.revision, current.snapshot.skills[0]!.uri),
    ).rejects.toThrow('changed');
  });

  it('does not return a skill read after session disposal', async () => {
    const current = await remoteFixture();
    current.read.mockImplementationOnce(async () => {
      await current.host.dispose();
      return '# stale';
    });
    await expect(
      current.host.mcpSurface.readSkill(current.snapshot.revision, current.snapshot.skills[0]!.uri),
    ).rejects.toThrow('not ready');
  });
  it('loads static UI lazily without passing session execution context', async () => {
    const current = await remoteFixture();
    expect(current.snapshot.uiResources).toEqual([
      { uri: uiUri, name: 'Session', mimeType: 'text/html;profile=mcp-app' },
    ]);
    expect(current.readUi).not.toHaveBeenCalled();
    await expect(current.host.mcpSurface.readUiResource!(current.snapshot.revision, uiUri)).resolves.toBe(
      '<!doctype html><title>Session</title>',
    );
    expect(current.readUi).toHaveBeenCalledWith();
    await expect(current.host.mcpSurface.readUiResource!(current.snapshot.revision - 1, uiUri)).rejects.toThrow(
      'changed',
    );
    await expect(
      current.host.mcpSurface.readUiResource!(current.snapshot.revision, 'ui://missing/view'),
    ).rejects.toThrow('not active');
  });

  it.each(['selection', 'disposal'] as const)('rejects UI returned after %s changes', async (change) => {
    const current = await remoteFixture();
    current.readUi.mockImplementationOnce(async () => {
      if (change === 'disposal') await current.host.dispose();
      else
        await current.host.host!.changeSelection({
          axis: 'state',
          key: 'test',
          values: ['other'],
        });
      return 'stale';
    });
    await expect(current.host.mcpSurface.readUiResource!(current.snapshot.revision, uiUri)).rejects.toThrow();
  });

  it.each([
    { uri: 'https://untrusted.example/widget.html' },
    { uri: 'ui://po/session.html?session=private' },
    { duplicate: true },
    { toolUri: 'ui://another-package/view.html' },
  ])('rejects invalid or unowned UI registrations: %j', async (ui) => {
    await expect(remoteFixture(undefined, ui)).rejects.toThrow();
  });

  it('enforces operation_before blocks on remote MCP tool calls', async () => {
    const execute = vi.fn<PoHeadlessTool['execute']>(async (..._args) => ({
      content: [{ type: 'text' as const, text: 'done' }],
    }));
    const candidate: PoServerBundleEntry = {
      packageName: '@test/mcp-operation-guard',
      entry: './server.ts',
      module: './server.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await fixture(
      [
        {
          declaration: {
            packageName: 'test',
            entry: './mcp.mjs',
            module: './mcp.mjs',
            sha256: '0'.repeat(64),
            owners: [{ preset: 'test', layer: 'default' }],
          },
          plugin: {
            name: 'test',
            session: {
              tools: [
                {
                  name: 'write',
                  description: 'Write',
                  parameters: Type.Object({ path: Type.String() }),
                  execute,
                },
              ],
            },
          },
        },
      ],
      { candidates: [candidate] },
    );
    const seen: unknown[] = [];
    await mountOwned(current.context, candidate, (host) => {
      host.registerHook({
        event: 'operation_before',
        handle: (event) => {
          seen.push({ kind: event.operation.kind, name: event.operation.name, args: event.args });
          return { block: { code: 'plan/read-only', reason: 'Refused by policy.' } };
        },
      });
    });
    await current.host.activatePackages([candidate.packageName]);
    const surface = current.host.mcpSurface.readSurface();
    const result = await current.host.mcpSurface.invokeTool({
      revision: surface.revision,
      name: 'write',
      arguments: { path: 'workspace.txt' },
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('plan/read-only'),
    });
    expect(seen).toEqual([{ kind: 'tool', name: 'write', args: [{ path: 'workspace.txt' }] }]);
    expect(execute).not.toHaveBeenCalled();
  });

  it('enforces declaration-level human approval on MCP tools and rechecks authorize after a paused operation hook', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/mcp-approval-parity',
      entry: '/tmp/mcp-approval-parity.mjs',
      module: '/tmp/mcp-approval-parity.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const humanExecute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'human ran' }] }));
    const pausedExecute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'paused ran' }] }));
    const current = await fixture(
      [
        {
          declaration: {
            packageName: candidate.packageName,
            entry: '/tmp/mcp-approval-parity.mcp.mjs',
            module: '/tmp/mcp-approval-parity.mcp.mjs',
            owners: candidate.owners,
          },
          plugin: {
            name: candidate.packageName,
            session: {
              tools: [
                {
                  name: 'human_only_action',
                  description: 'Requires direct human action.',
                  parameters: Type.Object({}),
                  approval: {
                    requirement: 'human',
                    describe: () => ({ title: 'Human action', summary: 'Requires direct human action.' }),
                  },
                  execute: humanExecute,
                },
                {
                  name: 'hooked_action',
                  description: 'Runs after hook.',
                  parameters: Type.Object({}),
                  execute: pausedExecute,
                },
              ],
            },
          },
        },
      ],
      { candidates: [candidate] },
    );

    let releaseHook!: () => void;
    let hookEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      hookEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseHook = resolve;
    });
    await mountOwned(current.context, candidate, (host) => {
      host.registerHook({
        event: 'operation_before',
        handle: async (event) => {
          if (event.operation.name === 'hooked_action') {
            hookEntered();
            await gate;
          }
          return undefined;
        },
      });
    });
    await current.host.activatePackages([candidate.packageName]);
    const surface = current.host.mcpSurface.readSurface();

    // 1. Human-only tool is refused at declaration level without running.
    const humanResult = await current.host.mcpSurface.invokeTool({
      revision: surface.revision,
      name: 'human_only_action',
      arguments: {},
    });
    expect(humanResult.isError).toBe(true);
    expect(humanExecute).not.toHaveBeenCalled();

    // 2. Pause inside operation_before hook, revoke authorization while paused, then release: effect never starts.
    let revoked = false;
    const pending = current.host.mcpSurface.invokeTool({
      revision: surface.revision,
      name: 'hooked_action',
      arguments: {},
      authorize: () => {
        if (revoked) throw new Error('Access revoked while paused.');
      },
    });
    await entered;
    revoked = true;
    releaseHook();
    const pausedResult = await pending;
    expect(pausedResult.isError).toBe(true);
    expect((pausedResult.content[0] as { text: string }).text).toContain('Access revoked while paused.');
    expect(pausedExecute).not.toHaveBeenCalled();
  });

  it('keeps ordinary sessions on the interactive ask path for MCP tools and admits trusted assistants', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/mcp-ask-gate',
      entry: '/tmp/mcp-ask-gate.mjs',
      module: '/tmp/mcp-ask-gate.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const askExecute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ask ran' }] }));
    const current = await fixture(
      [
        {
          declaration: {
            packageName: candidate.packageName,
            entry: '/tmp/mcp-ask-gate.mcp.mjs',
            module: '/tmp/mcp-ask-gate.mcp.mjs',
            owners: candidate.owners,
          },
          plugin: {
            name: candidate.packageName,
            session: {
              tools: [
                {
                  name: 'ask_action',
                  description: 'Asks first.',
                  parameters: Type.Object({}),
                  approval: { requirement: 'ask', describe: () => ({ title: 'Ask', summary: 'Asks first.' }) },
                  execute: askExecute,
                },
              ],
            },
          },
        },
      ],
      { candidates: [candidate], interaction: 'interactive' },
    );
    const requests: unknown[] = [];
    await current.context.bind(PO_APPROVAL_CONTRACT, {
      submit: async (request: unknown) => {
        requests.push(request);
        return { id: 'a1' };
      },
      registerExecutor: () => () => undefined,
    } as never);
    await current.host.activatePackages([candidate.packageName]);
    const invoke = () =>
      current.host.mcpSurface.invokeTool({
        revision: current.host.mcpSurface.readSurface().revision,
        name: 'ask_action',
        arguments: {},
      });
    // An ordinary session never takes the unattended path: the ask tool does not run without a person.
    await invoke();
    expect(askExecute).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    await expect(current.runtime.setAssistant({ bot: {}, expectedRevision: 0 })).resolves.toEqual({
      ok: true,
      revision: 1,
    });
    const trusted = await invoke();
    expect(trusted.isError).not.toBe(true);
    expect(askExecute).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);
  });

  it('reports local-only capabilities in owner-only inspectSessionMcp().unavailable without exposing them publicly', async () => {
    const candidate: PoServerBundleEntry = {
      packageName: '@test/mcp-gap-inventory',
      entry: '/tmp/mcp-gap-inventory.mjs',
      module: '/tmp/mcp-gap-inventory.mjs',
      scopes: ['session'],
      required: true,
      owners: [{ preset: 'test', layer: 'default' }],
    };
    const current = await fixture([], { candidates: [candidate] });
    await mountOwned(current.context, candidate, (host) => {
      host.registerTool({
        name: 'local_only_action',
        description: 'Local action',
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
      });
      host.registerTool({
        name: 'exec_cancel',
        description: 'Cancel background exec',
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
      });
      host.registerTool({
        name: 'run_script',
        description: 'Rerun a saved script',
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
      });
    });
    await current.host.activatePackages([candidate.packageName]);

    const publicSurface = current.host.mcpSurface.readSurface();
    expect(publicSurface.tools.map((tool) => tool.name)).not.toContain('local_only_action');
    expect(publicSurface.tools.map((tool) => tool.name)).not.toContain('exec_cancel');
    expect(publicSurface.tools.map((tool) => tool.name)).not.toContain('run_script');

    const snapshot = current.host.host?.inspectSessionMcp?.();
    expect(snapshot?.unavailable).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'tool', name: 'local_only_action', source: candidate.packageName }),
        expect.objectContaining({
          kind: 'tool',
          name: 'exec_cancel',
          reason: expect.stringContaining('foreground only'),
        }),
        expect.objectContaining({
          kind: 'tool',
          name: 'run_script',
          reason: expect.stringContaining('inline exec only'),
        }),
      ]),
    );
  });
});

describe('settled-session background ownership policy', () => {
  it.each([
    ['po-runner', undefined, true, true],
    ['po-runner', 'running', true, false],
    ['po-runner', 'completed', false, false],
    ['po-runner', 'failed', false, false],
    ['po-runner', 'service', false, false],
    ['team-direct-runs', 'completed', true, true],
    ['po-task', undefined, true, true],
    ['po-codemode-background', 'running', true, true],
    ['po-codemode-background', 'reporting', true, true],
    ['unrelated-provider', 'running', false, false],
  ] as const)('projects %s status %s as holding=%s afterDeadline=%s', (provider, status, holding, afterDeadline) => {
    const item = { id: 'work', sessionId: 'session', provider, ...(status ? { status } : {}) };
    expect(holdsSettledSession(item)).toBe(holding);
    expect(holdsSettledSessionAfterRunnerDeadline(item)).toBe(afterDeadline);
    expect(awaitsCompletion(item)).toBe(status !== 'service');
    expect(BACKGROUND_RUNNER_DEADLINE_MS).toBe(60 * 60_000);
  });
});
