import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';

import {
  PoHeadlessHost,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
} from '@agimon-ai/po-core/headless';
import type { PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import { PO_SESSION_TEMP_DIR } from '@agimon-ai/po-core/platform';
import { isPoEffectServerPlugin, type PoEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { PO_WORKFLOW_ADMISSIONS_CONTRACT, PO_WORKFLOW_RUNS_CONTRACT } from '@agimon-ai/po-core/workflow';
import {
  createPoDb,
  migrationRunner,
  PO_DB_CONTRACT,
  PO_DB_READINESS_CONTRACT,
  PO_DB_SCOPED_PROVIDER,
  scopedNamespace,
} from '@agimon-ai/po-db';
import { createNodePlatform, openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { Logger, Tracer } from 'effect';
import { expect, it, vi } from 'vitest';

import { serverPlugin as gitPlugin } from '../../generated/server';
import { GIT_WORKFLOWS_CONTRACT } from '../../src/schemas/worktreeWorkflows';
import { createWorktreeGit, remoteBranchHead } from '../../src/services/gitCli';
import { registryFile } from '../../src/services/paths';
import { createWorktreeOperations } from '../../src/services/worktreeOperations';
import { createWorktreeRegistry } from '../../src/services/worktreeRegistry';
import { createGitSandbox, createTestGitHost } from '../support/gitSandbox';

const testHost = createTestGitHost();

it('verifies the exact configured remote branch, not a stale tracking ref or same-named repository directory', async () => {
  const sandbox = createGitSandbox('po-git-workflow-delivery-');
  try {
    const repository = sandbox.repository('repository');
    const remote = sandbox.remote(repository, 'origin');
    const head = sandbox.git(repository, 'rev-parse', 'HEAD').trim();
    sandbox.git(repository, 'clone', '-q', '--bare', remote, path.join(repository, 'decoy'));
    sandbox.git(repository, 'update-ref', 'refs/remotes/origin/stale', head);
    const operation = { env: sandbox.env, signal: new AbortController().signal, host: testHost };
    expect(await remoteBranchHead(repository, 'origin', 'main', operation)).toBe(head);
    expect(await remoteBranchHead(repository, 'origin', 'stale', operation)).toBeUndefined();
    expect(await remoteBranchHead(repository, 'decoy', 'main', operation)).toBeUndefined();
  } finally {
    sandbox.dispose();
  }
});

it('refuses stale cleanup of an otherwise matching retained checkout under the canonical lock', async () => {
  const sandbox = createGitSandbox('po-git-workflow-retained-');
  const environment = { ...sandbox.env, HOME: sandbox.root, PO_HOME: path.join(sandbox.root, 'admitted-po') };
  vi.stubEnv('GIT_CONFIG_GLOBAL', sandbox.env.GIT_CONFIG_GLOBAL!);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('HOME', environment.HOME);
  vi.stubEnv('PO_HOME', environment.PO_HOME);
  try {
    const repository = sandbox.repository('repository');
    sandbox.remote(repository, 'origin');
    const closeSession = vi.fn(async () => undefined);
    const operations = createWorktreeOperations({
      git: createWorktreeGit(undefined, undefined, undefined, testHost),
      host: testHost,
      homeDir: sandbox.root,
      environment,
      sessionService: {
        create: async (request) => ({ sessionId: 'child', cwd: request.cwd }),
        close: closeSession,
        isLive: () => true,
      },
    });
    const context = { cwd: repository, sessionId: 'parent' };
    const record = await operations.spawn(
      context,
      { branch: 'workflow-retained', baseRef: 'origin/main' },
      {
        workflow: { attemptId: 'retained', fingerprint: 'digest' },
      },
    );
    const admitted = { ...record.workflow!, state: 'admitted' as const, admissionId: 'admission', runId: 'run' };
    await operations.linkWorkflow(context, record.id, admitted);
    const expected = {
      ...admitted,
      sessionId: record.sessionId,
      path: record.path,
      head: sandbox.git(record.path, 'rev-parse', 'HEAD').trim(),
    };
    await operations.linkWorkflow(context, record.id, { ...admitted, state: 'retained' });
    await expect(operations.close(context, record.id, false, expected)).rejects.toMatchObject({
      code: 'invalid_request',
    });
    expect(closeSession).not.toHaveBeenCalled();
    expect(fs.existsSync(record.path)).toBe(true);
    expect(sandbox.git(record.path, 'rev-parse', 'HEAD').trim()).toBe(expected.head);
    expect((await operations.status(context, record.id)).record.workflow?.state).toBe('retained');
  } finally {
    vi.unstubAllEnvs();
    sandbox.dispose();
  }
});

/** Real published workflow composition, SQLite, shell steps, Git worktrees and registry. Only session hosting is a fixture. */
// Cross-package proof: it needs po-workflow's Effect plugin build. Until po-workflow is migrated its
// published entry is still a Effect plugin, which a PoServerScope cannot install, so the proof waits.
const workflowPlugin: unknown = await import('@agimon-ai/po-workflow/extensions/server').then(
  (module: { serverPlugin?: unknown }) => module.serverPlugin,
  // A Effect-era build fails to load against the cut-over po-core; skipping below reports that.
  () => undefined,
);
it.skipIf(!isPoEffectServerPlugin(workflowPlugin))(
  'runs a repository workflow in the created checkout through public admissions, skips setup and cleans only verified successful work',
  async () => {
    const sandbox = createGitSandbox('po-git-workflow-cross-package-');
    const scopes: PoServerScope[] = [];
    const db = createPoDb({ database: await openNodeSqliteDatabase(':memory:') });
    const home = path.join(sandbox.root, 'home');
    const temporary = path.join(sandbox.root, 'temporary');
    fs.mkdirSync(home);
    fs.mkdirSync(temporary);
    const environment: Record<string, string | undefined> = {
      ...sandbox.env,
      HOME: home,
      PO_HOME: path.join(sandbox.root, 'admitted-po'),
      [PO_SESSION_TEMP_DIR]: temporary,
    };
    for (const key of ['HOME', 'PO_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'])
      vi.stubEnv(key, environment[key]!);
    const repository = sandbox.repository('repository');
    const proof = path.join(sandbox.root, 'workflow-proof.json');
    const forbiddenSetup = path.join(sandbox.root, 'ordinary-setup-ran');
    const definition = { source: 'repo', key: '.po/workflows/proof.yaml' };
    const command = `node -e 'require("node:fs").writeFileSync("delivery.txt", "delivered\\n");require("node:fs").writeFileSync(process.env.PROOF_FILE, JSON.stringify({cwd:process.cwd(),remote:process.env.SPARO_BASE_REMOTE,baseBranch:process.env.SPARO_BASE_BRANCH,baseSha:process.env.SPARO_BASE_SHA,branch:process.env.SPARO_BRANCH,alias:process.env.PO_GIT_BRANCH,aliasRemote:process.env.PO_GIT_BASE_REMOTE,aliasBaseBranch:process.env.PO_GIT_BASE_BRANCH,aliasBaseSha:process.env.PO_GIT_BASE_SHA}))' && git add delivery.txt && git commit -q -m workflow-delivery && git push -q origin HEAD:"$SPARO_BRANCH"`;
    fs.mkdirSync(path.join(repository, '.po/workflows'), { recursive: true });
    fs.writeFileSync(
      path.join(repository, '.po/worktree.yaml'),
      JSON.stringify({
        setup: `node -e 'require("node:fs").writeFileSync(${JSON.stringify(forbiddenSetup)}, "unexpected")'`,
      }),
    );
    sandbox.commit(
      repository,
      definition.key,
      `name: Isolated proof\njobs:\n  prove:\n    steps:\n      - run: ${JSON.stringify(command)}\n`,
      'workflow fixture',
    );
    const remote = sandbox.remote(repository, 'origin');
    const baseSha = sandbox.git(repository, 'rev-parse', 'origin/main').trim();
    const platform = createNodePlatform({
      homeDirectory: home,
      temporaryDirectory: temporary,
      watch: { mode: 'polling', pollIntervalMs: 20 },
    });
    const spans: Tracer.Span[] = [];
    const telemetry = {
      tracer: Tracer.make({
        span: (options) => {
          const span = Tracer.nativeTracer.span(options);
          spans.push(span);
          if (span.name === 'po_workflow.execute_step') {
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              throw new Error('Exporter failed after step execution');
            };
          }
          return span;
        },
      }),
      logger: Logger.defaultLogger,
      endpointSource: 'none' as const,
      flush: vi.fn(async () => {}),
    };
    const notices: string[] = [];
    const active = new Set<string>(['parent']);
    const closedStages: unknown[] = [];
    let workspace!: PoServerScope;
    const workflow = workflowPlugin as PoEffectServerPlugin;
    const hostScope = await PoServerScope.open('host');
    scopes.push(hostScope);
    const entry = import.meta.resolve('@agimon-ai/po-workflow/extensions/server');
    const { default: contributions } = await import(new URL('./migrations.sqlite.mjs', entry).href);
    const { default: models } = await import(new URL('./models.sqlite.mjs', entry).href);
    const reports = await migrationRunner(db, [
      { ownerPackage: '@agimon-ai/po-workflow', required: true, contributions, models },
    ]).apply();
    await hostScope.bind(PO_DB_READINESS_CONTRACT, {
      ready: async (prefix, owner) => {
        if (!reports.some((row) => row.prefix === prefix && row.ownerPackage === owner && row.committed))
          throw new Error(`Missing committed migration for ${owner}: ${prefix}`);
      },
    });
    await hostScope.bind(PO_DB_CONTRACT, db);
    await hostScope.bind(PO_DB_SCOPED_PROVIDER, async (ownerPackage) =>
      scopedNamespace(
        db.namespace(reports.find((row) => row.ownerPackage === ownerPackage)!.prefix, { ownerPackage }),
        db,
      ),
    );
    let childPath: string | undefined;
    let childCount = 0;
    const events = new Map<string, Set<(value: unknown) => void>>();
    const directEvents = {
      publish(type: string, sessionId: string, payload: unknown) {
        for (const listener of events.get(`${type}:${sessionId}`) ?? []) listener(payload);
      },
      subscribe(type: string, sessionId: string, listener: (value: unknown) => void) {
        const key = `${type}:${sessionId}`;
        const listeners = events.get(key) ?? new Set();
        events.set(key, listeners);
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      close() {
        events.clear();
      },
    };
    // A child server boots in its host context, not inside the launcher's request lease.
    const inHost = AsyncLocalStorage.snapshot();
    const sessions: PoHubSessionService = {
      async create(request) {
        const sessionId = `workflow-child-${++childCount}`;
        childPath = request.cwd;
        active.add(sessionId);
        await inHost(() => mount('session', sessionId, request.cwd, false));
        return { sessionId, cwd: request.cwd };
      },
      async close(sessionId) {
        closedStages.push(
          (
            await createWorktreeRegistry(await registryFile(repository, home, environment, testHost), {
              host: testHost,
            }).list()
          ).find((record) => record.sessionId === sessionId)?.setupStage,
        );
        active.delete(sessionId);
      },
      isLive: (sessionId) => active.has(sessionId),
    };
    const registration = () => ({ mounted: true, dispose() {} });
    async function mount(scope: 'host' | 'workspace' | 'session', sessionId: string, cwd: string, includeGit: boolean) {
      const serverScope =
        scope === 'host' ? hostScope : await PoServerScope.open(scope, scope === 'session' ? workspace : hostScope);
      if (serverScope !== hostScope) scopes.push(serverScope);
      const listeners = new Set<() => void | Promise<void>>();
      const execution = {
        cwd,
        repoRoot: cwd,
        sessionId,
        environment,
        selection: { preset: 'fixture', activeLayers: [], domains: [], state: { mode: [] } },
        client: { notify() {}, request: async () => undefined, setStatus() {} },
        session: {
          entries: () => [],
          appendMessage() {},
          appendCustomEntry() {},
          admitMessage() {},
          activity() {},
          admissionReady: true,
          onAdmissionReady(listener: () => void) {
            listeners.add(listener);
            return () => {
              listeners.delete(listener);
            };
          },
        },
      } as unknown as PoHeadlessExecutionContext;
      const agent = {
        context: execution,
        assertActive() {},
        isSourceActive: () => true,
        registerTool: registration,
        registerResource: registration,
        registerCommand: registration,
        registerHook: registration,
        registerActivity: registration,
        registerToolRestriction: registration,
        forOwner: () => agent,
        subscribeSelection: () => () => undefined,
        changeSelection: async () => undefined,
      } as unknown as PoHeadlessHostService;
      const host: PoServerHostService = {
        scope,
        context: {
          scope,
          cwd,
          sessionId: scope === 'session' ? sessionId : undefined,
          workspaceId: 'fixture-workspace',
          workspaceRoot: repository,
          environment,
          homeDirectory: home,
          directEvents,
          sessionService: sessions,
          onNotice: (notice) => {
            notices.push(notice);
          },
        },
        registerApi: registration,
        registerChannel: registration,
        registerMethod: registration,
        mounted: () => [],
        mountedChannels: () => [],
      };
      await serverScope.serve({ host, platform: { ...platform, telemetry } });
      if (scope === 'session') await serverScope.bind(PoHeadlessHost, agent);
      await serverScope.install(includeGit ? [workflow, gitPlugin] : [workflow]);
      for (const listener of listeners) await listener();
      if (scope === 'session')
        await vi.waitFor(() => expect(serverScope.resolve(PO_WORKFLOW_ADMISSIONS_CONTRACT)).toBeDefined());
      return serverScope;
    }
    try {
      // po-workflow owns host-scoped run storage, so it is installed at the host as a live server does.
      await mount('host', 'host', repository, false);
      workspace = await mount('workspace', 'workspace', repository, false);
      const parent = await mount('session', 'parent', repository, true);
      const launcher = parent.resolve(GIT_WORKFLOWS_CONTRACT);
      expect(launcher).toBeDefined();
      const request = { attemptId: 'isolated-proof', definition, overrides: { env: { PROOF_FILE: proof } } };
      const receipt = await launcher!.start(request);
      expect(receipt.admission.state).toBe('registered');
      if (receipt.admission.state !== 'registered') throw new Error('Expected an exact workflow registration');
      const run = receipt.admission.run;
      expect(run.ownerSessionId).toBe(receipt.sessionId);
      await vi.waitFor(() => expect(fs.existsSync(proof)).toBe(true), { timeout: 15_000 });
      expect(JSON.parse(fs.readFileSync(proof, 'utf8'))).toEqual({
        cwd: childPath,
        remote: 'origin',
        baseBranch: 'main',
        baseSha,
        branch: receipt.branch,
        alias: receipt.branch,
        aliasRemote: 'origin',
        aliasBaseBranch: 'main',
        aliasBaseSha: baseSha,
      });
      expect(childPath).not.toBe(repository);
      const runs = parent.resolve(PO_WORKFLOW_RUNS_CONTRACT)!;
      await vi.waitFor(
        async () =>
          expect(await runs.readState(run.runId)).toMatchObject({ run, stage: 'completed', outcome: 'success' }),
        { timeout: 15_000 },
      );
      const registry = createWorktreeRegistry(await registryFile(repository, home, environment, testHost), {
        host: testHost,
      });
      await vi.waitFor(async () => expect((await registry.workflowAttempts())[0]?.state).toBe('closed'), {
        timeout: 15_000,
      });
      expect(closedStages).toEqual(['none']);
      expect(fs.existsSync(forbiddenSetup)).toBe(false);
      expect(fs.existsSync(childPath!)).toBe(false);
      const delivered = sandbox.git(repository, 'rev-parse', `refs/heads/${receipt.branch}`).trim();
      expect(delivered).not.toBe(baseSha);
      expect(sandbox.git(remote, 'rev-parse', `refs/heads/${receipt.branch}`).trim()).toBe(delivered);
      expect(await launcher!.start(request)).toEqual(receipt);
      await expect(launcher!.start({ ...request, branch: 'different' })).rejects.toMatchObject({
        code: 'attempt_conflict',
      });
      expect(childCount).toBe(1);
      const steps = spans.filter((span) => span.name === 'po_workflow.execute_step');
      expect(steps).toHaveLength(1);
      expect([...steps[0]!.attributes]).toEqual([]);
      expect(steps[0]!.status).toMatchObject({ _tag: 'Ended', exit: { _tag: 'Success', value: undefined } });
      const launches = spans.filter((span) => span.name === 'po_git.operation');
      expect(launches.map((span) => Object.fromEntries(span.attributes))).toEqual([
        { 'git.operation': 'workflow_start', 'git.outcome': 'completed' },
        { 'git.operation': 'workflow_start', 'git.outcome': 'completed' },
        { 'git.operation': 'workflow_start', 'git.outcome': 'failed' },
      ]);
      for (const span of launches) {
        expect(span.status).toMatchObject({ _tag: 'Ended', exit: { _tag: 'Success', value: undefined } });
      }
      expect(await registry.list()).toEqual([]);
      expect(sandbox.git(repository, 'status', '--porcelain')).toBe('');
    } catch (error) {
      throw new Error(`Cross-package workflow proof failed. Notices: ${notices.join('; ')}`, { cause: error });
    } finally {
      for (const scope of scopes.reverse()) await scope.dispose();
      await db.close();
      vi.unstubAllEnvs();
      sandbox.dispose();
    }
  },
  60_000,
);
