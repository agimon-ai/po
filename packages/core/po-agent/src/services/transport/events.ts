import type { Op } from '@agimon-ai/po-contract/delta';
import type { JsonValue } from '@agimon-ai/po-contract/json';
import type { AssistantMessage, Message } from '@earendil-works/pi-ai';

import type { InboxState } from '../harness/inbox';
import type { LiveState, NestedToolSlot, ToolSlot } from '../harness/live';
import type { ConversationView } from '../harness/view';
import type { SubmissionId, TaskId } from '../session/types';

export type ViewEntry = ConversationView['entries'][number];
type ContentBlock = AssistantMessage['content'][number];
type ToolCallOf = {
  toolCallId: string;
  toolName: string;
  taskId?: TaskId;
  parentToolCallId?: string;
  parentTaskId?: TaskId;
};
type ToolOutputChange = { set: string } | { trimStart?: number; append?: string };

/** One change to the in-flight assistant message. */
export type MessageChange =
  | { type: 'message'; message: AssistantMessage }
  | { type: 'text_start' | 'thinking_start' | 'toolcall_start' | 'block'; contentIndex: number; block: ContentBlock }
  | { type: 'text_delta' | 'thinking_delta'; contentIndex: number; delta: string }
  | { type: 'toolcall_delta'; contentIndex: number; path: (string | number)[]; delta: string };

/** What one commit changed in a conversation, as the agent events pi-durable 1.4 published. */
export type AgentEvent =
  | { type: 'run_start' | 'run_end'; inputs: SubmissionId[]; runId?: string }
  | { type: 'turn_start' | 'turn_end' }
  | { type: 'message_start'; message: Message }
  | { type: 'message_update'; changes: MessageChange[] }
  | { type: 'message_end' | 'entry_appended'; entry: ViewEntry; turnId?: string }
  | (ToolCallOf & { type: 'tool_execution_start'; args: Record<string, JsonValue> })
  | (ToolCallOf & {
      type: 'tool_execution_update';
      output?: ToolOutputChange;
      details?: JsonValue | null;
      diagnostics?: unknown[];
    })
  | (ToolCallOf & { type: 'tool_execution_end'; entry?: ViewEntry })
  | { type: 'compaction_start'; taskId: TaskId; reason: CompactionTrigger; blocking: boolean }
  | { type: 'compaction_end'; taskId: TaskId; reason: CompactionTrigger; error?: string }
  | { type: 'inbox_update'; items: { id: SubmissionId; mode: string }[] };

type CompactionTrigger = NonNullable<LiveState['compactions']>[number]['trigger'];

const PARTIAL_PATH = ['docs', 'pi.live', 'generation', 'message'];

export function live(view: ConversationView): LiveState {
  return (view.docs['pi.live'] ?? {}) as LiveState;
}

export function queued(view: ConversationView) {
  const inbox = view.docs['pi.inbox'] as InboxState | undefined;
  return (inbox?.items ?? []).map((item) => ({ id: item.id, mode: item.mode }));
}

/** Every event one view revision causes, in the order pi-durable 1.4 published them. */
export function translate(
  before: ConversationView,
  after: ConversationView,
  ops: readonly Op[],
  runInputs: SubmissionId[] | undefined,
): { events: AgentEvent[]; run: SubmissionId[] | undefined } {
  const was = live(before);
  const now = live(after);
  const appended = ops.flatMap((op) =>
    op[0] === 'p' && op[1].length === 1 && op[1][0] === 'entries' ? (op[4] as unknown as ViewEntry[]) : [],
  );
  const events: AgentEvent[] = [];
  // Only exact durable producers and result references establish membership. The old and new
  // run may differ in one commit, so never attribute every appended entry to the active run.
  const producers = new Map<TaskId, string | undefined>();
  const results = new Map<ViewEntry['id'], string | undefined>();
  for (const state of [was, now]) {
    const turnId = state.run?.runId;
    if (!state.run || turnId === undefined) continue;
    const slots = [...(state.tools ?? []), ...(state.nestedTools ?? [])];
    for (const taskId of [
      state.run.taskId,
      ...slots.flatMap((slot) => (slot.taskId === undefined ? [] : [slot.taskId])),
    ]) {
      // A producer observed under two different runs in this commit is ambiguous, not newest-wins.
      producers.set(taskId, !producers.has(taskId) || producers.get(taskId) === turnId ? turnId : undefined);
    }
    for (const slot of slots) {
      if ('entry' in slot && slot.entry !== undefined)
        results.set(slot.entry, !results.has(slot.entry) || results.get(slot.entry) === turnId ? turnId : undefined);
    }
  }
  // Tool starts: a slot that runs now, or that finished within this commit without being seen running.
  const slotsBefore = new Map((was.tools ?? []).map((slot) => [slot.callId, slot]));
  const slots = now.tools ?? [];
  const nestedBefore = new Map((was.nestedTools ?? []).map((slot) => [slot.taskId, slot]));
  const nested = now.nestedTools ?? [];
  for (const slot of [...slots, ...nested]) {
    const previous = 'parentCallId' in slot ? nestedBefore.get(slot.taskId) : slotsBefore.get(slot.callId);
    const started = slot.status === 'running' || (slot.status === 'done' && previous?.status !== 'done');
    if (!started || previous?.status === 'running' || ('unoffered' in slot && slot.unoffered)) continue;
    // ponytail: model-issued calls report the arguments the model sent; the repaired ones live only in the tool
    // task's checkpoint now. Read them with harness.getTask() if a hook ever needs them.
    const args = 'parentCallId' in slot ? slot.arguments : argumentsOf(after.entries, slot.callId);
    events.push({ type: 'tool_execution_start', ...callOf(slot), args: args as Record<string, JsonValue> });
  }
  const partialBefore = was.generation?.message;
  const partial = now.generation?.message as AssistantMessage | undefined;
  if (partial !== undefined && partialBefore === undefined) events.push({ type: 'message_start', message: partial });
  else if (partial !== undefined && partial !== partialBefore) {
    events.push({ type: 'message_update', changes: messageChanges(ops, partial) });
  }
  for (const [index, slot] of slots.entries()) {
    const previous = slotsBefore.get(slot.callId);
    if (slot.status !== 'running' || previous?.status !== 'running') continue;
    const update = toolUpdate(ops, ['tools', index], slot, previous);
    if (update) events.push({ type: 'tool_execution_update', ...callOf(slot), ...update });
  }
  for (const [index, slot] of nested.entries()) {
    const previous = nestedBefore.get(slot.taskId);
    if (slot.status !== 'running' || previous?.status !== 'running') continue;
    const update = toolUpdate(ops, ['nestedTools', index], slot, previous);
    if (update) events.push({ type: 'tool_execution_update', ...callOf(slot), ...update });
  }
  // Tools that end in this commit: a slot that becomes done, or an unfinished one that vanishes with its run.
  const toolEnds: Extract<AgentEvent, { type: 'tool_execution_end' }>[] = [];
  const endTool = (slot: ToolSlot, entryId: ViewEntry['id'] | undefined) => {
    const entry = appended.find((candidate) => candidate.id === entryId);
    toolEnds.push({ type: 'tool_execution_end', ...callOf(slot), ...(entry ? { entry } : {}) });
  };
  for (const previous of slotsBefore.values()) {
    if (previous.status === 'done') continue;
    const slot = slots.find((candidate) => candidate.callId === previous.callId);
    if (slot?.status === 'done') endTool(slot, slot.entry);
    else if (!slot) endTool(previous, resultOf(appended, previous.callId)?.id);
  }
  for (const slot of slots) if (slot.status === 'done' && !slotsBefore.has(slot.callId)) endTool(slot, slot.entry);
  // Nested calls end children first: the lists hold parents first, so walk them backwards.
  const nestedNow = new Map(nested.map((slot) => [slot.taskId, slot]));
  for (const previous of [...nestedBefore.values()].reverse()) {
    if (previous.status === 'done') continue;
    const slot = nestedNow.get(previous.taskId);
    if (slot?.status === 'done' || !slot) events.push({ type: 'tool_execution_end', ...callOf(slot ?? previous) });
  }
  for (const slot of [...nested].reverse())
    if (slot.status === 'done' && !nestedBefore.has(slot.taskId))
      events.push({ type: 'tool_execution_end', ...callOf(slot) });
  // Entries in append order; a tool's end directly precedes its result's message.
  let assistantAppended = false;
  for (const entry of appended) {
    events.push(...toolEnds.filter((end) => end.entry === entry));
    const turnId = (entry.byTaskId === undefined ? undefined : producers.get(entry.byTaskId)) ?? results.get(entry.id);
    const ownership = turnId === undefined ? {} : { turnId };
    const message = entry.model?.[0];
    if (!message) {
      events.push({ type: 'entry_appended', entry, ...ownership });
      continue;
    }
    // A streamed answer already started with its first partial.
    const streamed = message.role === 'assistant' && partialBefore !== undefined && !assistantAppended;
    if (message.role === 'assistant') assistantAppended = true;
    if (!streamed) events.push({ type: 'message_start', message });
    events.push({ type: 'message_end', entry, ...ownership });
  }
  events.push(...toolEnds.filter((end) => end.entry === undefined));
  // Compaction ends, then turn and run ends.
  const compactionsBefore = was.compactions ?? [];
  const compactions = now.compactions ?? [];
  for (const { taskId, trigger } of compactionsBefore) {
    if (compactions.some((status) => status.taskId === taskId)) continue;
    const failure = now.compactionFailure;
    const error = failure?.taskId === taskId ? failure.error : undefined;
    events.push({ type: 'compaction_end', taskId, reason: trigger, ...(error === undefined ? {} : { error }) });
  }
  // A generation's turn ends when its task does: at an answer or failure without tools, or when its tool round closes
  // (results in, `pi.live.tools` cleared and the run handed to the next generation, or the run ended).
  const answered = was.generation !== undefined && now.generation === undefined && slots.length === 0;
  if (answered || (slotsBefore.size > 0 && slots.length === 0)) events.push({ type: 'turn_end' });
  // A run keeps its identity while it runs `afterRun` tasks with no inputs left.
  const started =
    now.run !== undefined &&
    (runInputs === undefined ||
      (now.run.runId !== undefined || was.run?.runId !== undefined
        ? now.run.runId !== was.run?.runId
        : now.run.inputs.length > 0 && now.run.inputs[0] !== runInputs[0]));
  if (runInputs !== undefined && (now.run === undefined || started))
    events.push({ type: 'run_end', inputs: runInputs, ...(was.run?.runId ? { runId: was.run.runId } : {}) });
  if (queued(after).length !== queued(before).length || after.docs['pi.inbox'] !== before.docs['pi.inbox'])
    events.push({ type: 'inbox_update', items: queued(after) });
  for (const { taskId, trigger, blocking } of compactions) {
    if (!compactionsBefore.some((status) => status.taskId === taskId))
      events.push({ type: 'compaction_start', taskId, reason: trigger, blocking });
  }
  if (started)
    events.push({ type: 'run_start', inputs: now.run!.inputs, ...(now.run?.runId ? { runId: now.run.runId } : {}) });
  if (now.run !== undefined && now.run.taskId !== was.run?.taskId) events.push({ type: 'turn_start' });
  // Inputs placed while the run runs (steering) join it; they leave `run.inputs` once it answers, so keep them.
  const kept = started || runInputs === undefined ? [] : runInputs;
  return {
    events,
    run: now.run === undefined ? undefined : [...new Set([...kept, ...now.run.inputs])],
  };
}

/** The arguments the model sent for `callId`, from its tool-calling answer. */
function argumentsOf(entries: readonly ViewEntry[], callId: string): JsonValue {
  for (let index = entries.length - 1; index >= 0; index--) {
    const message = entries[index]!.model?.[0];
    if (message?.role !== 'assistant') continue;
    const call = message.content.find((block) => block.type === 'toolCall' && block.id === callId);
    if (call?.type === 'toolCall') return call.arguments as JsonValue;
  }
  return {};
}

function resultOf(entries: readonly ViewEntry[], callId: string) {
  return entries.find((entry) => {
    const message = entry.model?.[0];
    return message?.role === 'toolResult' && message.toolCallId === callId;
  });
}

/** Translate the view operations on the in-flight message into message changes. */
function messageChanges(ops: readonly Op[], message: AssistantMessage): MessageChange[] {
  const changes: MessageChange[] = [];
  // A block sent whole already holds every later change to it in this commit.
  const whole = new Set<number>();
  for (const op of ops) {
    if (op[0] === 'r') return [{ type: 'message', message }];
    const path = op[1] as (string | number)[];
    if (!startsWith(path, PARTIAL_PATH)) {
      // The whole message or generation was replaced.
      if (startsWith(PARTIAL_PATH, path)) return [{ type: 'message', message }];
      continue;
    }
    const rest = path.slice(PARTIAL_PATH.length);
    if (rest[0] === 'usage') continue;
    if (rest[0] !== 'content') return [{ type: 'message', message }];
    if (rest.length === 1) {
      if (op[0] !== 'p' || op[3] !== 0) return [{ type: 'message', message }];
      for (const [offset, block] of (op[4] as unknown as ContentBlock[]).entries()) {
        const type =
          block.type === 'text' ? 'text_start' : block.type === 'thinking' ? 'thinking_start' : 'toolcall_start';
        changes.push({ type, contentIndex: op[2] + offset, block });
      }
      continue;
    }
    const contentIndex = rest[1] as number;
    const field = rest[2];
    if (whole.has(contentIndex)) continue;
    if (op[0] === 'a' && rest.length === 3 && (field === 'text' || field === 'thinking')) {
      changes.push({ type: field === 'text' ? 'text_delta' : 'thinking_delta', contentIndex, delta: op[2] });
    } else if (op[0] === 'a' && field === 'arguments') {
      changes.push({ type: 'toolcall_delta', contentIndex, path: rest.slice(3), delta: op[2] });
    } else {
      whole.add(contentIndex);
      changes.push({ type: 'block', contentIndex, block: message.content[contentIndex]! });
    }
  }
  return changes;
}

function callOf(slot: ToolSlot | NestedToolSlot): ToolCallOf {
  return {
    toolCallId: slot.callId,
    toolName: slot.name,
    ...(slot.taskId === undefined ? {} : { taskId: slot.taskId }),
    ...('parentCallId' in slot ? { parentToolCallId: slot.parentCallId, parentTaskId: slot.parentTaskId } : {}),
  };
}

/** Output, details, and diagnostics changes of a running slot at `at` in `pi.live`. */
function toolUpdate(
  ops: readonly Op[],
  at: (string | number)[],
  slot: ToolSlot | NestedToolSlot,
  previous: ToolSlot | NestedToolSlot,
) {
  const outputPath = ['docs', 'pi.live', ...at, 'output'];
  let trimStart = 0;
  let append = '';
  let set = false;
  for (const op of ops) {
    if (op[0] === 'r' || !startsWith(op[1] as (string | number)[], outputPath)) continue;
    if (op[0] === 't') trimStart += op[2];
    else if (op[0] === 'a') append += op[2];
    else set = true;
  }
  let output: ToolOutputChange | undefined;
  if (set || (slot.output !== previous.output && trimStart === 0 && append === '')) output = { set: slot.output ?? '' };
  else if (trimStart > 0 || append !== '')
    output = { ...(trimStart > 0 ? { trimStart } : {}), ...(append === '' ? {} : { append }) };
  // A safe replay clears a running slot's progress: removed details send `null`, removed diagnostics `[]`.
  const update = {
    ...(output === undefined ? {} : { output }),
    ...(slot.details === previous.details ? {} : { details: slot.details ?? null }),
    ...(slot.diagnostics === previous.diagnostics ? {} : { diagnostics: slot.diagnostics ?? [] }),
  };
  return Object.keys(update).length === 0 ? undefined : update;
}

function startsWith(path: readonly (string | number)[], prefix: readonly (string | number)[]) {
  return prefix.length <= path.length && prefix.every((segment, index) => path[index] === segment);
}
