import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { Check } from 'typebox/value';

import { PoGitExpectedError } from '../../dataTypes/gitErrors';
import { WorktreeWorkflowError } from '../../dataTypes/worktreeWorkflowErrors';
import { StartWorktreeWorkflowSchema } from '../../schemas/worktreeWorkflows';
import type { WorktreeRecord } from '../../types/worktreeRegistry';
import { invalidRequest } from '../errors';
import {
  executeRunWorktreeTool,
  RUN_WORKTREE_TOOL_NAME,
  validateParams,
  type WorktreeAction,
  type RunWorktreeToolResult,
} from '../runWorktree';
import { createWorktreeApprovalPolicies, pinUnapprovedPrune } from '../worktreeApproval';
import { inspectAssociatedWorktrees } from '../worktreeInspection';
import type { WorktreeNamespaceOptions } from './type';

const DECLARATIONS = `type WorktreeStatus = 'spawning' | 'running' | 'closing' | 'orphaned';

interface Worktree {
  id: string;
  branch: string;
  baseRef: string;
  /** Absolute path of the checkout. Imported worktrees stay at their original path. */
  path: string;
  repositoryRoot: string;
  /** The session running inside the worktree. */
  sessionId: string;
  parentSessionId?: string;
  status: WorktreeStatus;
  /** started confirms runner launch only; unconfirmed handoffs must not be blindly retried. */
  setupStage?: 'none' | 'started' | 'failed' | 'unconfirmed';
  createdAt: string;
  sparseProfile?: string;
  extraFolders?: string[];
  sparseFingerprint?: string;
  /** How your session relates to it: 'parent' spawned it, 'child' runs inside it, 'other' is neither. */
  relationship: 'parent' | 'child' | 'other';
}

interface WorktreeMessage {
  worktreeId: string;
  fromSessionId: string;
  from: 'parent' | 'child';
  text: string;
  sentAt: string;
}

interface PrunePlan {
  remove: Worktree[];
  forget: Worktree[];
  /** Kept because they hold uncommitted work. */
  keptDirty: Worktree[];
  /** Kept because git status failed, so their work is unknown. */
  keptUnknown: Worktree[];
  untracked: string[];
  /** Branches kept because they hold commits. */
  keptBranches: string[];
}

interface WorktreeInspectionEntry {
  id: string;
  branch: string;
  baseRef: string;
  status: WorktreeStatus;
  setupStage?: 'none' | 'started' | 'failed' | 'unconfirmed';
  relationship: 'parent' | 'child';
  hasChanges: boolean;
  dirtyCount: number;
  dirtyFiles: string[];
  dirtyFilesTruncated?: boolean;
}

interface WorktreeInspectionResult {
  available: boolean;
  reason?: 'unavailable';
  worktrees: WorktreeInspectionEntry[];
  truncated?: boolean;
}

declare const worktrees: {
  /** Last ten HEAD commits in this checkout, with Unix timestamps in seconds. No messages or identities. */
  workspaceHistory(): Promise<{ id: string; committedAt: number }[]>;
  /** Current checkout only. Up to 20 bounded porcelain entries, excluding submodules. */
  workspaceStatus(): Promise<{ dirtyCount: number; changes: string[] }>;
  /** Every worktree for this repository. */
  list(): Promise<Worktree[]>;
  /** One worktree and its uncommitted files. */
  status(id: string): Promise<{ worktree: Worktree; dirtyFiles: string[] }>;
  /** Restricted read-only status of explicitly associated worktrees only (no diffs, paths, or arbitrary scans). */
  inspect(options?: { id?: string }): Promise<WorktreeInspectionResult>;
  /** Create a worktree on a new branch with a Po session nested under this one. baseRef defaults to the upstream, then the remote default; setup is slow, so give exec a larger timeoutMs. name labels the rail; task is the first message. */
  spawn(request: { branch: string; baseRef?: string; name?: string; task?: string; sparseProfile?: string }): Promise<Worktree>;
  /** Run a repository workflow in its own checkout. Retrying the same attemptId never recreates uncertain work. */
  startWorkflow(request: { key: string; attemptId?: string; branch?: string; sparseProfile?: string; inputs?: Record<string, string> }): Promise<{ attemptId: string; worktreeId: string; sessionId: string; branch: string; runId?: string; admission: 'pending' | 'registered' }>;
  /** Sparse checkout profiles at baseRef, and the workspace default when one is configured. */
  profiles(options?: { baseRef?: string }): Promise<{ sparseProfiles?: string[]; defaultSparseProfile?: string }>;
  /** Add repository-relative folders to a sparse worktree instead of creating another checkout. */
  expand(id: string, folders: string[]): Promise<Worktree>;
  /** Re-read the sparse profile at HEAD, keeping earlier expansions. */
  reapply(id: string): Promise<Worktree>;
  /** Stop the worktree's session and delete its checkout; refused on a dirty tree unless force. Asks the person only with force or to stop a live session you neither run nor created; on 'approval_stale', call again. */
  close(id: string, options?: { force?: boolean }): Promise<Worktree>;
  /** Merge the worktree's branch into this checkout. Refused when this checkout is dirty. */
  merge(id: string, options?: { message?: string }): Promise<Worktree>;
  /** Remove orphaned worktrees; dryRun only returns the plan. Asks the person only when the plan removes or forgets something; on 'approval_stale', call again. */
  prune(options?: { dryRun?: boolean }): Promise<PrunePlan>;
  /** Message the other side of a worktree: your 'child' record reaches your parent, 'parent' records reach your children; 'other' records are not edges. */
  send(id: string, message: string): Promise<void>;
  /** Messages waiting for you from a worktree. */
  messages(id: string): Promise<WorktreeMessage[]>;
};`;

const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const WORKFLOW_RECOVERY: Record<WorktreeWorkflowError['code'], string> = {
  not_started: 'Nothing was created. Fix the cause above, then call startWorkflow again.',
  attempt_conflict: 'Retry this attemptId with its original arguments, or pass a new attemptId.',
  unknown:
    'Call list to inspect the saved attempt and its checkout. Retry only with the same attemptId, which never recreates uncertain work.',
};

/** Git worktrees for code mode: the actions of `run_worktree` as methods, returning records instead of text. */
export function createWorktreeNamespace(options: WorktreeNamespaceOptions): PoCodemodeNamespace {
  const approval = createWorktreeApprovalPolicies({
    operations: options.operations,
    context: () => ({ cwd: options.execution.cwd, sessionId: options.execution.sessionId }),
  }).namespace;
  return {
    name: 'worktrees',
    portable: true,
    access: {
      childScope: 'session-only',
      effect: 'write',
      members: {
        list: { effect: 'read' },
        status: { effect: 'read' },
        inspect: { effect: 'read', forkReadonly: 'steering' },
        workspaceHistory: { effect: 'read', forkReadonly: true },
        workspaceStatus: { effect: 'read', forkReadonly: true },
        profiles: { effect: 'read' },
        messages: { effect: 'read' },
      },
    },
    guide: 'codemode-how-to-git',
    summary:
      'Create and manage Git worktree sessions, select or expand a sparse checkout, and start isolated repository workflows.',
    declarations: DECLARATIONS,
    approval,
    bind(run) {
      if (run.sessionId !== options.execution.sessionId)
        throw new Error('Worktrees namespace belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const view = (record: WorktreeRecord) => ({
        ...record,
        relationship:
          record.parentSessionId === options.execution.sessionId
            ? 'parent'
            : record.sessionId === options.execution.sessionId
              ? 'child'
              : 'other',
      });
      // Subagents borrow this session's identity, so without this they could close or message as the main agent.
      const requireMainAgent = (name: string): void => {
        // An unmarked caller is not proven to be the main agent, so it is refused like a subagent.
        if (run.caller !== 'main')
          throw new PoGitExpectedError({
            code: 'main_agent_only',
            detail: `worktrees.${name} is for the main agent only.`,
            retryable: false,
            recovery:
              'Report back to the main agent and let it run this; subagents may call list, status, profiles and prune({ dryRun: true }).',
          });
      };
      // inspect is restricted to the main agent and host-stamped read-only forks, never ordinary children or unmarked callers.
      const requireMainOrForkReadonly = (name: string): void => {
        if (run.caller !== 'main' && run.caller !== 'fork-readonly')
          throw new PoGitExpectedError({
            code: 'main_agent_only',
            detail: `worktrees.${name} is for the main agent or read-only fork only.`,
            retryable: false,
            recovery:
              'Report back to the main agent and let it run this; subagents may call list, status, profiles and prune({ dryRun: true }).',
          });
      };
      /** One `run_worktree` action through the tool's own code, so the tool and the namespace cannot drift. */
      const act = async (
        name: string,
        action: WorktreeAction,
        input: unknown = {},
        target?: { id: unknown },
      ): Promise<RunWorktreeToolResult> => {
        run.signal.throwIfAborted();
        if (disposed) throw new Error('Worktrees namespace run is disposed.');
        options.assertAvailable();
        if (typeof input !== 'object' || input === null || Array.isArray(input) || 'action' in input)
          throw invalidRequest(
            `Invalid options for worktrees.${name}.`,
            'Pass the documented fields without an action.',
          );
        const params = pinUnapprovedPrune(validateParams({ ...input, ...target, action }));
        const context = { cwd: options.execution.cwd, sessionId: options.execution.sessionId };
        const started = Date.now();
        try {
          const result = await executeRunWorktreeTool(params, options.operations, context, {
            signal: run.signal,
            ...(options.onChanged === undefined ? {} : { onChanged: options.onChanged }),
            ...(options.telemetry === undefined ? {} : { telemetry: options.telemetry }),
          });
          options.assertAvailable();
          // The `run_worktree` tool's card draws the call, from the same args and result the tool would have had.
          run.record?.({
            name: `worktrees.${name}`,
            tool: RUN_WORKTREE_TOOL_NAME,
            args: params,
            ok: true,
            ms: Date.now() - started,
            result,
          });
          return result;
        } catch (error) {
          run.record?.({
            name: `worktrees.${name}`,
            tool: RUN_WORKTREE_TOOL_NAME,
            args: params,
            ok: false,
            ms: Date.now() - started,
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
      };
      const record = (result: RunWorktreeToolResult) => view(result.details.records![0]!);
      const members: Record<string, unknown> = Object.create(null);
      const checkEvidence = (name: string) => {
        requireMainOrForkReadonly(name);
        run.signal.throwIfAborted();
        if (disposed) throw new Error('Worktrees namespace run is disposed.');
        options.assertAvailable();
      };
      for (const name of ['workspaceHistory', 'workspaceStatus'] as const) {
        members[name] = async (...args: unknown[]) => {
          checkEvidence(name);
          if (args.length) throw invalidRequest('Workspace inspection takes no arguments.', 'Omit all arguments.');
          const cwd = options.execution.cwd;
          const result = await options.operations[name](cwd, run.signal);
          checkEvidence(name);
          if (cwd !== options.execution.cwd) throw new Error('Workspace changed during inspection.');
          return json(result);
        };
      }
      members.inspect = async (settings?: unknown) => {
        checkEvidence('inspect');
        let worktreeId: string | undefined;
        if (settings !== undefined) {
          if (typeof settings !== 'object' || settings === null || Array.isArray(settings))
            throw invalidRequest('Invalid options for worktrees.inspect.', 'Pass an optional { id } object.');
          const keys = Object.keys(settings);
          if (keys.some((key) => key !== 'id'))
            throw invalidRequest('Invalid options for worktrees.inspect.', 'Only the optional id field is supported.');
          const rawId = (settings as Record<string, unknown>).id;
          if (rawId !== undefined && typeof rawId !== 'string')
            throw invalidRequest('Invalid id for worktrees.inspect.', 'Pass a string worktree id.');
          worktreeId = rawId;
        }
        const result = await inspectAssociatedWorktrees({
          sessionId: options.execution.sessionId,
          cwd: options.execution.cwd,
          operations: options.operations,
          ...(worktreeId === undefined ? {} : { worktreeId }),
          signal: run.signal,
          isActive: () => !disposed,
        });
        checkEvidence('inspect');
        return json(result);
      };
      members.profiles = async (settings?: unknown) => {
        const { action: _action, ...profiles } = (await act('profiles', 'profiles', settings)).details;
        return json(profiles);
      };
      members.expand = async (id: unknown, folders: unknown) => {
        requireMainAgent('expand');
        return json(record(await act('expand', 'expand', { id, folders })));
      };
      members.reapply = async (id: unknown) => {
        requireMainAgent('reapply');
        return json(record(await act('reapply', 'reapply', { id })));
      };
      members.list = async () => json((await act('list', 'list', {})).details.records!.map(view));
      members.status = async (id: unknown) => {
        const { details } = await act('status', 'status', { id });
        return json({ worktree: view(details.records![0]!), dirtyFiles: details.dirtyFiles ?? [] });
      };
      members.spawn = async (request: unknown) => {
        requireMainAgent('spawn');
        return json(record(await act('spawn', 'spawn_worktree', request)));
      };
      members.startWorkflow = async (request: unknown) => {
        requireMainAgent('startWorkflow');
        run.signal.throwIfAborted();
        if (disposed) throw new Error('Worktrees namespace run is disposed.');
        options.assertAvailable();
        if (!Check(StartWorktreeWorkflowSchema, request))
          throw invalidRequest(
            'A repository workflow key and valid launch fields are required.',
            'Pass { key } with optional attemptId, branch, sparseProfile and string inputs.',
          );
        const workflows = options.workflows?.();
        if (!workflows)
          throw new PoGitExpectedError({
            code: 'hub_unavailable',
            detail: 'Isolated workflow admissions are unavailable in this session.',
            retryable: false,
            recovery:
              'Enable the workflow layer for this session, or spawn a worktree and start the workflow inside it.',
          });
        const attemptId = request.attemptId ?? `git-${crypto.randomUUID()}`;
        const started = await workflows
          .start(
            {
              attemptId,
              definition: { source: 'repo', key: request.key },
              ...(request.branch === undefined ? {} : { branch: request.branch }),
              ...(request.sparseProfile === undefined ? {} : { sparseProfile: request.sparseProfile }),
              ...(request.inputs === undefined ? {} : { overrides: { inputs: request.inputs } }),
            },
            run.signal,
          )
          .catch((error: unknown) => {
            // The code stays, so retry rules keyed on not_started, attempt_conflict and unknown still hold.
            if (!(error instanceof WorktreeWorkflowError)) throw error;
            throw new WorktreeWorkflowError({
              code: error.code,
              message: `[${error.code}] ${error.message} (attemptId ${attemptId})\nRecovery: ${WORKFLOW_RECOVERY[error.code]}`,
              cause: error,
            });
          });
        options.assertAvailable();
        return json({
          attemptId,
          worktreeId: started.worktreeId,
          sessionId: started.sessionId,
          branch: started.branch,
          admission: started.admission.state,
          ...(started.admission.state === 'registered' ? { runId: started.admission.run.runId } : {}),
        });
      };
      members.close = async (id: unknown, settings?: unknown) => {
        requireMainAgent('close');
        return json(record(await act('close', 'close_worktree', settings, { id })));
      };
      members.merge = async (id: unknown, settings?: unknown) => {
        requireMainAgent('merge');
        return json(record(await act('merge', 'merge', settings, { id })));
      };
      members.prune = async (settings?: unknown) => {
        const dryRun =
          typeof settings === 'object' && settings !== null && 'dryRun' in settings && settings.dryRun === true;
        if (!dryRun) requireMainAgent('prune');
        // A subagent's plan must not write the registry either, so it reads the plan without reconciling to disk.
        const plan =
          run.caller !== 'main'
            ? await options.operations.previewPrune({
                cwd: options.execution.cwd,
                sessionId: options.execution.sessionId,
              })
            : (await act('prune', 'prune', settings)).details.plan;
        return json({
          ...plan!,
          remove: plan!.remove.map(view),
          forget: plan!.forget.map(view),
          keptDirty: plan!.keptDirty.map(view),
          keptUnknown: plan!.keptUnknown.map(view),
        });
      };
      members.send = async (id: unknown, message: unknown) => {
        requireMainAgent('send');
        await act('send', 'send', { id, message });
      };
      members.messages = async (id: unknown) => {
        // Reading consumes the delivery, so a subagent would take the main agent's messages.
        requireMainAgent('messages');
        return json((await act('messages', 'messages', { id })).details.messages!);
      };
      if (run.caller === 'fork-readonly') {
        const forkMembers: Record<string, unknown> = Object.create(null);
        forkMembers.inspect = members.inspect;
        forkMembers.workspaceHistory = members.workspaceHistory;
        forkMembers.workspaceStatus = members.workspaceStatus;
        return forkMembers;
      }
      return members;
    },
  };
}
