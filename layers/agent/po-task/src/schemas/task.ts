export { COMMAND_NAME } from '../constants/task';
import { InlineAgentSchema } from '@agimon-ai/po-session/delegation';
import { RecordFromPattern, StringKey, type Static, Type } from 'typebox';

import type { TaskAction } from '../models/task';
import { MAX_BRIEF_FILES } from '../types/delegation';

export const TASK_ACTIONS = [
  'upsert',
  'list',
  'reviewStanding',
  'active',
  'search',
  'get',
  'delete',
  'clear',
  'assign',
  'cancel',
] as const;
export const TASK_STATUSES = ['pending', 'in_progress', 'completed', 'failed', 'deleted'] as const;
export const TASK_CONTEXTS = ['fresh', 'fork'] as const;

export const TOOL_NAME = 'task';
export const TOOL_LABEL = 'Task';

export const ERR_REQUIRES_INTERACTIVE = '/tasks requires interactive mode';
export const MSG_NO_TASKS = 'No tasks yet. Ask the agent to add some!';

/**
 * Which top-level fields each action accepts.
 *
 * The params object is flat and shared across every action, so the schema alone
 * cannot express "upsert has no top-level id". That gap matters: a call like
 * `{"action":"upsert","id":3,"tasks":[{"status":"completed"}]}` would otherwise
 * silently create a duplicate task, because the entry itself carries no id.
 */
export const TASK_ACTION_FIELDS = {
  upsert: ['action', 'tasks', 'reconcile'],
  reviewStanding: ['action', 'continuation'],
  list: ['action', 'status', 'includeCompleted', 'includeDeleted', 'ready', 'limit', 'continuation'],
  active: ['action', 'limit', 'continuation'],
  search: ['action', 'date', 'query', 'status', 'owner', 'ready', 'continuation'],
  get: ['action', 'id'],
  delete: ['action', 'id'],
  clear: ['action', 'force'],
  assign: ['action', 'assignments'],
  cancel: ['action', 'id'],
} as const satisfies Record<TaskAction, readonly string[]>;

export function taskActionAcceptsField(action: TaskAction, field: string): boolean {
  return (TASK_ACTION_FIELDS[action] as readonly string[]).includes(field);
}

/** Correction hint appended when a per-task field lands at the top level. */
export const MSG_UPSERT_FIELD_MISPLACED =
  'Per-task fields belong inside each tasks[] entry, not at the top level: {"action":"upsert","tasks":[{"id":3,"status":"completed"}]}.';

/**
 * A dependency target: an existing task id, or the `ref` of a task created
 * earlier in the same call.
 */
const DepTokenSchema = Type.Union([Type.Integer(), Type.String()]);

/**
 * One entry of an upsert. `additionalProperties: false` is load-bearing: pi
 * validates tool arguments against this schema before `execute` runs, so a
 * stray `{"action":"update"}` inside an entry is rejected at the boundary.
 */
export const TaskItemSchema = Type.Object(
  {
    id: Type.Optional(
      Type.Integer({
        description:
          'Existing task id to change. Omit to create. An unknown id fails only that entry; it never creates.',
      }),
    ),
    ref: Type.Optional(
      Type.String({
        description:
          'Temporary name for a task created by this entry, so a LATER entry in this array can list it in blockedBy. Must start with a letter; never stored.',
      }),
    ),
    subject: Type.Optional(
      Type.String({
        description: 'Short imperative subject. Required when the entry has no id; on an entry with an id it renames.',
      }),
    ),
    description: Type.Optional(
      Type.String({ description: 'Long-form detail; becomes the brief handed to the subagent on assign.' }),
    ),
    activeForm: Type.Optional(
      Type.String({ description: "Present-continuous label shown while in_progress (e.g. 'writing tests')" }),
    ),
    status: Type.Optional(
      Type.String({
        enum: [...TASK_STATUSES],
        description:
          'New entries default to pending and cannot start deleted; on an entry with an id the transition must be legal.',
      }),
    ),
    blockedBy: Type.Optional(
      Type.Array(DepTokenSchema, {
        description:
          'Dependencies for a NEW entry: task ids, or refs of tasks created EARLIER in this array. On an entry with an id use addBlockedBy / removeBlockedBy instead.',
      }),
    ),
    addBlockedBy: Type.Optional(
      Type.Array(DepTokenSchema, {
        description: 'Dependencies to add (ids or earlier refs). Additive; do not resend the full array.',
      }),
    ),
    removeBlockedBy: Type.Optional(
      Type.Array(DepTokenSchema, {
        description: 'Dependencies to remove. Additive; do not resend the full array.',
      }),
    ),
    owner: Type.Optional(Type.String({ description: 'Owner label; assign sets it to the subagent name.' })),
    metadata: Type.Optional(
      Object.assign(RecordFromPattern(StringKey, Type.Unknown()), {
        description: 'Merged into the task; a null value deletes that key.',
      }),
    ),
    timebox: Type.Optional(
      Type.Union(
        [
          Type.String({ maxLength: 40 }),
          Type.Object(
            {
              window: Type.String({ maxLength: 40 }),
              shift: Type.Optional(Type.String({ maxLength: 8 })),
              target: Type.Optional(Type.Integer({ minimum: 1, maximum: 24 })),
            },
            { additionalProperties: false },
          ),
          Type.Null(),
        ],
        {
          description:
            'Time the task should take. A string is the window: a duration (30m, 2h, 1d, 1w), an ISO datetime with offset, a local date YYYY-MM-DD, or a local time HH:MM. When it ends the box rolls by shift (default: the duration, 1d for dates and HH:MM, 2h for ISO) and counts up. Object form adds shift and target: target (1 to 24) makes standing work that owes that many runs per window, records a run on in_progress then completed, returns to pending and survives clear. Set target when creating: a one-off task cannot gain one later, though a standing task may change it. null on update clears it (not on standing work).',
        },
      ),
    ),
    evidence: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 512 }), {
        minItems: 1,
        maxItems: 32,
        description: 'Execution record IDs for this protected run, required for completion.',
      }),
    ),
    note: Type.Optional(
      Type.String({
        maxLength: 240,
        description: 'Optional bounded note (max 240 chars) recorded when completing a standing run.',
      }),
    ),
    reportedRef: Type.Optional(
      Type.String({
        maxLength: 240,
        description:
          'Optional bounded self-reported reference (e.g. URL or id, max 240 chars) recorded when completing a standing run.',
      }),
    ),
  },
  { additionalProperties: false },
);

/** One task-to-agent handoff in a native assignment batch. */
export const TaskAssignmentSchema = Type.Object(
  {
    id: Type.Integer({ description: 'Pending, unblocked task id to delegate' }),
    agent: Type.String({ description: 'Exact discovered subagent name' }),
    inlineAgent: Type.Optional(InlineAgentSchema),
    instructions: Type.Optional(Type.String({ description: 'Extra instructions appended to this delegated brief' })),
    relevantFiles: Type.Optional(
      Type.Array(Type.String(), {
        description: `Files already read or located, relative to the working directory; at most ${MAX_BRIEF_FILES} are used.`,
      }),
    ),
    priorFindings: Type.Optional(
      Type.String({ description: 'Established facts this child should consume rather than re-derive' }),
    ),
    model: Type.Optional(Type.String({ description: 'Model override for this delegated run' })),
    context: Type.Optional(
      Type.String({
        enum: [...TASK_CONTEXTS],
        description: "Starting context for this child: 'fresh' or 'fork'",
      }),
    ),
  },
  { additionalProperties: false },
);

/**
 * Tool parameters. Every `description` doubles as LLM-facing prompt copy, so
 * wording changes here change model behaviour.
 */
export const TaskParamsSchema = Type.Object(
  {
    action: Type.String({ enum: [...TASK_ACTIONS] }),
    tasks: Type.Optional(
      Type.Array(TaskItemSchema, {
        minItems: 0,
        description:
          'upsert only. An entry with an id changes that task, an entry without an id creates one. Entries apply in array order, so a later entry can depend on an earlier one by ref. May be empty only when reconcile is provided.',
      }),
    ),
    reconcile: Type.Optional(
      Type.Object(
        {
          sufficient: Type.Boolean({
            description: 'True when the standing tasks on the list sufficiently cover the applied profile playbook.',
          }),
          reviewToken: Type.String({
            minLength: 1,
            description:
              'Required token from the final reviewStanding page, the sole source of reviewToken, bound to standing definitions and the applied profile.',
          }),
        },
        { additionalProperties: false },
      ),
    ),
    assignments: Type.Optional(
      Type.Array(TaskAssignmentSchema, {
        minItems: 1,
        description: 'Required for assign, one entry per task, including when there is only one.',
      }),
    ),
    id: Type.Optional(
      Type.Integer({
        description:
          'Task id, for get, delete and cancel. Not accepted by upsert or assign: those carry ids inside tasks[] and assignments[] entries.',
      }),
    ),
    date: Type.Optional(
      Type.String({ description: 'search: local YYYY-MM-DD of last update, default today (UTC if zone unknown).' }),
    ),
    query: Type.Optional(Type.String({ description: 'search: case-insensitive text in subject or description.' })),
    owner: Type.Optional(Type.String({ description: 'search: exact owner.' })),
    ready: Type.Optional(
      Type.Boolean({
        description: 'list and search: pending without unresolved blockers anywhere on the board.',
      }),
    ),
    continuation: Type.Optional(
      Type.String({
        description:
          'list and active: fetch the next page with the same filters and limit. reviewStanding: fetch the next definition page. search: continue with the same filters. Omit to refresh newer rows.',
      }),
    ),
    status: Type.Optional(
      Type.String({
        enum: [...TASK_STATUSES],
        description: 'list and search: return just the tasks in this status. To SET a status, upsert the task by id.',
      }),
    ),
    includeCompleted: Type.Optional(
      Type.Boolean({
        description: 'list only: also page completed tasks, newest first, after open work. Default false.',
      }),
    ),
    limit: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 50,
        description: 'list and active: rows per page. Default 15 for list, 10 for active.',
      }),
    ),
    includeDeleted: Type.Optional(
      Type.Boolean({ description: 'list only: also return deleted tombstones. Default false.' }),
    ),
    force: Type.Optional(
      Type.Boolean({
        description:
          'clear only: also drop unfinished tasks (pending, in_progress, failed). Without it, clear refuses while any remain.',
      }),
    ),
  },
  { additionalProperties: false },
);

/** Remote MCP connections track tasks only; delegation stays with the local agent. */
export const REMOTE_TASK_ACTIONS = [
  'upsert',
  'list',
  'reviewStanding',
  'active',
  'search',
  'get',
  'delete',
  'clear',
] as const;
const { assignments: _assignments, ...remoteTaskProperties } = TaskParamsSchema.properties;
export const RemoteTaskParamsSchema = Type.Object(
  {
    ...remoteTaskProperties,
    action: Type.String({ enum: [...REMOTE_TASK_ACTIONS] }),
  },
  { additionalProperties: false },
);

export type TaskItemParams = Static<typeof TaskItemSchema>;
export type TaskAssignmentParams = Static<typeof TaskAssignmentSchema>;
export type TaskParams = Static<typeof TaskParamsSchema>;
