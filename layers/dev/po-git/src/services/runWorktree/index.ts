import { Check } from 'typebox/value';

import {
  RunWorktreeParams,
  WORKTREE_ACTION_FIELDS,
  WORKTREE_ACTIONS,
  type WorktreeAction,
  type RunWorktreeToolParams,
} from '../../schemas/runWorktreeTool';
import type { WorktreeRecord } from '../../types/worktreeRegistry';
import { invalidRequest } from '../errors';
import type { GitTelemetry } from '../gitTelemetry';
import type { WorktreeOperations } from '../worktreeOperations';

export { RunWorktreeParams };
export type { RunWorktreeToolParams, WorktreeAction };

export const RUN_WORKTREE_TOOL_NAME = 'run_worktree';

const IMPLEMENTED_ACTIONS: ReadonlySet<string> = new Set(Object.values(WORKTREE_ACTIONS));

export const RUN_WORKTREE_DESCRIPTION = `Create and manage git worktrees, each with its own Po session nested under this one.

Actions:
- spawn_worktree: create a worktree on a new branch and start a session in it. Requires 'branch', which must not exist yet; ask the person to open an existing branch from the New Session dialog. Optional 'baseRef' (defaults to the current branch's upstream, then the remote default branch), 'name' for the rail, 'task' as the first message.
- profiles: list sparse checkout profiles at baseRef.
- expand: add folders to a sparse worktree. Requires 'id' and 'folders'.
- reapply: refresh a sparse worktree from HEAD. Requires 'id'.
- close_worktree: stop a worktree's session and delete its checkout. Requires 'id'. Refuses a dirty tree unless 'force' is true. Asks the person first only when 'force' is true or when it would stop a live session this session neither runs nor created; a clean close of your own worktree runs at once.
- list: every worktree for this repository, with status and relationship to the calling session.
- status: one worktree, its relationship to the calling session, and its uncommitted files. Requires 'id'.
- merge: merge a worktree's branch into this checkout. Requires 'id'. Refuses when this checkout is dirty.
- prune: remove orphaned worktrees. Pass 'dryRun' to see the plan without destroying anything. Without 'dryRun', asks the person first only when the plan removes or forgets something.
- send: send a message to the other side of a worktree. Requires 'id' and 'message'.
- messages: read messages waiting for you from a worktree. Requires 'id'.

For a nested worktree session, use the record labelled 'child' in list to report to your parent. Use records labelled 'parent' to contact your own children. Other records are not communication edges.
An approval_stale error means the worktree or plan changed after the person approved; nothing ran, so inspect it and call again.
New worktrees live outside the repository, under git/worktrees in the Po home.`;

export interface RunWorktreeToolDetails {
  action: WorktreeAction;
  sparseProfiles?: string[];
  defaultSparseProfile?: string;
  records?: WorktreeRecord[];
  /** status: the uncommitted files, whole, where the text lists the first 20. */
  dirtyFiles?: string[];
  /** prune: what was, or with dryRun would be, removed. */
  plan?: Awaited<ReturnType<WorktreeOperations['prune']>>;
  /** messages: what was waiting. */
  messages?: Awaited<ReturnType<WorktreeOperations['messages']>>;
  truncated?: boolean;
}

export interface RunWorktreeToolResult {
  content: [{ type: 'text'; text: string }];
  details: RunWorktreeToolDetails;
}

export interface RunWorktreeExecutionContext {
  readonly cwd: string;
  readonly sessionId: string;
}

export interface RunWorktreeExecutionOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (label: string) => void;
  /** After an action that changed worktrees, so open panels refresh without a reload. */
  readonly onChanged?: (records: readonly WorktreeRecord[]) => void;
  /** Records each action, by name and error code only, for Logsink. */
  readonly telemetry?: GitTelemetry;
}

const CHANGING_ACTIONS: ReadonlySet<WorktreeAction> = new Set([
  WORKTREE_ACTIONS.spawn_worktree,
  WORKTREE_ACTIONS.close_worktree,
  WORKTREE_ACTIONS.merge,
  WORKTREE_ACTIONS.expand,
  WORKTREE_ACTIONS.reapply,
  WORKTREE_ACTIONS.prune,
]);

/** Rejects calls that do not match one documented action shape. */
export function validateParams(input: unknown): RunWorktreeToolParams {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw invalidRequest('run_worktree parameters must be an object.', 'Call it with one documented action shape.');
  }
  const record = input as Record<string, unknown>;
  const action = record.action;
  if (typeof action !== 'string' || !IMPLEMENTED_ACTIONS.has(action)) {
    throw invalidRequest(
      `Unknown action ${typeof action === 'string' ? `'${action}'` : 'value'}.`,
      `Use one of: ${[...IMPLEMENTED_ACTIONS].join(', ')}.`,
    );
  }
  const allowed = WORKTREE_ACTION_FIELDS[action as WorktreeAction];
  const unexpected = Object.keys(record).filter((key) => !allowed.includes(key));
  if (unexpected.length > 0) {
    throw invalidRequest(
      `action='${action}' does not accept: ${unexpected.join(', ')}.`,
      `Fields for '${action}': ${allowed.join(', ')}.`,
    );
  }
  for (const field of ['branch', 'id'] as const) {
    if (allowed.includes(field) && field in record) {
      const value = record[field];
      if (typeof value !== 'string' || value.trim() === '') {
        throw invalidRequest(`action='${action}' requires a nonblank '${field}'.`, `Pass a ${field}.`);
      }
    }
  }
  const stringFields = ['baseRef', 'name', 'task', 'message', 'sparseProfile'] as const;
  for (const field of stringFields) {
    if (field in record && (typeof record[field] !== 'string' || record[field].trim() === '')) {
      throw invalidRequest(`action='${action}' requires a nonblank '${field}'.`, `Pass a ${field}.`);
    }
  }
  if (
    action === 'expand' &&
    (!Array.isArray(record.folders) ||
      record.folders.length === 0 ||
      !record.folders.every((folder) => typeof folder === 'string' && folder.trim() !== ''))
  )
    throw invalidRequest('expand requires nonempty folders.', 'Pass relative cone folders.');
  for (const field of ['force', 'dryRun'] as const) {
    if (field in record && typeof record[field] !== 'boolean') {
      throw invalidRequest(`action='${action}' requires boolean '${field}'.`, `Pass true or false for ${field}.`);
    }
  }
  if (action === WORKTREE_ACTIONS.send && typeof record.message !== 'string') {
    throw invalidRequest("action='send' requires 'message'.", 'Pass the message to send.');
  }
  if (action === WORKTREE_ACTIONS.spawn_worktree && typeof record.branch !== 'string') {
    throw invalidRequest("action='spawn_worktree' requires 'branch'.", 'Name the branch to create.');
  }
  if (
    (action === WORKTREE_ACTIONS.expand ||
      action === WORKTREE_ACTIONS.reapply ||
      action === WORKTREE_ACTIONS.close_worktree ||
      action === WORKTREE_ACTIONS.status ||
      action === WORKTREE_ACTIONS.merge ||
      action === WORKTREE_ACTIONS.send ||
      action === WORKTREE_ACTIONS.messages) &&
    typeof record.id !== 'string'
  ) {
    throw invalidRequest(`action='${action}' requires 'id'.`, 'Call list to see the current ids.');
  }
  // The hand checks above give the precise message; this catches what they do not cover, such as approval pins.
  if (!Check(RunWorktreeParams, record))
    throw invalidRequest(
      `action='${action}' has a field of the wrong type.`,
      `Fields for '${action}': ${allowed.join(', ')}.`,
    );
  return record as RunWorktreeToolParams;
}

function describe(record: WorktreeRecord, sessionId: string): string {
  const relationship =
    record.parentSessionId === sessionId ? 'parent' : record.sessionId === sessionId ? 'child' : 'other session';
  return `${record.id}  ${record.branch}  ${record.status}  (${relationship})  ${record.path}`;
}

function text(...lines: readonly string[]): [{ type: 'text'; text: string }] {
  return [{ type: 'text', text: lines.join('\n') }];
}

export async function executeRunWorktreeTool(
  params: RunWorktreeToolParams,
  operations: WorktreeOperations,
  context: RunWorktreeExecutionContext,
  options: RunWorktreeExecutionOptions = {},
): Promise<RunWorktreeToolResult> {
  options.signal?.throwIfAborted();
  const run = () => runAction(params, operations, context, options);
  const result = await (options.telemetry ? options.telemetry.track(params.action, run) : run());
  if (CHANGING_ACTIONS.has(params.action) && !(params.action === WORKTREE_ACTIONS.prune && params.dryRun === true)) {
    const { records, plan } = result.details;
    const changed = records ?? (plan === undefined ? [] : [...plan.remove, ...plan.forget]);
    if (changed.length > 0) options.onChanged?.(changed);
  }
  return result;
}

async function runAction(
  params: RunWorktreeToolParams,
  operations: WorktreeOperations,
  context: RunWorktreeExecutionContext,
  options: RunWorktreeExecutionOptions,
): Promise<RunWorktreeToolResult> {
  switch (params.action) {
    case WORKTREE_ACTIONS.profiles: {
      const profiles = await operations.profiles(context, params.baseRef, options);
      return {
        content: text(profiles.sparseProfiles?.join(', ') ?? 'Sparse checkout is not configured.'),
        details: { action: params.action, ...profiles },
      };
    }
    case WORKTREE_ACTIONS.expand:
    case WORKTREE_ACTIONS.reapply: {
      const record =
        params.action === 'expand'
          ? await operations.expand(context, params.id, params.folders, options)
          : await operations.reapply(context, params.id, options);
      return {
        content: text(`Worktree ${record.id} sparse checkout updated.`),
        details: { action: params.action, records: [record] },
      };
    }
    case WORKTREE_ACTIONS.spawn_worktree: {
      const record = await operations.spawn(
        context,
        {
          branch: params.branch,
          ...(params.sparseProfile === undefined ? {} : { sparseProfile: params.sparseProfile }),
          ...(params.baseRef === undefined ? {} : { baseRef: params.baseRef }),
          ...(params.name === undefined ? {} : { name: params.name }),
          ...(params.task === undefined ? {} : { task: params.task }),
        },
        options,
      );
      return {
        content: text(
          `Worktree ${record.id} created on ${record.branch} from ${record.baseRef}.`,
          `Path: ${record.path}`,
          params.task === undefined
            ? `Session ${record.sessionId} is starting; it appears nested under this one in the rail.`
            : `Session ${record.sessionId} is starting with its task; it appears nested under this one in the rail.`,
        ),
        details: { action: params.action, records: [record] },
      };
    }
    case WORKTREE_ACTIONS.close_worktree: {
      const pins =
        params.expectedDirtyDigest !== undefined &&
        params.expectedHeadSha !== undefined &&
        params.expectedSessionId !== undefined
          ? {
              expectedDirtyDigest: params.expectedDirtyDigest,
              expectedHeadSha: params.expectedHeadSha,
              expectedSessionId: params.expectedSessionId,
            }
          : undefined;
      const record = await operations.close(context, params.id, params.force ?? false, undefined, pins);
      return {
        content: text(`Worktree ${record.id} (${record.branch}) closed and removed.`),
        details: { action: params.action, records: [record] },
      };
    }
    case WORKTREE_ACTIONS.list: {
      const records = await operations.list(context);
      return {
        content:
          records.length === 0
            ? text('No worktrees for this repository.')
            : text(
                `${String(records.length)} worktree(s):`,
                ...records.map((record) => describe(record, context.sessionId)),
              ),
        details: { action: params.action, records },
      };
    }
    case WORKTREE_ACTIONS.status: {
      const { record, dirtyFiles } = await operations.status(context, params.id);
      return {
        content: text(
          describe(record, context.sessionId),
          `Session: ${record.sessionId}`,
          dirtyFiles.length === 0
            ? 'Clean.'
            : `${String(dirtyFiles.length)} uncommitted file(s): ${dirtyFiles.slice(0, 20).join(', ')}`,
        ),
        details: { action: params.action, records: [record], dirtyFiles },
      };
    }
    case WORKTREE_ACTIONS.merge: {
      const record = await operations.merge(
        context,
        params.id,
        ...(params.message === undefined ? [] : ([params.message] as const)),
      );
      return {
        content: text(`Merged ${record.branch} into this checkout.`),
        details: { action: params.action, records: [record] },
      };
    }
    case WORKTREE_ACTIONS.send: {
      await operations.send(context, params.id, params.message);
      return { content: text(`Message sent to worktree ${params.id}.`), details: { action: params.action } };
    }
    case WORKTREE_ACTIONS.messages: {
      const waiting = await operations.messages(context, params.id);
      return {
        content:
          waiting.length === 0
            ? text('No messages.')
            : text(
                `${String(waiting.length)} message(s):`,
                ...waiting.map((entry) => `[${entry.sentAt}] ${entry.from}: ${entry.text}`),
              ),
        details: { action: params.action, messages: waiting },
      };
    }
    case WORKTREE_ACTIONS.prune: {
      const dryRun = params.dryRun ?? false;
      const plan = await operations.prune(context, dryRun, params.expectedIds);
      const lines = [
        dryRun ? 'Prune plan (nothing was changed):' : 'Pruned:',
        `Remove: ${plan.remove.length === 0 ? 'none' : plan.remove.map((record) => record.id).join(', ')}`,
        `Forget: ${plan.forget.length === 0 ? 'none' : plan.forget.map((record) => record.id).join(', ')}`,
        `Kept, uncommitted work: ${plan.keptDirty.length === 0 ? 'none' : plan.keptDirty.map((record) => record.id).join(', ')}`,
        ...(plan.keptUnknown.length === 0
          ? []
          : [`Kept, git status failed: ${plan.keptUnknown.map((record) => record.id).join(', ')}`]),
        `Untracked directories, left alone: ${plan.untracked.length === 0 ? 'none' : plan.untracked.join(', ')}`,
        ...(plan.keptBranches.length === 0
          ? []
          : [`Branches kept, they hold commits: ${plan.keptBranches.join(', ')}`]),
      ];
      return { content: text(...lines), details: { action: params.action, plan } };
    }
  }
}
