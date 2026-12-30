import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { APPROVAL_ROOT_SERVICE } from '@agimon-ai/po-approval';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext, PoHeadlessHostService, PoHeadlessTool } from '@agimon-ai/po-core/headless';
import type { PoHubSessionCreateRequest, PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import type { PoHostContributionActivation, PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { subscribeTelemetryRecords } from '@agimon-ai/po-core/telemetry';
import { PO_WORKFLOW_DEFINITION_SOURCES_CONTRACT, type PoWorkflowIdentityService } from '@agimon-ai/po-core/workflow';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { vi } from 'vitest';

import { WORKFLOW_SESSION_PROVENANCE } from '../../src/constants/workflow';
import type { WorkflowRunRecord } from '../../src/schemas/workflowEngine';
import { sweepWorkflowRestarts } from '../../src/services/restartSweep';
import { findResumableRuns } from '../../src/services/runResume';
import { createWorkflowServerRuntime, type WorkflowServerRuntime } from '../../src/services/serverRuntime';
import { sessionWorkflowHome } from '../../src/services/workflowArtifacts';
import { createWorkflowHost } from '../../src/services/workflowHost';
import type { WorkflowHost } from '../../src/services/workflowHost/type';
import { readWorkflowChildStatus } from '../../src/services/workflowOperations/childStatus';
import { WorkflowRegistryService } from '../../src/services/WorkflowRegistryService';
import { createWorkflowServices, provideWorkflowSources } from '../../src/services/workflowServices';
import type { WorkflowStorePort } from '../../src/services/workflowStore/type';
import { contractId, fakeScope } from '../helpers/fakeScope';
import { closeTestWorkflowStore, createTestWorkflowRuntime, createTestWorkflowStore } from '../helpers/workflowRuntime';

/** One prompt a workflow step gave its agent session. */
export interface AgentTurn {
  readonly sessionId: string;
  readonly request: PoHubSessionCreateRequest;
  readonly text: string;
}
/** What the scripted agent does with a turn: settle (default), fail the turn, or never settle (a crash point). */
export type AgentReply = void | 'hang' | Error;
export type AgentScript = (turn: AgentTurn) => AgentReply | Promise<AgentReply>;

/** Process ids no real process holds: the scenario decides which are alive. */
const SYNTHETIC_PID = 900_000_000;
const SETTLE_TIMEOUT_MS = 15_000;
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => (resolve = settle));
  return { promise, resolve };
};

interface Instance {
  readonly pid: number;
  readonly plugin: WorkflowServerRuntime;
  readonly execution: PoHeadlessExecutionContext;
  readonly fibers: { dispose(): Promise<void> }[];
}

/**
 * A workflow owner session over the production server runtime, in-process engine and real shell steps.
 * Only agent turns are scripted. One store outlives every simulated process, as the shared database does.
 */
export async function workflowScenario(options: {
  readonly identity?: { workspaceId: string; provider: PoWorkflowIdentityService };
  readonly workflows: Readonly<Record<string, string>>;
  readonly agent?: AgentScript;
  readonly codeMode?: () => boolean;
  /** Called when the owner aborts a step session's turn, as a stop does. */
  readonly onAbort?: (sessionId: string) => void;
  /** A folder real processes share: one store file and owner session in it, removed by its creator. */
  readonly shared?: string;
  /** The owner runs as this real process, so killing it is a real crash. */
  readonly ownPid?: boolean;
}) {
  const root = options.shared ?? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-workflow-scenario-')));
  const cwd = path.join(root, 'repo');
  const home = path.join(root, 'home');
  const temporaryDirectory = path.join(root, 'tmp');
  for (const directory of [cwd, home, temporaryDirectory]) fs.mkdirSync(directory, { recursive: true });
  for (const [name, content] of Object.entries(options.workflows)) fs.writeFileSync(path.join(cwd, name), content);
  // Shell steps append to SCENARIO_LOG, so a scenario sees which steps ran and how often.
  const shellLog = path.join(root, 'shell.log');
  const environment = { PATH: '/usr/bin:/bin', HOME: home, OTEL_SDK_DISABLED: 'true', SCENARIO_LOG: shellLog };
  const sessionId = options.shared === undefined ? `owner-${randomUUID()}` : 'owner-shared';
  const store = createTestWorkflowStore(options.shared === undefined ? ':memory:' : path.join(root, 'po.sqlite'));
  /** Pids that answer a liveness probe. */
  const alive = new Set<number>();
  /** Crashed processes: everything they do waits here, forever unless a scenario wakes them as a zombie. */
  const frozen = new Map<number, ReturnType<typeof deferred>>();
  /** Agent turns left hanging, by the process that started them. */
  const hung = new Map<number, (() => void)[]>();
  let nextPid = SYNTHETIC_PID;

  const turns: AgentTurn[] = [];
  const created: PoHubSessionCreateRequest[] = [];
  /** Each step session's latest creation, and the ones mid-turn. */
  const sessions = new Map<string, PoHubSessionCreateRequest>();
  const busy = new Set<string>();
  /** Step sessions released or closed, in order. */
  const ended: string[] = [];
  const ownerMessages: unknown[] = [];
  const notices: { event: string; level: string }[] = [];
  const stopTelemetry = subscribeTelemetryRecords((record) => {
    if (record.level === 'warn' || record.level === 'error') notices.push({ event: record.event, level: record.level });
  });
  let disposed = false;
  const instances: Instance[] = [];
  /**
   * The host's approval queue, reduced to what workflows read: a step session's undecided requests. Deciding one
   * delivers it at once. ponytail: the real po-approval root needs its database store; swap it in if a scenario
   * needs delivery to a live turn.
   */
  const approvalRecords: { id: string; sessionId: string; state: 'pending' }[] = [];
  const approvalListeners = new Set<(sessionId: string) => void>();
  let approvalChecks = 0;
  const approvalRoot = {
    unsettled: async (id: string) => {
      approvalChecks += 1;
      return approvalRecords.filter((record) => record.sessionId === id);
    },
    detachIfPending: async (id: string) => approvalRecords.some((record) => record.sessionId === id),
    abandon: async (id: string) => {
      const before = approvalRecords.length;
      approvalRecords.splice(0, before, ...approvalRecords.filter((record) => record.sessionId !== id));
      return before - approvalRecords.length;
    },
    onChanged: (listener: (sessionId: string) => void) => {
      approvalListeners.add(listener);
      return () => void approvalListeners.delete(listener);
    },
  };

  /**
   * A crashed process stops mid-call: whatever it does afterwards waits, and nothing it says reaches anyone.
   * ponytail: its engine stays parked in memory rather than gone, so a shell step that is mid-flight at crash
   * time would still finish; the real SIGKILL backstop covers that case.
   */
  const live = async <T>(pid: number, act: () => Promise<T>): Promise<T> => {
    await frozen.get(pid)?.promise;
    return act();
  };
  const storeFor = (pid: number): WorkflowStorePort =>
    new Proxy({} as WorkflowStorePort, {
      get: (_target, member) => {
        const value: unknown = Reflect.get(store, member);
        return typeof value === 'function'
          ? (...args: unknown[]) => live(pid, () => (value as (...input: unknown[]) => Promise<unknown>)(...args))
          : value;
      },
    });
  const sessionServiceFor = (pid: number): PoHubSessionService => ({
    create: (request) =>
      live(pid, async () => {
        created.push(request);
        const id = request.reopenSessionId ?? `step-${String(created.length)}`;
        sessions.set(id, request);
        return { sessionId: id, cwd: request.cwd };
      }),
    close: (id) => live(pid, async () => void ended.push(id)),
    isLive: () => false,
    readExecutionState: (id) =>
      live(pid, async () => ({
        isIdle: !busy.has(id),
        hasPendingMessages: false,
        backgroundWork: { items: [], errors: [] },
      })),
    prompt: (id, text) =>
      live(pid, async () => {
        const turn = { sessionId: id, request: sessions.get(id)!, text };
        turns.push(turn);
        const reply = await options.agent?.(turn);
        if (reply === 'hang') {
          busy.add(id);
          const turnEnd = deferred();
          hung.set(pid, [...(hung.get(pid) ?? []), turnEnd.resolve]);
          return { settled: turnEnd.promise };
        }
        busy.delete(id);
        return { settled: reply instanceof Error ? Promise.reject(reply) : Promise.resolve() };
      }),
    abort: (id) =>
      live(pid, async () => {
        busy.delete(id);
        options.onAbort?.(id);
      }),
    release: (id) =>
      live(pid, async () => {
        busy.delete(id);
        ended.push(id);
      }),
  });
  /** Liveness of synthetic owners is the scenario's; real step processes keep the real signal. */
  const scenarioPlatform = createNodePlatform({ homeDirectory: home, temporaryDirectory });
  const processHost = (pid: number): WorkflowHost => {
    const base = createWorkflowHost({
      cwd,
      environment,
      homeDirectory: home,
      temporaryDirectory,
      fs: scenarioPlatform.env(cwd),
      path: scenarioPlatform.path,
      hostRuntime: scenarioPlatform.hostRuntime,
      hostProcess: scenarioPlatform.hostProcess,
      hostNetwork: scenarioPlatform.hostNetwork,
      hostTerminal: scenarioPlatform.hostTerminal,
      moduleLoader: scenarioPlatform.moduleLoader,
    });
    return {
      ...base,
      processId: pid,
      // Exercise real shell steps without depending on the machine's shared rmux server.
      launchPane: async () => undefined,
      signal: (target, signal) => {
        if (Math.abs(target) < SYNTHETIC_PID) return base.signal(target, signal);
        if (alive.has(Math.abs(target))) return true;
        throw Object.assign(new Error(`kill ESRCH ${String(target)}`), { code: 'ESRCH' });
      },
    };
  };
  const workflowHome = sessionWorkflowHome(environment, home, sessionId);
  /** The session's mode selection, which survives restarts as the session record does. */
  const selection = { preset: 'examples', activeLayers: [], domains: [], state: { mode: [] as string[] } };
  const runtimeFor = (pid: number) =>
    createTestWorkflowRuntime({
      cwd,
      homeDirectory: home,
      temporaryDirectory,
      baseEnvironment: environment,
      workflowHost: processHost(pid),
      workflowStore: storeFor(pid),
    });

  /** Starts one server process hosting the owner session, as a host restart remounts it. */
  const boot = async (): Promise<Instance> => {
    const pid = options.ownPid === true ? process.pid : ++nextPid;
    alive.add(pid);
    const say = (message: unknown): Promise<void> => live(pid, async () => void ownerMessages.push(message));
    const execution = {
      cwd,
      repoRoot: cwd,
      sessionId,
      environment,
      sessionContext: { provenance: WORKFLOW_SESSION_PROVENANCE, parentSessionId: 'launcher' },
      selection,
      client: { notify: say },
      session: {
        entries: () => [],
        activity: async () => ({ isIdle: true, hasPendingMessages: false }),
        appendCustomEntry: async (type: unknown, data: unknown) => say({ type, data }),
        appendMessage: say,
        admitMessage: say,
      },
    } as unknown as PoHeadlessExecutionContext;
    const agentHost = {
      context: execution,
      assertActive: () => undefined,
      subscribeSelection: () => () => undefined,
      registerToolRestriction: () => ({ dispose: () => undefined }),
    } as unknown as PoHeadlessHostService;
    const serverHost = {
      scope: 'session',
      context: {
        workspaceId: options.identity?.workspaceId,
        cwd,
        environment,
        homeDirectory: home,
        directEvents: { publish: () => undefined, subscribe: () => () => undefined },
        sessionService: sessionServiceFor(pid),
        publishActivity: () => undefined,
      },
    } as unknown as PoServerHostService;
    const runtime = runtimeFor(pid);
    const plugin = createWorkflowServerRuntime(
      agentHost,
      serverHost,
      runtime,
      undefined,
      undefined,
      options.identity?.provider,
    );
    // The workspace root publishes the repo source; the session's services bind to it.
    const sources = createWorkflowServices();
    sources.register({ source: 'repo', directory: cwd });
    const scope = fakeScope({ [contractId(APPROVAL_ROOT_SERVICE)]: approvalRoot });
    if (options.codeMode?.())
      scope.set(contractId(PO_CODEMODE_CONTRACT), { register: () => ({ dispose: () => undefined }) });
    await provideWorkflowSources(sources, scope);
    scope.set(
      contractId(PO_WORKFLOW_DEFINITION_SOURCES_CONTRACT),
      scope.provided(contractId(PO_WORKFLOW_DEFINITION_SOURCES_CONTRACT)),
    );
    const fibers = [{ dispose: await plugin.attach(scope) }];
    await plugin.onStart();
    const instance = { pid, plugin, execution, fibers };
    instances.push(instance);
    return instance;
  };

  let instance = await boot();
  let reviving: Promise<void> | undefined;
  /** Reads the shared store as an outside observer, so it still answers after every owner crashed. */
  const observer = new WorkflowRegistryService(
    createTestWorkflowRuntime({
      cwd,
      homeDirectory: home,
      temporaryDirectory,
      baseEnvironment: environment,
      workflowHost: processHost(SYNTHETIC_PID),
      workflowStore: store,
    }),
    workflowHome,
  );
  const runs = async (): Promise<WorkflowRunRecord[]> => observer.listRuns();
  const latest = async (runKey: string): Promise<WorkflowRunRecord | undefined> =>
    (await runs()).find((run) => run.runKey === runKey);
  /** Calls one of the live owner's tools as its agent would, and returns its text. */
  const tool = async (name: string, parameters: Record<string, unknown>) => {
    const found = instance.plugin.tools?.find((candidate) => candidate.name === name) as
      | Pick<PoHeadlessTool, 'execute'>
      | undefined;
    if (found === undefined) throw new Error(`${name} is not mounted.`);
    const result = await found.execute(name, parameters, new AbortController().signal, undefined, instance.execution);
    return {
      text: result.content.map((entry) => ('text' in entry ? entry.text : '')).join('\n'),
      isError: (result as { isError?: boolean }).isError === true,
    };
  };

  return {
    root,
    /** Whether the scenario was disposed, so a scripted wait ends with its test instead of outliving it. */
    get disposed() {
      return disposed;
    },
    cwd,
    sessionId,
    turns,
    created,
    ended,
    notices,
    ownerMessages,
    runs,
    latest,
    registry: observer,
    /** The person turns Help mode on or off for the owner session. */
    setHelpMode(on: boolean) {
      selection.state.mode = on ? ['help'] : [];
    },
    /** Each environment a step wrote with `env -0` and a record separator to `env-<label>` beside the log. */
    envDumps(label: string): Record<string, string>[] {
      const file = path.join(root, `env-${label}`);
      if (!fs.existsSync(file)) return [];
      return fs
        .readFileSync(file, 'utf8')
        .split('\u001e')
        .filter((dump) => dump.length > 0)
        .map((dump) =>
          Object.fromEntries(
            dump
              .split('\0')
              .filter((entry) => entry.includes('='))
              .map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]),
          ),
        );
    },
    shellLog: (): string[] => (fs.existsSync(shellLog) ? fs.readFileSync(shellLog, 'utf8').trim().split('\n') : []),
    tool,
    /** Launches through the session's own launch_workflow tool, as the owner agent does. */
    async launch(workflow: string, parameters: Record<string, unknown> = {}) {
      const before = new Set((await runs()).map((run) => run.runKey));
      const result = await tool('launch_workflow', { workflowPath: workflow, ...parameters });
      // A run that fails before the launch is acknowledged answers with its failure; it still registered.
      const run = (await runs()).find((candidate) => !before.has(candidate.runKey));
      if (run === undefined) throw new Error(`Launch registered no run: ${result.text}`);
      return { text: result.text, workspace: run.workspace, runKey: run.runKey, runId: run.runId! };
    },
    async untilAgent(count = 1) {
      await vi.waitFor(() => {
        if (turns.length < count) throw new Error(`Waiting for agent turn ${String(count)} (${String(turns.length)}).`);
      }, SETTLE_TIMEOUT_MS);
      return turns[count - 1]!;
    },
    /**
     * Waits until the owner hears that the run's current generation ended, as its agent would, and returns it.
     * The record alone is not enough: a replayed crash reads as interrupted until its recovery claims it.
     */
    async untilSettled(runKey: string) {
      return await vi.waitFor(async () => {
        const run = await latest(runKey);
        const heard =
          run?.runId !== undefined && ownerMessages.some((message) => JSON.stringify(message).includes(run.runId!));
        if (run === undefined || run.stage === 'running' || !heard)
          throw new Error(`Run ${runKey} is ${run?.stage ?? 'missing'}${heard ? '' : ', unannounced'}.`);
        return run;
      }, SETTLE_TIMEOUT_MS);
    },
    /** The owner process dies without any shutdown, and its step sessions with it. Returns its pid. */
    crash() {
      const { pid } = instance;
      reviving = undefined;
      alive.delete(pid);
      frozen.set(pid, deferred());
      busy.clear();
      return pid;
    },
    /**
     * A crashed process turns out to be a zombie (suspended, not dead): it carries on from where it stopped, and
     * the agent turns it left hanging finish. Its pid still reads as dead to everyone else.
     */
    wake(pid: number) {
      frozen.get(pid)?.resolve();
      frozen.delete(pid);
      for (const finish of hung.get(pid) ?? []) finish();
      hung.delete(pid);
    },
    /** A new server process mounts the owner session; its startup replays what the dead owner left. */
    async restart() {
      instance = await boot();
    },
    /**
     * A new server process runs the real restart scan. `revive` answers for the host's session registry: reviving
     * mounts the owner once, as the host does for a session that is already coming up.
     */
    async sweep(revive: 'revived' | 'not_found') {
      const signal = new AbortController().signal;
      const sessions = {
        revive: async (id: string) => {
          if (id !== sessionId) return 'not_found' as const;
          if (revive === 'revived' && !alive.has(instance.pid)) {
            reviving ??= boot().then((next) => void (instance = next));
            await reviving;
          }
          return revive;
        },
      };
      await sweepWorkflowRestarts(
        runtimeFor(++nextPid),
        { signal, host: { context: { sessionService: sessions } } } as unknown as PoHostContributionActivation,
        (message) => notices.push({ event: `restart_sweep: ${message}`, level: 'warn' }),
      );
    },
    resumable: () => findResumableRuns(observer, sessionId),
    /** The managed leads of one run generation, with their criteria and child invocations. */
    children: async (runId: string) => (await readWorkflowChildStatus(store, runId))?.children ?? [],
    /** How often anything has read the approval queue. */
    get approvalChecks() {
      return approvalChecks;
    },
    /** The step session asks the person something; its run parks once the turn ends. */
    requestApproval(stepSessionId: string) {
      approvalRecords.push({
        id: `approval-${String(approvalRecords.length + 1)}`,
        sessionId: stepSessionId,
        state: 'pending',
      });
    },
    /** The person answers every request of a step session. */
    decide(stepSessionId: string) {
      void approvalRoot.abandon(stepSessionId);
      for (const listener of approvalListeners) listener(stepSessionId);
    },
    async dispose() {
      disposed = true;
      stopTelemetry();
      const crashed = instances.filter((candidate) => !alive.has(candidate.pid));
      for (const entry of instances.filter((candidate) => alive.has(candidate.pid)).reverse()) {
        // A turn a failed scenario left hanging would hold the shutdown.
        for (const finish of hung.get(entry.pid) ?? []) finish();
        await entry.plugin.onDispose();
        for (const fiber of entry.fibers.reverse()) await fiber.dispose();
        alive.delete(entry.pid);
      }
      // A crashed process never shut down, so its timers and watchers would outlive the test. Its shutdown starts
      // now but is not awaited: every call it makes still waits on the crash, forever, and never reaches the store.
      // ponytail: a step that was mid-flight at the crash keeps its control poll (WorkflowRegistryService.watchRun)
      // until the worker exits; ending it needs a way to abort the parked engine without its store.
      for (const entry of crashed.reverse()) {
        void Promise.resolve(entry.plugin.onDispose()).catch(() => undefined);
        for (const fiber of entry.fibers.reverse()) void Promise.resolve(fiber.dispose()).catch(() => undefined);
      }
      await closeTestWorkflowStore(store);
      if (options.shared === undefined) fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
