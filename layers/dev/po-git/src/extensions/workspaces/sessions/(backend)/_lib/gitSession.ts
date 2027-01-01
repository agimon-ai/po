import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import {
  type PoHeadlessExecutionContext,
  type PoHeadlessHook,
  type PoHeadlessHostService,
  type PoHeadlessResource,
  type PoHeadlessTool,
  type PoHeadlessToolResult,
} from '@agimon-ai/po-core/headless';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  EMPTY_PACKAGE_RESOURCE,
  PO_PACKAGE_RESOURCE_CONTRACT,
  type PoServerHostService,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { forModel, trimToolText } from '@agimon-ai/po-core/toolOutput';
import { PO_WORKFLOW_ADMISSIONS_CONTRACT, PO_WORKFLOW_RUNS_CONTRACT } from '@agimon-ai/po-core/workflow';
import { PO_SESSION_DELIVERY_CONTRACT } from '@agimon-ai/po-session';
import { PO_RUNNER_LAUNCH_CONTRACT } from '@agimon-ai/po-session/runnerLaunch';
import { Effect, Scope, Exit, type Context } from 'effect';

import { RunWorktreeToolSchema, type RunWorktreeToolParams } from '../../../../../schemas/runWorktreeTool';
import { GIT_WORKFLOWS_CONTRACT } from '../../../../../schemas/worktreeWorkflows';
import { remoteBranchHead, revision, createWorktreeGit } from '../../../../../services/gitCli';
import { createGitOperationDependencies } from '../../../../../services/gitDependencies';
import { runGitProgram } from '../../../../../services/gitEffect';
import type { GitHostPath } from '../../../../../services/gitHostCapabilities';
import { scopedGitTelemetry } from '../../../../../services/gitTelemetry';
import { mountGitIntelligence } from '../../../../../services/intelligenceContribution';
import {
  executeRunWorktreeTool,
  RUN_WORKTREE_DESCRIPTION,
  RUN_WORKTREE_TOOL_NAME,
  validateParams,
} from '../../../../../services/runWorktree';
import { createWorktreeApprovalPolicies, pinUnapprovedPrune } from '../../../../../services/worktreeApproval';
import {
  announceWorktreeChanges,
  createWorktreeMessageInbox,
  GIT_SESSION_CHANGED_EVENT,
  WORKTREE_MESSAGE_VERSION,
  receiveWorktreeSetup,
} from '../../../../../services/worktreeEvents';
import { inspectAssociatedWorktrees } from '../../../../../services/worktreeInspection';
import { createWorktreeNamespace } from '../../../../../services/worktreeNamespace';
import { createWorktreeOperations } from '../../../../../services/worktreeOperations';
import { createWorktreeWorkflows } from '../../../../../services/worktreeWorkflows';
import type { WorktreeWorkflows } from '../../../../../services/worktreeWorkflows/type';
import type { WorktreeRecord } from '../../../../../types/worktreeRegistry';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

function progressResult(action: RunWorktreeToolParams['action'], label: string): PoHeadlessToolResult {
  return { content: [{ type: 'text', text: label }], details: { action } };
}

/** Tools that only read, so the checkout cannot have moved under them. */
const READ_ONLY_TOOLS: readonly unknown[] = Object.freeze(['read', 'grep', 'find', 'ls', 'discover', 'load_skill']);

export interface GitSessionInput {
  readonly packageResource?: typeof PO_PACKAGE_RESOURCE_CONTRACT.Service;
  readonly host: Pick<PoServerHostService, 'scope' | 'context'>;
  readonly scope: Pick<PoServerScopeService, 'resolve' | 'follow' | 'provide'>;
  /** The session agent, when the level runs one. */
  readonly invocation?: Context.Service.Shape<typeof PoInvocation>;
  readonly agent?: Pick<PoHeadlessHostService, 'context' | 'registerToolRestriction' | 'assertActive'>;
  /** Aborts when the session generation closes. */
  readonly signal: AbortSignal;
  readonly path?: GitHostPath;
}

export interface GitSessionHooks {
  readonly afterTool: PoHeadlessHook<'tool_execution_end'>;
  readonly settled: PoHeadlessHook<'agent_settled'>;
}

export interface GitSession {
  readonly resources: PoHeadlessResource[];
  readonly tool: PoHeadlessTool<typeof RunWorktreeToolSchema>;
  readonly hooks: GitSessionHooks;
  readonly dispose: () => Promise<void>;
}

/** One session's worktree runtime; `dispose` releases everything it attached. */
export const gitSession = Effect.fn('git.session')(function* ({
  host: serverHost,
  scope,
  agent,
  invocation,
  signal,
  packageResource = scope.resolve(PO_PACKAGE_RESOURCE_CONTRACT) ?? EMPTY_PACKAGE_RESOURCE,
  path,
}: GitSessionInput) {
  // Each host.context read builds a fresh permission fence. Keep one per session generation.
  const context = serverHost.context;
  const { directEvents, sessionId } = context;
  if (directEvents === undefined) throw new Error('Git server plugin requires the session direct event bus.');
  if (sessionId === undefined) throw new Error('Git server plugin requires a session identity.');
  const messageInbox = yield* Effect.acquireRelease(
    Effect.sync(() => createWorktreeMessageInbox(directEvents, sessionId)),
    (inbox) => Effect.sync(() => inbox.close()),
  );
  const follow = (subscribe: () => () => void) =>
    Effect.acquireRelease(Effect.sync(subscribe), (stop) => Effect.sync(stop));
  const telemetry = invocation && (yield* scopedGitTelemetry(invocation));
  // Optional provider: checkout creation works without Runner. The sender's
  // bounded receipt wait consumes any request if this service never arrives.
  yield* follow(() =>
    scope.follow(PO_RUNNER_LAUNCH_CONTRACT, (runner) => {
      const cwd = serverHost.context.cwd;
      if (!cwd) return undefined;
      return receiveWorktreeSetup(
        directEvents,
        sessionId,
        cwd,
        runner,
        signal,
        (message) => serverHost.context.onNotice(message),
        invocation,
      );
    }),
  );
  const deps = createGitOperationDependencies({
    scope,
    host: { scope: serverHost.scope, context },
    signal,
    invocation,
    path,
  });
  const git = createWorktreeGit(deps.environment, invocation, signal, deps.host);
  const operations = createWorktreeOperations({
    telemetry,
    git,
    ...deps,
    sessionService: context.sessionService,
    messageInbox,
    sessionDelivery: () => scope.resolve(PO_SESSION_DELIVERY_CONTRACT),
  });
  const announce = (records: readonly WorktreeRecord[]): void => announceWorktreeChanges(directEvents, records);
  const homeDirectory = deps.homeDir ?? deps.environment?.HOME;
  let workflows: WorktreeWorkflows | undefined;
  const workflowSignal = AbortSignal.any([signal, yield* Effect.abortSignal]);
  const notifyWorkflow = (message: string): void => {
    // Host access is revoked before the generation drains, and the signal aborts only after that drain.
    try {
      context.onNotice(message);
    } catch (error) {
      if (error instanceof Error && error.message === 'Host activation ended.') return;
      throw error;
    }
  };
  if (homeDirectory && context.cwd) {
    const service = createWorktreeWorkflows({
      invocation,
      sessionId,
      cwd: context.cwd,
      homeDirectory,
      environment: deps.environment ?? {},
      signal: workflowSignal,
      operations,
      git: { ...git, revision, remoteBranchHead },
      ...(deps.host ? { host: deps.host } : {}),
      admissions: () => scope.resolve(PO_WORKFLOW_ADMISSIONS_CONTRACT),
      runs: () => scope.resolve(PO_WORKFLOW_RUNS_CONTRACT),
      onError: (error, phase) => {
        if (workflowSignal.aborted) return;
        telemetry?.failed(
          'workflow',
          error,
          {},
          phase === 'reconcile' ? 'po.git.reconcile.failed' : 'po.git.settle.failed',
        );
        notifyWorkflow(`Workflow checkout retained (${error instanceof Error ? error.name : 'unknown error'}).`);
      },
    });
    workflows = telemetry
      ? { ...service, start: (input, signal) => telemetry.track('workflow_start', () => service.start(input, signal)) }
      : service;
    const provider = workflows;
    yield* Effect.acquireRelease(
      Effect.promise(() => scope.provide(GIT_WORKFLOWS_CONTRACT, provider)),
      (release) => Effect.promise(release),
    );
  }
  // Both providers can become visible in one publication. Wait for both follow
  // callbacks rather than starting the same Git probe from each notification.
  let admissions: { value: typeof PO_WORKFLOW_ADMISSIONS_CONTRACT.Service } | undefined;
  let runs: { value: typeof PO_WORKFLOW_RUNS_CONTRACT.Service } | undefined;
  const reconcile = (): void => {
    if (
      !admissions ||
      !runs ||
      admissions.value !== scope.resolve(PO_WORKFLOW_ADMISSIONS_CONTRACT) ||
      runs.value !== scope.resolve(PO_WORKFLOW_RUNS_CONTRACT)
    )
      return;
    void workflows?.reconcile().catch((error: unknown) => {
      if (workflowSignal.aborted) return;
      telemetry?.failed('workflow', error, {}, 'po.git.reconcile.failed');
      notifyWorkflow(`Workflow reconciliation deferred (${error instanceof Error ? error.name : 'unknown error'}).`);
    });
  };
  yield* follow(() =>
    scope.follow(PO_WORKFLOW_ADMISSIONS_CONTRACT, (value) => {
      const current = { value };
      admissions = current;
      reconcile();
      return () => {
        if (admissions === current) admissions = undefined;
      };
    }),
  );
  yield* follow(() =>
    scope.follow(PO_WORKFLOW_RUNS_CONTRACT, (value) => {
      const current = { value };
      runs = current;
      reconcile();
      return () => {
        if (runs === current) runs = undefined;
      };
    }),
  );
  const resources: PoHeadlessResource[] = [
    {
      name: 'codemode-how-to-git',
      description:
        'Hand a branch of work to a separate session in its own checkout, keeping the current checkout untouched. Use for a long refactor, a risky migration, or parallel features that touch the same files; not for parallel work on one branch.',
      kind: 'skill',
      pinned: true,
      path: packageResource.path(import.meta.url, 'src/prompts/codemode-how-to-git/SKILL.md'),
      read: () => packageResource.read(import.meta.url, 'src/prompts/codemode-how-to-git/SKILL.md'),
    },
  ];

  const tool: PoHeadlessTool<typeof RunWorktreeToolSchema> = {
    name: RUN_WORKTREE_TOOL_NAME,
    effect: 'write',
    label: 'Worktree',
    description: RUN_WORKTREE_DESCRIPTION,
    parameters: RunWorktreeToolSchema,
    promptSnippet: 'Create and manage Git worktree sessions',
    executionMode: 'serial',
    // Subagents borrow this session's identity, so the tool stays with the main agent.
    mainAgentOnly: true,
    approval: createWorktreeApprovalPolicies({
      operations,
      context: () => {
        if (!serverHost.context.cwd) throw new Error('Git session has no working directory.');
        return { cwd: serverHost.context.cwd, sessionId };
      },
    }).tool,
    async execute(_toolCallId, parameters, signal, onUpdate, execution) {
      signal?.throwIfAborted();
      const params = pinUnapprovedPrune(validateParams(parameters));
      const result = await executeRunWorktreeTool(params, operations, execution, {
        ...(signal === undefined ? {} : { signal }),
        onProgress: (label) => onUpdate?.(progressResult(params.action, label)),
        onChanged: announce,
        telemetry,
      });
      if (!forModel(execution)) return result;
      const trimmed = trimToolText({ text: result.content[0].text, maxChars: 32_000, retain: 'head' });
      if (!trimmed.truncated) return result;
      return {
        content: [{ type: 'text', text: trimmed.text }],
        details: { ...result.details, truncated: true },
      };
    },
  };
  // A tool call that can write may have changed the checkout. Track whether one
  // ran during the turn so a read-only turn does not trigger a recount on settle.
  let mayHaveChanged = false;
  const changed = (_event: unknown, execution: PoHeadlessExecutionContext): void => {
    directEvents.publish(GIT_SESSION_CHANGED_EVENT, execution.sessionId, { version: WORKTREE_MESSAGE_VERSION });
  };
  const hooks: GitSessionHooks = {
    afterTool: {
      event: 'tool_execution_end',
      // A tool that only reads cannot have moved the checkout, so it is not worth a recount.
      handle: (event, execution) => {
        if (READ_ONLY_TOOLS.includes(event.toolName)) return undefined;
        mayHaveChanged = true;
        return changed(event, execution);
      },
    },
    settled: {
      event: 'agent_settled',
      handle: (event, execution) => {
        if (!mayHaveChanged) return undefined;
        mayHaveChanged = false;
        return changed(event, execution);
      },
    },
  };
  if (agent) {
    const namespace = createWorktreeNamespace({
      operations,
      workflows: () => workflows,
      execution: agent.context,
      onChanged: announce,
      telemetry,
      assertAvailable: () => {
        if (signal.aborted) throw new Error('Git session is unavailable.');
      },
    });
    yield* follow(() =>
      scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
        const binding = new AbortController();
        const registration = codemode.register('@agimon-ai/po-git', {
          ...namespace,
          bind(run) {
            agent.assertActive('@agimon-ai/po-git');
            binding.signal.throwIfAborted();
            return namespace.bind({ ...run, signal: AbortSignal.any([run.signal, binding.signal, signal]) });
          },
        });
        // The worktrees namespace covers every run_worktree action, so the model gets one surface, not two.
        try {
          const restriction = agent.registerToolRestriction({ excludedTools: [RUN_WORKTREE_TOOL_NAME] });
          return () => {
            binding.abort();
            try {
              restriction.dispose();
            } finally {
              registration.dispose();
            }
          };
        } catch (error) {
          binding.abort();
          registration.dispose();
          throw error;
        }
      }),
    );
  }
  yield* follow(() =>
    mountGitIntelligence(
      { scope, signal },
      {
        sessionId,
        isActive: () => !signal.aborted,
        inspect: (inspectSignal) =>
          inspectAssociatedWorktrees({
            sessionId,
            ...(serverHost.context.cwd === undefined ? {} : { cwd: serverHost.context.cwd }),
            operations,
            signal: AbortSignal.any([signal, inspectSignal]),
            isActive: () => !signal.aborted,
          }),
      },
    ),
  );
  return { resources, tool, hooks };
});

/** Standalone composition keeps the same explicit disposal contract. */
export async function createGitSession(input: GitSessionInput): Promise<GitSession> {
  const scope = Scope.makeUnsafe();
  const dispose = () => runGitProgram(Scope.close(scope, Exit.void), input.invocation);
  try {
    const session = await runGitProgram(Scope.provide(gitSession(input), scope), input.invocation, input.signal);
    return { ...session, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
