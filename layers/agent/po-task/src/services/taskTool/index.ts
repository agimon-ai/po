import type { PoHeadlessTool, PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { forModel, trimToolText } from '@agimon-ai/po-core/toolOutput';
import { Check, Errors } from 'typebox/value';

import { DEFAULT_PROMPT_GUIDELINES } from '../../constants/promptGuidelines';
import { TaskError } from '../../dataTypes/taskErrors';
import { standingDefinitions, standingReviewToken, type TaskMutationParams, type TaskStatus } from '../../models/task';
import type { TaskSearch } from '../../models/taskSearch';
import {
  taskActionAcceptsField,
  TaskParamsSchema,
  type TaskParams,
  type TaskAssignmentParams,
} from '../../schemas/task';
import type { ActivePages } from '../contextContribution';
import type { DelegationManager } from '../delegation';
import { applyTaskMutation, isCommittingOp, MAX_UPSERT_ITEMS, type ReducerAction } from '../reducer';
import {
  buildAssignmentResult,
  buildListResult,
  buildSearchResult,
  buildTextResult,
  buildToolResult,
  formatAssignmentResults,
} from '../taskResult';
import { prepareCompletions } from '../taskService/completion';
import type { TaskStore } from '../taskStore';

function output(value: unknown): PoHeadlessToolResult {
  if (typeof value === 'object' && value !== null && 'content' in value) return value as PoHeadlessToolResult;
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: 'text', text }], details: value };
}

function failure(error: unknown): PoHeadlessToolResult {
  return {
    content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
    isError: true,
    ...(error instanceof TaskError ? { details: { code: error.code } } : {}),
  };
}

export async function reducerAction(
  store: TaskStore,
  action: ReducerAction,
  params: TaskMutationParams,
  maxTasks: number,
  /** Person zone for routine day keys, read inside the locked write. */
  timeZone?: () => string | undefined,
  /** Ready applied profile key (`${profileName}:${playbookHash}`), read inside the locked write. */
  profileKey?: () => string | undefined,
  signal?: AbortSignal,
  approvedDigest?: string,
): Promise<PoHeadlessToolResult> {
  if (action === 'get') {
    const document = await store.readFresh();
    const { op } = applyTaskMutation(document, action, params);
    if (op.kind === 'error') throw new TaskError({ code: op.code, message: op.message });
    return buildToolResult(action, params, document, op);
  }
  const checks =
    action === 'upsert' && params.tasks && params.tasks.length <= MAX_UPSERT_ITEMS
      ? await prepareCompletions(store, params.tasks, signal, approvedDigest)
      : undefined;
  // Never change a recovery placeholder.
  const { document, value } = await store.mutate((current, corrupt) => {
    signal?.throwIfAborted();
    if (corrupt) throw new Error('Cannot read or change an unreadable task board.', { cause: corrupt });
    const key = profileKey?.();
    if (
      approvedDigest &&
      (!checks?.has(0) ||
        !current.tasks.some((t) => t.id === params.tasks?.[0]?.id && t.binding && t.status === 'in_progress'))
    )
      throw new Error('Approved run is no longer active.');
    const result = applyTaskMutation(current, action, params, undefined, maxTasks, timeZone?.(), key, checks);
    return {
      ...(isCommittingOp(result.op) ? { document: result.document } : {}),
      value: { op: result.op, key },
    };
  }, signal);
  if (value.op.kind === 'error') throw new TaskError({ code: value.op.code, message: value.op.message });
  return buildToolResult(action, params, document, value.op);
}

const REVIEW_PAGE_BYTES = 12000;

/** A cursor certifies only its position, never reconciliation. A large definition spans JSON fragments. */
async function reviewStanding(
  store: TaskStore,
  profileKey?: () => string | undefined,
  continuation?: string,
): Promise<PoHeadlessToolResult> {
  const document = await store.readFresh();
  const key = profileKey?.();
  const definitions = standingDefinitions(document.tasks);
  const token = standingReviewToken(document.tasks, key ?? '');
  const cursor = (index: number, offset: number) =>
    'standing:' + index + ':' + offset + ':' + sha256(JSON.stringify([store.storePath, token, index, offset]));
  const [, position, fragment] = continuation?.split(':', 4) ?? [];
  let index = Number(position ?? 0);
  const offset = Number(fragment ?? 0);
  if (
    continuation !== undefined &&
    (!Number.isSafeInteger(index) ||
      !Number.isSafeInteger(offset) ||
      index < 0 ||
      offset < 0 ||
      index >= definitions.length ||
      continuation !== cursor(index, offset))
  )
    throw new TaskError({
      code: 'invalid_input',
      message: 'Stale standing continuation: restart tasks.reviewStanding() for the current profile and definitions.',
    });
  const tasks = [];
  const encoder = new TextEncoder();
  let remaining = REVIEW_PAGE_BYTES;
  let part;
  let nextOffset = 0;
  for (; index < definitions.length; index++) {
    const definition = definitions[index]!;
    const json = JSON.stringify(definition);
    const bytes = encoder.encode(json).length + 1;
    if (bytes > remaining && tasks.length) break;
    if (bytes > REVIEW_PAGE_BYTES || offset) {
      // Six bytes per UTF-16 code unit covers even escaped controls and lone surrogates.
      const chunk = json.slice(offset, offset + Math.floor(REVIEW_PAGE_BYTES / 6));
      const end = offset + chunk.length;
      part = { id: definition.id, offset, json: chunk, complete: end === json.length };
      if (part.complete) index++;
      else nextOffset = end;
      break;
    }
    tasks.push(definition);
    remaining -= bytes;
  }
  const page = {
    action: 'reviewStanding',
    tasks,
    total: definitions.length,
    ...(part ? { fragment: part } : {}),
    ...(index < definitions.length
      ? { continuation: cursor(index, nextOffset) }
      : key
        ? { reviewToken: token }
        : { unavailable: 'No applied profile key; cannot reconcile.' }),
  };
  return { content: [{ type: 'text', text: JSON.stringify(page) }], details: page };
}

interface AssignmentItemResult {
  index: number;
  id: number;
  agent: string;
  ok: boolean;
  message: string;
}

async function assignmentBatch(
  manager: DelegationManager,
  assignments: readonly TaskAssignmentParams[],
  signal?: AbortSignal,
): Promise<AssignmentItemResult[]> {
  const result: AssignmentItemResult[] = [];
  let unexpected = false;
  for (const [index, assignment] of assignments.entries()) {
    try {
      const outcome = await manager.assign(assignment.id, {
        agent: assignment.agent,
        inlineAgent: assignment.inlineAgent,
        instructions: assignment.instructions,
        relevantFiles: assignment.relevantFiles,
        priorFindings: assignment.priorFindings,
        model: assignment.model,
        ...(assignment.context === 'fork' || assignment.context === 'fresh' ? { context: assignment.context } : {}),
        signal,
      });
      result.push({ index, id: assignment.id, agent: assignment.agent, ...outcome });
    } catch (error) {
      unexpected = true;
      result.push({ index, id: assignment.id, agent: assignment.agent, ok: false, message: String(error) });
    }
  }
  if (unexpected && !result.some((item) => item.ok)) throw new Error(formatAssignmentResults(result));
  return result;
}

/** One task action against the session store, shared by the `task` tool and the `tasks` code-mode namespace. */
export async function runTaskAction(
  store: TaskStore,
  manager: DelegationManager | undefined,
  maxTasks: number,
  rawParams: unknown,
  signal?: AbortSignal,
  onUpdate?: (result: PoHeadlessToolResult) => void,
  timeZone?: () => string | undefined,
  /** Who runs the action. Delegation needs the main agent; a subagent or read-only fork may never change the parent's tasks. */
  caller?: 'main' | 'child' | 'fork-readonly',
  profileKey?: () => string | undefined,
  /** Optional isolated pagination cache so read-only forks never mutate parent `store.activePages`. */
  activePages?: ActivePages,
): Promise<PoHeadlessToolResult> {
  signal?.throwIfAborted();
  if (!Check(TaskParamsSchema, rawParams)) {
    const [first] = Errors(TaskParamsSchema, rawParams);
    return failure(
      new TaskError({
        code: 'invalid_input',
        message: `Invalid task parameters${first ? `: ${first.instancePath || '/'} ${first.message}` : ''}.`,
      }),
    );
  }
  const params = rawParams as TaskParams;
  try {
    if (
      params.action === 'reviewStanding' ||
      params.action === 'active' ||
      params.action === 'list' ||
      params.action === 'search' ||
      params.action === 'get'
    ) {
      for (const key of Object.keys(params)) {
        if (!taskActionAcceptsField(params.action, key))
          throw new TaskError({ code: 'invalid_input', message: params.action + ' does not accept ' + key });
      }
      if (params.action === 'reviewStanding') return await reviewStanding(store, profileKey, params.continuation);
      if (params.action === 'active' || params.action === 'list') {
        // Lock-free: reads never wait on, or bump, a write.
        const path = store.storePath;
        const doc = await store.readFresh();
        if (path !== store.storePath) throw new Error('Board changed during ' + params.action + ' read.');
        const page = (activePages ?? store.activePages).page(doc.tasks, params.continuation, undefined, {
          action: params.action,
          limit: params.limit,
          ...(params.action === 'list'
            ? {
                status: params.status as TaskStatus | undefined,
                includeCompleted: params.includeCompleted,
                includeDeleted: params.includeDeleted,
                ready: params.ready,
              }
            : {}),
        });
        if (page.action === 'list')
          return buildListResult(
            page,
            doc.rev,
            params.status !== 'completed' &&
              params.status !== 'deleted' &&
              params.includeCompleted !== true &&
              params.includeDeleted !== true,
          );
        return { content: [{ type: 'text' as const, text: JSON.stringify(page) }], details: page };
      }
      if (params.action === 'search') return buildSearchResult(await store.search(params as TaskSearch, timeZone));
      return reducerAction(store, 'get', params as TaskMutationParams, maxTasks);
    }
    const delegating = params.action === 'assign' || params.action === 'cancel';
    if (delegating && !manager)
      throw new TaskError({ code: 'write_forbidden', message: 'Delegation is not available on this connection.' });
    // Remote MCP calls carry no caller, so only delegation insists on 'main'; reads stay open to subagents.
    if ((delegating && caller !== 'main') || caller === 'child' || caller === 'fork-readonly')
      throw new TaskError({ code: 'write_forbidden', message: MSG_MAIN_AGENT_ONLY });
    if (params.action === 'assign') {
      if (!params.assignments?.length)
        throw new TaskError({ code: 'invalid_input', message: 'assign requires a non-empty assignments[] array' });
      if (params.assignments.length > MAX_UPSERT_ITEMS)
        throw new TaskError({
          code: 'invalid_input',
          message: 'assign accepts at most ' + MAX_UPSERT_ITEMS + ' entries per call',
        });
      onUpdate?.(
        output(`Delegating ${params.assignments.length} task${params.assignments.length === 1 ? '' : 's'}...`),
      );
      const items = await assignmentBatch(manager!, params.assignments, signal);
      const assigned = items.filter((item) => item.ok).map((item) => item.id);
      const text = formatAssignmentResults(items);
      if (assigned.length === 0) throw new TaskError({ code: 'batch_rejected', message: text });
      return buildAssignmentResult(params as TaskMutationParams, store.snapshot, text, {
        assigned,
        failed: items.length - assigned.length,
      });
    }
    if (params.action === 'cancel') {
      if (params.id === undefined) throw new TaskError({ code: 'invalid_input', message: 'id required for cancel' });
      const outcome = await manager!.cancel(params.id);
      if (!outcome.ok)
        throw outcome.code
          ? new TaskError({ code: outcome.code, message: outcome.message })
          : new Error(outcome.message);
      return buildTextResult('cancel', params as TaskMutationParams, store.snapshot, outcome.message);
    }
    return reducerAction(
      store,
      params.action as ReducerAction,
      params as TaskMutationParams,
      maxTasks,
      timeZone,
      profileKey,
      signal,
    );
  } catch (error) {
    return failure(error);
  }
}

export const MSG_MAIN_AGENT_ONLY =
  'Only the main agent can change tasks. A subagent can read them with search, get or list; report back to the main agent instead.';
export function createHeadlessTaskTool(
  store: TaskStore,
  /** Absent on remote MCP connections, which track tasks but never delegate. */
  manager: DelegationManager | undefined,
  maxTasks: number,
  timeZone?: () => string | undefined,
  profileKey?: () => string | undefined,
): PoHeadlessTool<typeof TaskParamsSchema> {
  return {
    name: 'task',
    effect: 'session',
    label: 'Task',
    description:
      'List open work in frontier order with list (limit, continuation), page active work with active, search a local day, get by ID, reviewStanding for routine reconciliation, maintain a persistent task graph and delegate ready tasks to background agents.',
    parameters: TaskParamsSchema,
    promptSnippet: 'Track complex work persistently and delegate ready tasks',
    promptGuidelines: DEFAULT_PROMPT_GUIDELINES,
    executionMode: 'serial',
    async execute(_toolCallId, rawParams, signal, onUpdate, context) {
      const result = await runTaskAction(
        store,
        manager,
        maxTasks,
        rawParams,
        signal,
        onUpdate,
        timeZone,
        context?.caller,
        profileKey,
      );
      if (!forModel(context)) return result;
      const first = result.content[0];
      if (first?.type !== 'text') return result;
      const trimmed = trimToolText({ text: first.text, maxChars: 32_000, retain: 'head' });
      if (!trimmed.truncated) return result;
      return {
        ...result,
        content: [{ type: 'text', text: trimmed.text }, ...result.content.slice(1)],
        details:
          typeof result.details === 'object' && result.details !== null
            ? { ...(result.details as Record<string, unknown>), truncated: true }
            : { truncated: true },
      };
    },
  };
}
