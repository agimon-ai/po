import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PO_READINESS_CONTRACT, createPoReadinessCoordinator } from '@agimon-ai/po-config/readiness';
import { PO_BACKGROUND_WORK_CONTRACT, type BackgroundWorkProvider } from '@agimon-ai/po-core/backgroundWork';
import {
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import type { PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createPoDb } from '@agimon-ai/po-db';
import { openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { Schema as S } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WORKFLOW_TOOLS_TOOL_NAME } from '../../../src/constants/workflow';
import { workflowToolsInputSchema } from '../../../src/schemas/workflowPi';
import { WORKFLOW_ARTIFACT_CONTRACT } from '../../../src/services/workflowArtifacts';
import { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import { openWorkflowStore } from '../../helpers/workflowDatabase';
import { createTestWorkflowRuntime, seedRunRecord } from '../../helpers/workflowRuntime';
import { openWorkflowSession } from '../../helpers/workflowScopes';

// The real telemetry would export to whatever log-sink collector this machine runs.
vi.mock('@agimon-ai/po-core/telemetry', () => ({
  createPoTelemetry: () => ({
    recordEvent: vi.fn(async () => undefined),
    recordWarning: vi.fn(async () => undefined),
    recordError: vi.fn(async () => undefined),
    shutdown: vi.fn(async () => undefined),
  }),
}));

const LIST_FAILED = 'list-failed';
const WORKSPACE = '/tmp';
const LOOP_ID = 'loop-1';
const SECRET_TOKEN = 'secret-token';
const OWNER = 'owner';
const SESSION_SCOPE = 'session';
const BACKGROUND_GENERATION = 'test';
const WORKFLOW_PACKAGE = '@agimon-ai/po-workflow';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function temporaryDirectory(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function readJson(result: Awaited<ReturnType<PoHeadlessTool['execute']>>): unknown {
  const text = result.content.find((item) => item.type === 'text');
  if (text?.type !== 'text') throw new Error('Missing list text');
  return JSON.parse(text.text);
}

/** Mounts the real session plugin, engine and registries with only the host services list-failed reaches. */
async function mountWorkflowTools(
  options: { environment?: Record<string, string>; artifactRoot?: string; db?: ReturnType<typeof createPoDb> } = {},
) {
  const directory = temporaryDirectory('workflow-list-failed-session-');
  const environment = options.environment ?? {};
  const registration = { dispose: vi.fn() };
  const tools: PoHeadlessTool[] = [];
  const execution = {
    cwd: directory,
    repoRoot: directory,
    sessionId: 'workflow-list-failed-test',
    environment,
    selection: { preset: 'copilot', activeLayers: [], domains: [], state: { mode: [] } },
    client: { notify: vi.fn(), request: vi.fn(), setStatus: vi.fn() },
    session: { entries: vi.fn(() => []), appendCustomEntry: vi.fn(), activity: vi.fn() },
  } as unknown as PoHeadlessExecutionContext;
  const host = {
    forOwner: () => host,
    context: execution,
    changeSelection: vi.fn(async () => undefined),
    assertActive: vi.fn(),
    subscribeSelection: vi.fn(() => () => undefined),
    registerToolRestriction: vi.fn(() => registration),
    registerActivity: vi.fn(() => registration),
    registerResource: vi.fn(() => registration),
    registerCommand: vi.fn(() => registration),
    registerHook: vi.fn(() => registration),
    registerTool: (tool: PoHeadlessTool) => {
      tools.push(tool);
      return registration;
    },
  } as unknown as PoHeadlessHostService;
  const serverHost = {
    scope: SESSION_SCOPE,
    registerApi: () => ({ mounted: true, dispose: vi.fn() }),
    registerChannel: () => registration,
    context: {
      cwd: directory,
      environment,
      homeDirectory: directory,
      directEvents: { publish: vi.fn(), subscribe: vi.fn(() => () => undefined) },
    },
  } as unknown as PoServerHostService;
  const workflowRuntime = createTestWorkflowRuntime({
    cwd: directory,
    homeDirectory: directory,
    temporaryDirectory: directory,
    baseEnvironment: environment,
  });
  const registerBackground = vi.fn((provider: BackgroundWorkProvider) => ({
    provider: provider.provider,
    generation: BACKGROUND_GENERATION,
    update: vi.fn(),
    dispose: vi.fn(),
  }));
  const readiness = createPoReadinessCoordinator();
  const scopes = await openWorkflowSession({
    serverHost,
    directory,
    agent: host,
    ...(options.db ? { db: options.db } : {}),
    bind: async (session, hostScope) => {
      await session.bind(PO_BACKGROUND_WORK_CONTRACT, {
        generation: BACKGROUND_GENERATION,
        register: registerBackground,
        snapshot: () => ({ items: [], errors: [] }),
      });
      await session.bind(PO_READINESS_CONTRACT, readiness);
      if (options.artifactRoot !== undefined)
        await hostScope.bind(WORKFLOW_ARTIFACT_CONTRACT, {
          rootForSession: async () => options.artifactRoot,
          registerWorkflowVisibility: () => () => undefined,
        });
    },
  });
  cleanups.push(() => scopes.dispose());
  await scopes.install();
  await vi.waitFor(() => {
    expect(registerBackground).toHaveBeenCalledOnce();
  });
  // The mount returns before startup has read history; these tests spy on a settled session.
  await vi.waitFor(() => {
    expect(readiness.read(WORKFLOW_PACKAGE)?.state).toBe('ready');
  });
  const tool = tools.find(({ name }) => name === WORKFLOW_TOOLS_TOOL_NAME);
  if (!tool) throw new Error(`${WORKFLOW_TOOLS_TOOL_NAME} was not registered`);
  return {
    workflowRuntime,
    listFailed: (parameters: Record<string, unknown> = {}) =>
      tool.execute('list', { action: LIST_FAILED, ...parameters }, undefined, undefined, execution),
  };
}

describe('workflow_tools list-failed', () => {
  it('lists only failed runs matching every exact env pair and returns an allowlisted summary', async () => {
    const test = await mountWorkflowTools();
    const record = {
      runKey: 'broken',
      workspace: WORKSPACE,
      stage: 'error',
      displayName: 'Broken',
      env: { LOOP_ID, OWNER, TOKEN: SECRET_TOKEN },
      startedAt: '2026-08-20T12:00:00Z',
      finishedAt: '2026-08-20T12:01:00Z',
      outcome: 'failed',
      failedJob: 'build',
      errorMessage: 'secret-error',
      secretFile: '/secret-file',
    };
    const listRuns = vi
      .spyOn(WorkflowRegistryService.prototype, 'listRuns')
      .mockResolvedValue([
        record,
        { ...record, runKey: 'active', stage: 'running' },
        { ...record, runKey: 'done', stage: 'completed' },
        { ...record, runKey: 'prefix', env: { LOOP_ID: 'loop-10', OWNER } },
        { ...record, runKey: 'wrong-owner', env: { LOOP_ID, OWNER: 'other' } },
        { ...record, runKey: 'missing-env', env: undefined },
      ] as never);
    const requestStop = vi.spyOn(WorkflowRegistryService.prototype, 'requestStop');
    const runDirectoryFor = vi.spyOn(WorkflowRegistryService.prototype, 'runDirectoryFor');
    const claimRunRecovery = vi.spyOn(WorkflowRegistryService.prototype, 'claimRunRecovery');

    const result = await test.listFailed({ workspace: WORKSPACE, env: { LOOP_ID, OWNER } });

    expect(result.isError).not.toBe(true);
    expect(readJson(result)).toEqual([
      {
        runKey: 'broken',
        workspace: WORKSPACE,
        displayName: 'Broken',
        outcome: 'failed',
        failedJob: 'build',
        updatedAt: record.finishedAt,
      },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/secret|TOKEN|LOOP_ID|OWNER|env/);
    expect(listRuns).toHaveBeenLastCalledWith(WORKSPACE);
    expect(requestStop).not.toHaveBeenCalled();
    expect(runDirectoryFor).not.toHaveBeenCalled();
    expect(claimRunRecovery).not.toHaveBeenCalled();
    expect((await test.listFailed({ runKey: 'missing' })).content).toEqual([{ type: 'text', text: '[]' }]);
    listRuns.mockResolvedValue([{ ...record, finishedAt: undefined }] as never);
    expect(JSON.stringify(await test.listFailed())).toContain(record.startedAt);
  });

  it('lists legacy, attached and discovered registry homes without reconciling or writing records', async () => {
    const directory = temporaryDirectory('workflow-list-failed-');
    const agentDirectory = path.join(directory, 'agent');
    const legacy = path.join(directory, 'legacy');
    const attached = path.join(directory, 'attached');
    const discovered = path.join(agentDirectory, 'po-artifacts', 'previous-session', 'workflow');
    const db = createPoDb({ database: await openNodeSqliteDatabase(':memory:') });
    const store = await openWorkflowStore({ db });
    const seeding = createTestWorkflowRuntime({
      cwd: directory,
      homeDirectory: directory,
      temporaryDirectory: directory,
      baseEnvironment: {},
      workflowStore: store,
    });
    const homes = [legacy, path.join(attached, 'workflow'), discovered];
    const registries = homes.map((home) => new WorkflowRegistryService(seeding, home));
    // A launched run's bytes live under its home, which is how discovery finds a released session's history.
    for (const home of homes) fs.mkdirSync(path.join(home, 'workspaces', 'repo', 'runs'), { recursive: true });
    for (const [index, registry] of registries.entries())
      for (const stage of ['error', 'running'])
        await seedRunRecord(registry, {
          runId: crypto.randomUUID(),
          runKey: `${stage}-${index}`,
          workspace: 'repo',
          displayName: `Run ${index}`,
          stage,
          dryRun: false,
          startedAt: '2020-01-01T00:00:00Z',
          workflowPath: '/tmp/workflow.yml',
          env: { LOOP_ID, TOKEN: SECRET_TOKEN },
          pid: 99999999,
        } as never);
    const snapshot = async () => JSON.stringify(await Promise.all(registries.map((registry) => registry.listRuns())));
    const before = await snapshot();
    const test = await mountWorkflowTools({
      artifactRoot: attached,
      environment: { WORKFLOW_MCP_HOME: legacy, PI_CODING_AGENT_DIR: agentDirectory },
      db,
    });
    const write = vi.spyOn(test.workflowRuntime.fs, 'writeFile');

    const result = await test.listFailed({ env: { LOOP_ID } });

    expect(result.isError).not.toBe(true);
    expect((readJson(result) as { runKey: string }[]).map((record) => record.runKey).sort()).toEqual([
      'error-0',
      'error-1',
      'error-2',
    ]);
    expect(write).not.toHaveBeenCalled();
    expect(await snapshot()).toBe(before);
    expect(JSON.stringify(result)).not.toContain(SECRET_TOKEN);
  });

  it('allows optional runKey and env only for list-failed without weakening recovery validation', () => {
    expect(S.decodeUnknownResult(workflowToolsInputSchema)({ action: LIST_FAILED })._tag === 'Success').toBe(true);
    expect(
      S.decodeUnknownResult(workflowToolsInputSchema)({ action: LIST_FAILED, runKey: 'key', env: { LOOP: '1' } })
        ._tag === 'Success',
    ).toBe(true);
    for (const action of ['recover', 'recovery-evidence']) {
      expect(S.decodeUnknownResult(workflowToolsInputSchema)({ action })._tag === 'Success').toBe(false);
      expect(S.decodeUnknownResult(workflowToolsInputSchema)({ action, runKey: '' })._tag === 'Success').toBe(false);
      expect(
        S.decodeUnknownResult(workflowToolsInputSchema)({ action, runKey: 'key', env: {} })._tag === 'Success',
      ).toBe(false);
      expect(
        S.decodeUnknownResult(workflowToolsInputSchema)({ action, runKey: 'key', dryRun: true, runner: 'runner' })
          ._tag === 'Success',
      ).toBe(true);
    }
    for (const extra of [
      { runKey: '' },
      { env: { LOOP: 1 } },
      { dryRun: true },
      { runner: 'runner' },
      { unknown: true },
    ]) {
      expect(
        S.decodeUnknownResult(workflowToolsInputSchema)({ action: LIST_FAILED, ...extra })._tag === 'Success',
      ).toBe(false);
    }
  });
});
