import type { Conversation, ConversationId, Cursor, EntryId, Harness } from '@agimon-ai/po-agent';
import { projectDurableEntries } from '@agimon-ai/po-agent/sessionFormat';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@agimon-ai/po-contract/context';
import { IdentityHistoryDoc } from '@agimon-ai/po-persist';

import {
  PO_CHILD_INPUT_CUSTOM_TYPE,
  type PoChildSessionConfig,
  type PoChildSessionInput,
  type PoChildSessionIntercom,
  type PoChildSessionRuntime,
} from '../../../exports/childSession';
import type { TranscriptPage, TranscriptPageRequest } from '../../../schemas/sessionProtocol';
import { promptForAssistantText, type DirectHarnessRuntime } from '../../../server/directHarnessRuntime';
import { text } from '../../../server/directHarnessRuntimeHelpers';
import { durableTranscriptLane, readTranscriptPage } from '../../../services/transcriptPages';
import type { DirectHarnessModel } from '../../../types/server/directHarnessRuntime';

export const THINKING_SUFFIX_PATTERN = /:(off|minimal|low|medium|high|xhigh|max)$/;

export interface ParsedChildModel {
  readonly model: DirectHarnessModel;
  readonly thinking?: string;
}

/**
 * Child model specs may carry a Pi thinking suffix, for example
 * `anthropic-vertex/claude-sonnet-5:medium`. The suffix is a request option and
 * never part of the model id, so it has to be split off before model lookup.
 */
export function parseChildModelReference(value: string | undefined): ParsedChildModel | undefined {
  if (value === undefined) return undefined;
  const suffix = THINKING_SUFFIX_PATTERN.exec(value);
  const reference = suffix === null ? value : value.slice(0, value.length - suffix[0].length);
  const separator = reference.indexOf('/');
  if (separator <= 0 || separator === reference.length - 1)
    throw new Error(`Child model must use the provider/model form: ${value}`);
  return {
    model: { provider: reference.slice(0, separator), id: reference.slice(separator + 1) },
    ...(suffix === null ? {} : { thinking: suffix[1] as string }),
  };
}

/**
 * An attributed input rides a displayed custom message whose details carry the
 * sender. The model reads its text once, as a user turn, exactly like a string.
 */
export function childInputMessage(
  input: PoChildSessionInput,
): Parameters<DirectHarnessRuntime['submitInternalMessage']>[0] {
  if (typeof input === 'string') return input;
  return {
    role: 'custom',
    customType: PO_CHILD_INPUT_CUSTOM_TYPE,
    content: input.text,
    display: true,
    details: { sender: input.sender },
    timestamp: Date.now(),
  };
}

/** The runtime's own model and effort, read once and then followed through its config changes. */
export function observeChildConfig(
  runtime: DirectHarnessRuntime,
  listener: (config: PoChildSessionConfig) => void,
): () => void {
  const changed = new Set<string>();
  let open = true;
  const off = runtime.onEvent((event) => {
    if (event.type !== 'config_update') return;
    changed.add(event.property);
    listener(
      event.property === 'model'
        ? { model: `${event.value.provider}/${event.value.modelId}` }
        : { thinking: event.value },
    );
  });
  void runtime.readState().then(
    (state) => {
      const model = state.model as { provider?: unknown; id?: unknown } | undefined;
      if (!open) return;
      listener({
        ...(!changed.has('model') && typeof model?.provider === 'string' && typeof model.id === 'string'
          ? { model: `${model.provider}/${model.id}` }
          : {}),
        ...(!changed.has('thinkingLevel') && typeof state.thinkingLevel === 'string'
          ? { thinking: state.thinkingLevel }
          : {}),
      });
    },
    // A runtime that cannot read its state reports nothing; the run shows its config as not reported.
    () => undefined,
  );
  return () => {
    open = false;
    off();
  };
}

/** Input, usage and observation methods of a child lane. */
export function childRuntimeMethods(
  runtime: DirectHarnessRuntime,
  inputRequestId: string,
  hold?: () => Promise<boolean>,
): Pick<PoChildSessionRuntime, 'prompt' | 'steer' | 'followUp' | 'abort' | 'onUsage' | 'onConfig' | 'onToolStart'> {
  return {
    prompt: (task) => promptForAssistantText(runtime, childInputMessage(task), hold, inputRequestId),
    async steer(message) {
      await runtime.submitInternalMessage(childInputMessage(message), 'steer');
    },
    async followUp(message, options) {
      if (options?.peerQueued) {
        await runtime.submitInternalMessage(childInputMessage(message), 'followUp', undefined, undefined, options);
        return;
      }
      await runtime.submitInternalMessage(childInputMessage(message), 'followUp');
    },
    abort: () => runtime.abort(),
    onUsage: (listener) =>
      runtime.onEvent((event) => {
        if (event.type !== 'usage') return;
        listener({ rowId: event.row.id, cost: event.row.usage.cost.total, tokens: event.row.usage.totalTokens });
      }),
    onConfig: (listener) => observeChildConfig(runtime, listener),
    onToolStart: (listener) =>
      runtime.onEvent((event) => {
        if (event.type === 'tool_execution_start') listener(event.toolCallId);
      }),
  };
}

/** Replay the newest assistant answer, including follow-ups, without installing a live lane. */
export async function storedChildAnswer(
  harness: Harness,
  conversationId: ConversationId,
  after: EntryId,
  signal: AbortSignal,
): Promise<string | undefined> {
  const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
  const conversation = await harness.conversation(conversationId, context);
  if (!conversation) throw new Error('Stored child conversation is unavailable.');
  let cursor: Cursor | undefined;
  do {
    const page = await conversation.entries({ minEntryId: (after + 1) as EntryId }, 16, cursor, context);
    const answer = projectDurableEntries(page.items.toReversed()).findLast(
      (entry) => entry.type === 'message' && entry.message.role === 'assistant',
    );
    if (answer?.type === 'message') return text(answer.message).trim() || undefined;
    cursor = page.next;
  } while (cursor);
  return undefined;
}
/** Pages of a child conversation through its parent's Harness, also after the child's lane closed. */
export function childTranscriptReader(harness: Harness, conversation: Conversation, sessionId: string) {
  return async (request: Omit<TranscriptPageRequest, 'threadId'>, signal?: AbortSignal): Promise<TranscriptPage> => {
    const context = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
    const page = await readTranscriptPage(
      {
        sessionId,
        laneName: 'main',
        lane: durableTranscriptLane(
          (query, limit, cursor, scanContext) => conversation.entries(query, limit, cursor, scanContext),
          (readContext) => harness.snapshot(IdentityHistoryDoc, conversation.id, readContext),
        ),
      },
      request,
      0,
      context,
    );
    return { ...page, revision: 0 };
  };
}

/** Pages of a stored run's conversation, opened on first read: what a thread view reads once the run's lane is gone. */
export function storedTranscriptReader(harness: Harness, conversationId: number, sessionId: string) {
  let opening: Promise<ReturnType<typeof childTranscriptReader>> | undefined;
  return async (request: Omit<TranscriptPageRequest, 'threadId'>, signal?: AbortSignal): Promise<TranscriptPage> => {
    opening ??= harness.conversation(conversationId as ConversationId, BACKGROUND_CONTEXT).then((conversation) => {
      if (!conversation) throw new Error(`Child conversation ${conversationId} is unavailable.`);
      return childTranscriptReader(harness, conversation, sessionId);
    });
    try {
      const read = await opening;
      return await read(request, signal);
    } catch (error) {
      opening = undefined;
      throw error;
    }
  };
}

export function childRuntime(
  runtime: DirectHarnessRuntime,
  inputRequestId: string,
  readPage: PoChildSessionRuntime['readTranscriptPage'],
  intercom?: PoChildSessionIntercom,
  release?: () => void | Promise<void>,
): PoChildSessionRuntime {
  return {
    sessionId: runtime.sessionId,
    ...(readPage ? { readTranscriptPage: readPage } : {}),
    ...childRuntimeMethods(runtime, inputRequestId, intercom?.hold?.bind(intercom)),
    dispose: async () => {
      try {
        await release?.();
      } finally {
        try {
          await runtime.dispose();
        } finally {
          intercom?.dispose?.();
        }
      }
    },
  };
}
