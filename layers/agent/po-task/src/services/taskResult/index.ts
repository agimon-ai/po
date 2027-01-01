import {
  type AssignmentSummary,
  type Task,
  type TaskAction,
  type TaskDetails,
  type TaskDocument,
  type TaskMutationParams,
  type UpsertItemOutcome,
  wrapUpAt,
} from '../../models/task';
import { deriveBlocks, isTaskListComplete } from '../../models/taskGraph';
import type { TaskSearchPage } from '../../models/taskSearch';
import { isStanding, runsInWindow, taskFocusRank, timeboxWindow } from '../../models/timebox';
import type { ActivePage } from '../contextContribution';
import { MAX_UPSERT_ITEMS, type Op } from '../reducer';

const MAX_DETAIL_IDS = 10;
const MAX_LIST_BYTES = 12000;

function brief(text: string, limit = 160): string {
  // safety-cap: bound UI tool card summary fields
  return text.length <= limit ? text : text.slice(0, limit - 1) + '…';
}

function dependencyIds(ids: readonly number[], separator = ', '): string {
  const shown = ids
    .slice(0, MAX_DETAIL_IDS)
    .map((id) => '#' + id)
    .join(separator);
  return ids.length > MAX_DETAIL_IDS ? shown + ' (+' + (ids.length - MAX_DETAIL_IDS) + ' more)' : shown;
}

/** Tool cards need status and subject, not instructions, run history or a duplicate board. */
function cardTask(task: Task): Task {
  return {
    id: task.id,
    status: task.status,
    subject: brief(task.subject),
    ...(task.activeForm ? { activeForm: brief(task.activeForm) } : {}),
    ...(task.blockedBy?.length ? { blockedBy: task.blockedBy.slice(0, MAX_DETAIL_IDS) } : {}),
  };
}

function touched(document: TaskDocument, ids: readonly number[]): Task[] {
  const wanted = new Set(ids);
  return document.tasks.filter((task) => wanted.has(task.id)).map(cardTask);
}

/** Recorded call arguments never echo a brief, opaque metadata or an assignment prompt. */
export function cardParams(params: TaskMutationParams): Record<string, unknown> {
  return {
    action: params['action'],
    id: params.id,
    status: params.status,
    includeDeleted: params.includeDeleted,
    force: params.force,
    ...(params.tasks
      ? {
          tasks: params.tasks
            .slice(0, MAX_UPSERT_ITEMS)
            .map(({ id, subject, status }) => ({ id, subject: subject && brief(subject), status })),
        }
      : {}),
    ...(params.assignments
      ? {
          assignments: params.assignments
            .slice(0, MAX_UPSERT_ITEMS)
            .map(({ id, agent }) => ({ id, agent: brief(agent) })),
        }
      : {}),
  };
}

export const MSG_ALL_COMPLETE_CLEAR =
  'All tasks are completed. Review the full task list once more, then clear the task list. Standing tasks stay on the list.';

/**
 * `timebox 2h, shift 1h` or `standing 3 per 1d, 41 runs, last 2026-11-24T08:00:00.000Z`, read from
 * stored fields alone, so it needs no clock. A standing run in progress adds its start and wrap-up time.
 * Undefined for a task without a timebox.
 */
export function formatTimeboxSummary(task: Task, now: number = Date.now()): string | undefined {
  const box = task.timebox;
  if (!box) return undefined;
  const shift = box.shift ? `, shift ${box.shift}` : '';
  if (!isStanding(task)) return `timebox ${box.window}${shift}`;
  const window = timeboxWindow(box, now);
  const done = runsInWindow(task, window.counter);
  const target = box.target ?? 1;
  const remaining = Math.max(0, target - done);
  const progress = `${done}/${target} this window${remaining > 0 ? `, ${remaining} left` : ', done'}`;
  const history = task.runs
    ? // safety-cap: bound timebox lastNote preview
      `, ${task.runs.total} total, last ${task.runs.lastDoneAt}${task.runs.lastNote ? ` (${task.runs.lastNote.slice(0, 60)})` : ''}`
    : ', no runs yet';
  const wrapAt = wrapUpAt(task);
  const run =
    wrapAt === undefined ? '' : `, running since ${task.startedAt}, wrap up by ${new Date(wrapAt).toISOString()}`;
  const focus = taskFocusRank(task, now) !== undefined ? ', focused today' : '';
  return `standing ${target} per ${box.window}${shift}, ${progress}${history}${run}${focus}`;
}

/**
 * Steering for a mixed batch. Unlike a batch of spawned subagents, a failed
 * entry here had no side effect at all, so retrying the failures is the safe
 * move and the model must be told so or it will do nothing. The hazard is the
 * other half: resending an applied create would make a second task.
 */
export const MSG_UPSERT_PARTIAL =
  'The applied entries are committed. Resend only the failed entries, corrected: a failed entry changed nothing, so a corrected retry is safe. Do not resend an entry that already applied: an entry without an id creates a second task.';

export const MSG_UPSERT_NONE_APPLIED = 'No task changed, so the whole call can be resent once corrected.';

export const MSG_ASSIGN_PARTIAL =
  'Successful assignments are already running. Retry only the failed entries after correcting their task state or arguments; do not resend successful entries.';

export interface AssignmentItemResult {
  index: number;
  id: number;
  agent: string;
  ok: boolean;
  message: string;
}

/** LLM-facing report for a native assignment batch. */
export function formatAssignmentResults(items: readonly AssignmentItemResult[]): string {
  if (items.length === 1) return brief(items[0].message, 1024);

  const succeeded = items.filter((item) => item.ok).length;
  const failed = items.length - succeeded;
  const lines = [
    `Assigned ${succeeded}/${items.length} tasks${failed > 0 ? `; ${failed} failed` : ''}.`,
    ...items.map((item) =>
      item.ok
        ? `- [${item.index}] Delegated #${item.id} to ${brief(item.agent)}`
        : `- [${item.index}] Failed #${item.id} → ${brief(item.agent)}: ${brief(item.message)}`,
    ),
  ];

  if (failed > 0 && succeeded > 0) lines.push('', MSG_ASSIGN_PARTIAL);
  if (failed === 0) {
    lines.push(
      '',
      'All assignments are running independently in the background. Continue non-overlapping work, or end your turn.',
    );
  }
  return lines.join('\n');
}

/** `[status] #id subject (activeForm) [agent] (timebox ...) ⛓ #dep`, the `list` line format. */
function formatListLine(task: Task): string {
  const block = task.blockedBy?.length ? ` ⛓ ${dependencyIds(task.blockedBy, ',')}` : '';
  const form = task.status === 'in_progress' && task.activeForm ? ` (${task.activeForm})` : '';
  const delegated = task.delegation && task.delegation.state !== 'cancelled' ? ` [${task.delegation.agent}]` : '';
  const summary = formatTimeboxSummary(task);
  const timebox = summary ? ` (${summary})` : '';
  return `[${task.status}] #${task.id} ${task.subject}${form}${delegated}${timebox}${block}`;
}

function formatDelegationLines(task: Task): string[] {
  const delegation = task.delegation;
  if (!delegation) return [];

  const lines = [`  delegated to: ${delegation.agent} (${delegation.state})`];
  if (delegation.model) lines.push(`  model: ${delegation.model}`);
  if (delegation.runId) lines.push(`  run: ${delegation.runId}`);
  if (delegation.result?.sessionFile) lines.push(`  session file: ${delegation.result.sessionFile}`);
  if (delegation.result?.error) lines.push(`  error: ${delegation.result.error}`);
  if (delegation.result?.outputPath) lines.push(`  output file: ${delegation.result.outputPath}`);
  if (delegation.result?.output) lines.push(`  output: ${delegation.result.output}`);
  return lines;
}

function formatGetLines(task: Task, document: TaskDocument): string {
  const blocks = deriveBlocks(document.tasks).get(task.id) ?? [];
  const lines = [`#${task.id} [${task.status}] ${task.subject}`];
  if (task.description) lines.push(`  description: ${task.description}`);
  if (task.activeForm) lines.push(`  activeForm: ${task.activeForm}`);
  if (task.blockedBy?.length) lines.push(`  blockedBy: ${dependencyIds(task.blockedBy, ', ')}`);
  if (blocks.length) lines.push(`  blocks: ${dependencyIds(blocks, ', ')}`);
  if (task.owner) lines.push(`  owner: ${task.owner}`);
  const summary = formatTimeboxSummary(task);
  if (summary) lines.push(`  ${summary}`);
  lines.push(...formatDelegationLines(task));
  return lines.join('\n');
}

const CLEANUP_INTERVAL = 20;

function cleanupCheckpoint(items: UpsertItemOutcome[], document: TaskDocument): string | undefined {
  // Compare the batch boundaries, including tasks reopened or deleted in the same call.
  let delta = 0;
  for (const item of items) {
    if (item.kind === 'created' && item.status === 'completed') delta++;
    if (item.kind === 'updated') {
      if (item.fromStatus === 'completed') delta--;
      if (item.toStatus === 'completed') delta++;
    }
  }
  if (delta <= 0) return;
  const completed = document.tasks.filter((task) => task.status === 'completed').length;
  if (Math.floor(completed / CLEANUP_INTERVAL) <= Math.floor((completed - delta) / CLEANUP_INTERVAL)) return;
  return `Task cleanup checkpoint: ${completed} completed tasks. Preserve important outcomes and unfinished work. Review and remove only completed tasks you no longer need.`;
}

/** One entry's outcome. Batch lines prefix this with `- [n] `. */
function formatUpsertItem(item: UpsertItemOutcome): string {
  switch (item.kind) {
    case 'created': {
      const ref = item.ref ? ` (ref "${item.ref}")` : '';
      const deps = item.blockedBy?.length ? `; blocked by ${dependencyIds(item.blockedBy, ', ')}` : '';
      return `Created #${item.id}${ref}: ${brief(item.subject)} (${item.status})${deps}`;
    }
    case 'updated': {
      if (item.timeboxRun) return `Recorded a run of standing task #${item.id} (back to pending)`;
      const transition = item.fromStatus === item.toStatus ? '' : ` (${item.fromStatus} -> ${item.toStatus})`;
      return `Updated #${item.id}${transition}`;
    }
    case 'unchanged':
      return `No change: #${item.id} already matches the requested values (status: ${item.status})`;
    case 'failed':
      return `Failed${item.id === undefined ? '' : ` #${item.id}`}: ${brief(item.message)}`;
  }
}

/**
 * The thrown message when an upsert applied nothing. Kept separate from
 * `formatContent` because the caller wraps it in the actionable Options block
 * rather than returning it as a successful result.
 */
export function formatUpsertFailureText(op: Extract<Op, { kind: 'upsert' }>): string {
  if (op.items.length === 1) return op.items[0].kind === 'failed' ? op.items[0].message : 'no entry was applied';
  return [
    'no entry was applied.',
    ...op.items.map((item) => `- [${item.index}] ${formatUpsertItem(item)}`),
    MSG_UPSERT_NONE_APPLIED,
  ].join('\n');
}

/**
 * Pure formatter: `(op, document) -> string`. The switch is closed over `Op`,
 * so a new reducer variant fails to compile until it is handled here.
 */
export function formatContent(op: Op, document: TaskDocument): string {
  switch (op.kind) {
    case 'upsert': {
      // A batch of one is the common case and must not read like a bulk
      // report, so it keeps the exact single-line shape it has always had.
      const lines =
        op.items.length === 0 && op.reconciled
          ? ['Reconciled routines.']
          : op.items.length === 1
            ? [formatUpsertItem(op.items[0])]
            : [
                `Upsert applied ${op.applied}/${op.items.length} entries${op.failed > 0 ? `; ${op.failed} failed` : ''}.`,
                ...op.items.map((item) => `- [${item.index}] ${formatUpsertItem(item)}`),
                ...(op.failed > 0 ? ['', MSG_UPSERT_PARTIAL] : []),
              ];
      // Once, last, and only when something other than a standing run landed:
      // emitting it per entry would repeat it for every completion in a batch,
      // and a standing run would repeat it on every run once one-off work is done.
      const landed = op.items.some((item) => item.kind === 'created' || (item.kind === 'updated' && !item.timeboxRun));
      if (landed) {
        const reminder = isTaskListComplete(document.tasks)
          ? MSG_ALL_COMPLETE_CLEAR
          : cleanupCheckpoint(op.items, document);
        if (reminder) lines.push(reminder);
      }
      return lines.join('\n');
    }
    case 'delete':
      return `Deleted #${op.id}: ${brief(op.subject)}`;
    case 'clear':
      return op.kept
        ? `Closed task list (cleared ${op.count} tasks; kept ${op.kept} standing ${op.kept === 1 ? 'task' : 'tasks'})`
        : `Closed task list (cleared ${op.count} tasks)`;
    case 'list': {
      let view = document.tasks;
      if (!op.includeDeleted) view = view.filter((task) => task.status !== 'deleted');
      if (op.statusFilter) view = view.filter((task) => task.status === op.statusFilter);
      return view.length === 0 ? 'No tasks' : view.map(formatListLine).join('\n');
    }
    case 'get':
      return formatGetLines(op.task, document);
    case 'error':
      return `Error: ${op.message}`;
  }
}

type ListPage = Extract<ActivePage, { action: 'list' }>;

/** `[ready]`, `[next]` or `[blocked by #41]`, so the model sees the frontier without a second read. */
function listRowLine(row: ListPage['tasks'][number]): string {
  const form = row.status === 'in_progress' && row.activeForm ? ` (${row.activeForm})` : '';
  const agent = row.delegation && row.delegation.state !== 'cancelled' ? ` [${row.delegation.agent}]` : '';
  const timebox = row.timebox ? ` (${row.timebox})` : '';
  const tag = row.ready
    ? ' [ready]'
    : row.next
      ? ' [next]'
      : row.blockedBy?.length
        ? ` [blocked by ${dependencyIds(row.blockedBy, ', ')}${row.moreBlockers ? ` (+${row.moreBlockers} more)` : ''}]`
        : '';
  const unblocks = row.unblocksCount ? ` (unblocks ${row.unblocksCount})` : '';
  return `[${row.status}] #${row.id} ${row.subject}${form}${agent}${timebox}${tag}${unblocks}`;
}

/**
 * `task({ action: 'list' })`: one frontier-ordered page. Bytes are capped, but a capped page says so and
 * keeps its continuation, so open work is never silently dropped.
 */
export function buildListResult(page: ListPage, rev: number, open: boolean) {
  const first = (page.page - 1) * page.limit + 1;
  const scope = open ? ' open' : '';
  const encoder = new TextEncoder();
  const lines: string[] = [];
  let bytes = 0;
  let cut = 0;
  for (const row of page.tasks) {
    const line = listRowLine(row);
    bytes += encoder.encode(line).length + 1;
    if (bytes > MAX_LIST_BYTES) {
      cut = page.tasks.length - lines.length;
      break;
    }
    lines.push(line);
  }
  const hidden = page.completedHidden
    ? ` (${page.completedHidden} completed hidden; pass includeCompleted:true to view)`
    : '';
  const header = page.total
    ? `Showing ${first}-${first + page.tasks.length - 1} of ${page.total}${scope}${hidden}`
    : `No${scope} tasks${hidden}`;
  const text = [
    header,
    ...lines,
    ...(cut ? [`${cut} rows on this page exceed the size cap; pass a smaller limit to see them.`] : []),
    ...(page.continuation ? [`Next: continuation "${page.continuation}"`] : []),
    ...(page.refreshed ? ['The continuation was stale or its filters changed, so this is page 1 again.'] : []),
  ].join('\n');
  return { content: [{ type: 'text' as const, text }], details: { ...page, rev } };
}

/** Search pages already contain a compact projection. Never attach the unfiltered board. */
export function buildSearchResult(page: TaskSearchPage) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(page) }], details: page };
}

export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  details: TaskDetails & { total?: number; omitted?: number };
}

/** Build the LLM-facing envelope. `details` contains only the rows the card uses. */
export function buildToolResult(
  action: TaskAction,
  params: TaskMutationParams,
  document: TaskDocument,
  op: Op,
): ToolResult {
  if (op.kind === 'list') {
    const tasks: Task[] = [];
    const lines: string[] = [];
    const encoder = new TextEncoder();
    let bytes = 0;
    let total = 0;
    for (const task of document.tasks) {
      if ((!op.includeDeleted && task.status === 'deleted') || (op.statusFilter && op.statusFilter !== task.status))
        continue;
      total++;
      if (bytes > MAX_LIST_BYTES) continue;
      const line = formatListLine(task);
      bytes += encoder.encode(line).length + 1;
      if (bytes > MAX_LIST_BYTES) continue;
      lines.push(line);
      tasks.push(cardTask(task));
    }
    if (!total) lines.push('No tasks');
    const omitted = total - tasks.length;
    if (omitted)
      lines.push(
        omitted +
          ' more not shown. Use active or search for pages, get for a task, reviewStanding for routine coverage.',
      );
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      details: {
        action,
        params: cardParams(params),
        tasks,
        rev: document.rev,
        nextId: document.nextId,
        total,
        omitted,
      },
    };
  }
  const text = formatContent(op, document);
  const rejected = op.kind === 'upsert' && !op.applied && op.failed > 0;
  const applied = op.kind === 'upsert' ? op.items.flatMap((item) => (item.kind === 'failed' ? [] : [item.id])) : [];
  return {
    ...(rejected ? { isError: true } : {}),
    content: [{ type: 'text', text }],
    details: {
      ...(rejected ? { code: 'batch_rejected' } : {}),
      action,
      params: cardParams(params),
      tasks: op.kind === 'get' ? [op.task] : touched(document, op.kind === 'delete' ? [op.id] : applied),
      nextId: document.nextId,
      rev: document.rev,

      ...(op.kind === 'error' ? { error: op.message } : {}),
      // Deliberately no `error` on a partial success: renderResult treats
      // `details.error` as total failure and would hide the rows for the
      // entries that did land.
      ...(op.kind === 'upsert'
        ? {
            upsert: {
              applied,
              failed: op.failed,
            },
          }
        : {}),
      ...(op.kind === 'clear' ? { clear: { count: op.count, kept: op.kept ?? 0 } } : {}),
    },
  };
}

/** Envelope for a native assignment batch, including ids used by the consolidated TUI result. */
export function buildAssignmentResult(
  params: TaskMutationParams,
  document: TaskDocument,
  text: string,
  assignment: AssignmentSummary,
): ToolResult {
  return {
    content: [{ type: 'text', text }],
    details: {
      action: 'assign',
      params: cardParams(params),
      tasks: touched(document, assignment.assigned),
      nextId: document.nextId,
      rev: document.rev,
      assignment,
    },
  };
}

/** Envelope for delegation actions, which do not flow through the reducer. */
export function buildTextResult(
  action: TaskAction,
  params: TaskMutationParams,
  document: TaskDocument,
  text: string,
  error?: string,
): ToolResult {
  return {
    content: [{ type: 'text', text: error ? `Error: ${error}` : text }],
    details: {
      action,
      params: cardParams(params),
      tasks: touched(document, params.id === undefined ? [] : [params.id]),
      nextId: document.nextId,
      rev: document.rev,
      ...(error ? { error } : {}),
    },
  };
}
