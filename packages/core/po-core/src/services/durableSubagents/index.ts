import type { Conversation, ConversationId, EntryId, Harness, JsonObject } from '@agimon-ai/po-agent';
import type { Context } from '@agimon-ai/po-contract/context';

import { SubagentsDoc, type StoredSubagent } from './docs';
import { SubagentAnchorTask } from './tasks';

export { SubagentsDoc, type StoredSubagent } from './docs';
export { SubagentsExtension } from './extension';

export interface SubagentLaunch {
  readonly runId: string;
  readonly request: JsonObject;
  /** Start from the parent's history through this entry instead of a fresh copy of its agent. */
  readonly forkAt?: EntryId;
}

/**
 * Creates one run's child conversation, owned by a background anchor of `parent`, and records the run, in one
 * commit. A fresh child starts as a copy of the parent's agent; a fork also keeps its history through `forkAt`.
 */
export async function createSubagentConversation(
  harness: Harness,
  parent: Conversation,
  launch: SubagentLaunch,
  context: Context,
): Promise<{ conversation: Conversation; stored: StoredSubagent }> {
  const { id, stored } = await parent.commit(async (tx) => {
    const anchor = await tx.createTask(SubagentAnchorTask, null, {
      ownership: { kind: 'conversation' },
      background: true,
    });
    const ownership = { kind: 'task', taskId: anchor } as const;
    const child =
      launch.forkAt === undefined
        ? await tx.createConversation({ ownership })
        : await tx.forkConversation(parent.id, launch.forkAt, { ownership });
    const runs = (await tx.doc(SubagentsDoc)).runs;
    if (Object.hasOwn(runs, launch.runId)) throw new Error(`Child run '${launch.runId}' already exists.`);
    const record: StoredSubagent = {
      conversationId: child.id,
      anchorTaskId: anchor,
      // One task input per anchor, so a retried admission never posts it twice.
      inputRequestId: `subagent:${anchor}:1`,
      request: launch.request,
      reported: false,
    };
    runs[launch.runId] = record;
    return { id: child.id, stored: record };
  }, context);
  const conversation = await harness.conversation(id, context);
  if (!conversation) throw new Error(`Child conversation ${id} is unavailable.`);
  return { conversation, stored };
}

export async function readSubagents(
  harness: Harness,
  context: Context,
): Promise<Readonly<Record<string, StoredSubagent>>> {
  return (await harness.snapshot(SubagentsDoc, context))?.runs ?? {};
}

/** The saved rail cannot infer liveness from an unreported launch. Never pass through launch inputs. */
export async function readChildRunSummaries(session: import('@agimon-ai/po-agent').Session, context: Context) {
  const runs = (await session.snapshot(SubagentsDoc, context))?.runs ?? {};
  return Object.entries(runs)
    .filter(([runId, run]) => {
      const meta = run.request?.meta;
      return (
        run.purpose !== 'background-review' &&
        !(isJsonObject(meta) && meta.purpose === 'background-review') &&
        /^[a-zA-Z0-9_.:-]{1,128}$/u.test(runId)
      );
    })
    .slice(-10)
    .reverse()
    .map(([runId, run]) => {
      const agent = run.agent ?? run.request?.agent;
      const state = run.reported ? run.state : undefined;
      return {
        runId,
        ...(typeof agent === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/u.test(agent) ? { agent } : {}),
        ...(state === 'completed' || state === 'failed' || state === 'stopped' ? { state } : {}),
      };
    });
}

// ponytail: past this many reported runs the oldest records go and only their child conversation IDs stay, so a
// long session's doc stays small while its usage still leaves those children out. Upgrade: a doc family per run.
const MAX_REPORTED_RUNS = 256;
// ponytail: only the newest reported runs keep the request a resume needs; a system prompt can be large, so older
// runs drop it and can no longer resume. Upgrade: store requests in their own doc family and drop on retirement.
const MAX_RESUMABLE_RUNS = 8;

/**
 * Marks a run reported, keeping its agent, task and outcome. Its request stays while it is among the newest reported
 * runs, so it can still resume. Returns the run's child conversation, or nothing when the run was already reported or
 * is unknown.
 */
export async function markSubagentReported(
  harness: Harness,
  runId: string,
  context: Context,
  outcome?: { readonly state: NonNullable<StoredSubagent['state']> },
  maxReported = MAX_REPORTED_RUNS,
): Promise<ConversationId | undefined> {
  return harness.commit(async (tx) => {
    const doc = await tx.doc(SubagentsDoc);
    const run = doc.runs[runId];
    if (!run || run.reported) return undefined;
    run.reported = true;
    if (typeof run.request?.agent === 'string') run.agent = run.request.agent;
    if (typeof run.request?.task === 'string') run.task = run.request.task;
    if (outcome) run.state = outcome.state;
    // A silent internal run (a lint review) is never resumed, so it gives up its request and its resume slot at once.
    // Awaited inline runs are also delivered silently but stay resumable.
    const meta = run.request?.meta;
    if (isJsonObject(meta) && meta.purpose === 'background-review') run.purpose = meta.purpose;
    if (isJsonObject(meta) && meta.delivery === 'silent' && meta.awaited !== true) run.request = null;
    // Object keys keep insertion order, so the first reported runs are the oldest.
    const reported = Object.entries(doc.runs).filter(([, stored]) => stored.reported);
    const resumable = reported.filter(([, stored]) => stored.request);
    for (const [, stored] of resumable.slice(0, Math.max(0, resumable.length - MAX_RESUMABLE_RUNS)))
      stored.request = null;
    const dropped = reported.slice(0, Math.max(0, reported.length - maxReported));
    if (dropped.length > 0) {
      doc.retired = [...(doc.retired ?? []), ...dropped.map(([, stored]) => stored.conversationId)];
      for (const [id] of dropped) delete doc.runs[id];
    }
    return run.conversationId as ConversationId;
  }, context);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reopens a reported run for its next input: stores the new request, a fresh input request ID and unreported state,
 * so the run re-attaches after a restart like any other. Moved to the end of the doc, it counts as the newest run.
 */
export async function reopenSubagent(
  harness: Harness,
  runId: string,
  request: JsonObject,
  context: Context,
): Promise<StoredSubagent> {
  return harness.commit(async (tx) => {
    const doc = await tx.doc(SubagentsDoc);
    const run = doc.runs[runId];
    if (!run) throw new Error(`Child run '${runId}' has no saved conversation to resume.`);
    if (!run.reported) throw new Error(`Child run '${runId}' is still active; steer it instead.`);
    const input = Number(run.inputRequestId.split(':').at(-1));
    const record: StoredSubagent = {
      conversationId: run.conversationId,
      anchorTaskId: run.anchorTaskId,
      inputRequestId: `subagent:${run.anchorTaskId}:${Number.isSafeInteger(input) ? input + 1 : 2}`,
      request,
      reported: false,
    };
    delete doc.runs[runId];
    doc.runs[runId] = record;
    return { ...record };
  }, context);
}

/**
 * Stops a run nothing could re-attach, before the Harness resumes: its child would otherwise run on without a
 * launcher. Only marks its live tasks and withdraws its queued inputs, so scheduling stays paused, then reports it
 * failed. Returns its child conversation, or nothing for an unknown or reported run.
 */
export async function abandonSubagent(
  harness: Harness,
  runId: string,
  context: Context,
): Promise<ConversationId | undefined> {
  const run = (await readSubagents(harness, context))[runId];
  if (!run || run.reported) return undefined;
  const { tasks, submissions } = await harness.inspect(context);
  for (const submission of submissions)
    if (submission.conversationId === run.conversationId && submission.status === 'queued')
      await harness.abortSubmission(submission.id, context, submission.conversationId);
  for (const task of tasks)
    if (task.record.conversationId === run.conversationId) await harness.abortTask(task.record.id, context);
  return markSubagentReported(harness, runId, context, { state: 'failed' });
}

/** Child conversations of this session; their launcher reports what they spend, not the parent. */
export async function subagentConversations(harness: Harness, context: Context): Promise<ConversationId[]> {
  const doc = await harness.snapshot(SubagentsDoc, context);
  return [...Object.values(doc?.runs ?? {}).map((run) => run.conversationId), ...(doc?.retired ?? [])].map(
    (id) => id as ConversationId,
  );
}
