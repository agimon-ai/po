import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import type { ToolResultMessage, UserMessage } from '@earendil-works/pi-ai';

import type { PoHeadlessExecutionContext, PoHeadlessToolCompletionRequest } from '../../../exports/headless';
import type { PoMcpContextSnapshot } from '../../../exports/mcpFacet';
import { harnessErrorMessage } from '../../../server/harnessErrorMessage';
import { projectedHistory } from '../../../services/transcriptPages/durable';
import type { AgentMessage } from '../../../types/server/directHarnessRuntime';
import type { SessionFrame } from '../../../types/server/session';
import { admitGoalUsage } from './headlessGoalUsage';
import {
  type AnyRecord,
  MAX_AUXILIARY_CONVERSATIONS,
  MAX_AUXILIARY_TURNS,
  MAX_STEP_AUXILIARY_IMAGES,
  MAX_STORY_AUXILIARY_IMAGES,
  MAX_STORY_AUXILIARY_TOTAL_BYTES,
  MAX_AUXILIARY_IMAGES,
  MAX_AUXILIARY_IMAGE_BYTES,
  AUXILIARY_IMAGE_TYPES,
  normalizeError,
  boundedJsonCopy,
  emitTo,
} from './headlessSessionHostSupport';
import type { HeadlessSessionState } from './headlessSessionState';

/** Frame delivery, applied context reads and auxiliary model requests. */
export function createSessionServices(shared: HeadlessSessionState) {
  const { options, runtime, listeners, modelRuntime, instructions } = shared;
  const emitFrame = (frame: SessionFrame) =>
    emitTo(listeners, frame, (error) => {
      if (options.onNotice) options.onNotice(`Session frame listener failed: ${harnessErrorMessage(error)}`);
      else throw normalizeError(error);
    });
  const readAppliedContext = (signal: AbortSignal): Omit<PoMcpContextSnapshot, 'instructions'> => {
    signal.throwIfAborted();
    const host = shared.headlessHost;
    if (!host || shared.disposed) throw new Error('Session context is unavailable.');
    const status = host.status;
    if (!status.ready || status.requestedRevision !== status.appliedRevision)
      throw new Error('Session context is unavailable.');
    const selection = host.context.selection;
    const persona = host.appliedResources.find(
      ({ name, kind }) => name === 'po/profile-config' && kind === 'context',
    )?.text;
    signal.throwIfAborted();
    const current = host.status;
    if (
      !current.ready ||
      current.appliedRevision !== status.appliedRevision ||
      current.requestedRevision !== current.appliedRevision
    )
      throw new Error('Session context changed. Call load_context again.');
    return {
      session: { id: runtime.sessionId, revision: status.appliedRevision },
      repository: { root: options.repoRoot, cwd: options.cwd },
      selection: {
        profile: selection.profile ?? null,
        domains: [...selection.domains],
        preset: selection.preset,
        activeLayers: [...selection.activeLayers],
        modes: [...(selection.state?.['mode'] ?? [])],
      },
      persona: persona ?? null,
    };
  };
  const readMcpContext = (signal: AbortSignal): PoMcpContextSnapshot => {
    const snapshot = readAppliedContext(signal);
    if (shared.isAssistant && shared.assistantInstructions)
      return {
        ...snapshot,
        instructions: [{ path: 'ASSISTANTS.md', content: shared.assistantInstructions.content }],
      };
    if (instructions instanceof Error) throw instructions;
    return { ...snapshot, instructions };
  };

  // A contribution change marks the host unready until its queued reselect lands. Auxiliary requests
  // (goal check, summaries, image, search) wait for it, as commands and approved messages do.
  const settleHost = async (): Promise<void> => {
    if (
      !shared.disposed &&
      shared.headlessReady &&
      !shared.promptPreparationFailed &&
      shared.headlessHost?.status.ready === false
    )
      await shared.headlessHost.settled();
  };
  const completeAuxiliaryModel = async (
    reference: string,
    request: Omit<PoHeadlessToolCompletionRequest, 'tools'> & {
      tools?: PoHeadlessToolCompletionRequest['tools'];
    },
  ) => {
    await settleHost();
    if (
      shared.disposed ||
      !shared.headlessReady ||
      shared.promptPreparationFailed ||
      !shared.headlessHost?.status.ready
    )
      throw new Error('Headless capability preparation is not ready.');
    request.signal?.throwIfAborted();
    const separator = reference.indexOf('/');
    const model =
      separator > 0 ? modelRuntime.getModel(reference.slice(0, separator), reference.slice(separator + 1)) : undefined;
    if (!model || !modelRuntime.hasConfiguredAuth(model.provider))
      throw new Error(`Model is not configured: ${reference}`);
    if (!runtime.completeModel) throw new Error('The runtime does not support auxiliary model requests.');
    const images = request.images ?? [];
    if (images.length > 0) {
      if (!model.input.includes('image')) throw new Error(`Model does not accept images: ${reference}`);
      const story = request.imageBudget === 'story-frames';
      const steps = request.imageBudget === 'steps';
      const limit = story ? MAX_STORY_AUXILIARY_IMAGES : steps ? MAX_STEP_AUXILIARY_IMAGES : MAX_AUXILIARY_IMAGES;
      let total = 0;
      if (images.length > limit) throw new Error(`At most ${limit} images per request.`);
      for (const image of images) {
        if (!AUXILIARY_IMAGE_TYPES.has(image.mimeType)) throw new Error(`Unsupported image type: ${image.mimeType}`);
        // Base64 holds three bytes in four characters.
        const bytes = Math.floor(image.data.replace(/={1,2}$/u, '').length * 0.75);
        total += bytes;
        if ((story || steps) && total > MAX_STORY_AUXILIARY_TOTAL_BYTES)
          throw new Error((story ? 'Story frames' : 'Step pictures') + ' exceed 24 MiB.');
        if (bytes > MAX_AUXILIARY_IMAGE_BYTES) throw new Error('Image exceeds 5 MiB.');
      }
    }
    const { goalCheck: goal, recordUsage } = request;
    if (goal && recordUsage) throw new Error('Goal checks require a single accounting receipt.');
    const receipt = goal && (await admitGoalUsage(shared, goal));
    if (receipt?.stale()) throw new Error('Goal check admission changed.');
    request.signal?.throwIfAborted();
    const { conversation } = request;
    const conversations = (shared.auxiliaryConversations ??= new Map());
    const held = conversation?.turns ? conversations.get(conversation.id) : undefined;
    if (conversation && (conversation.turns !== (held?.turns ?? 0) || conversation.turns >= MAX_AUXILIARY_TURNS))
      throw Object.assign(new Error('The auxiliary conversation is no longer held.'), { code: 'CONVERSATION_LOST' });
    const input: UserMessage = {
      role: 'user',
      content:
        images.length === 0
          ? request.input
          : [
              { type: 'text', text: request.input },
              ...images.flatMap((image) => [
                ...(image.caption ? [{ type: 'text' as const, text: image.caption }] : []),
                { type: 'image' as const, data: image.data, mimeType: image.mimeType },
              ]),
            ],
      timestamp: Date.now(),
    };
    const context: Parameters<typeof runtime.completeModel>[1] = {
      systemPrompt: request.systemPrompt,
      messages: [...(held?.messages ?? []), input],
      ...(request.tools ? { tools: [...request.tools] } : {}),
    };
    if (request.purpose === 'fast-computer-use' && request.tools && !goal)
      (shared.fastComputerUseContexts ??= new WeakSet()).add(context);
    const response = await runtime.completeModel(model, context, {
      signal: request.signal,
      maxTokens:
        request.maxTokens > 0 && model.maxTokens > 0 ? Math.min(request.maxTokens, model.maxTokens) : request.maxTokens,
      cacheRetention: request.cacheRetention ?? shared.cacheRetention,
      reasoningEffort:
        model.reasoning && request.thinkingLevel && request.thinkingLevel !== 'off' ? request.thinkingLevel : 'none',
      maxRetries: 0,
      // The ID keeps one connection and one cache key for the whole conversation.
      ...(conversation ? { sessionId: conversation.id } : {}),
    });
    const settleGoalUsage = receipt?.bindResponse({
      toolCalls: response.content.filter((part) => part.type === 'toolCall'),
      usage: response.usage,
    });
    if (
      settleGoalUsage &&
      (request.signal?.aborted || receipt?.stale() || ['error', 'aborted', 'length'].includes(response.stopReason))
    ) {
      await settleGoalUsage(true);
      request.signal?.throwIfAborted();
      throw new Error('Goal check stopped or its conversation changed.');
    }
    if (recordUsage) {
      await runtime.recordUsage(response.usage, {
        details: {
          purpose: 'auxiliary_completion',
          model: reference,
          ...(request.correlationId === undefined ? {} : { correlationId: request.correlationId }),
        },
      });
    }
    request.signal?.throwIfAborted();
    if (recordUsage && response.stopReason === 'length')
      throw new Error('Auxiliary model request exceeded its output limit.');
    if (response.stopReason === 'error' || response.stopReason === 'aborted')
      throw new Error(response.errorMessage ?? `Model stopped: ${response.stopReason}`);
    // Another answer under this ID came first. Its messages stay.
    const current = !conversation?.turns || conversations.get(conversation.id) === held;
    if (conversation && current && response.stopReason !== 'length' && !shared.disposed) {
      conversations.delete(conversation.id);
      conversations.set(conversation.id, {
        turns: conversation.turns + 1,
        messages: [
          ...context.messages,
          response,
          // Every call needs a result before the next input. The caller reports the outcome in that input.
          ...response.content.flatMap((part): ToolResultMessage[] =>
            part.type === 'toolCall'
              ? [
                  {
                    role: 'toolResult',
                    toolCallId: part.id,
                    toolName: part.name,
                    content: [{ type: 'text', text: 'Received.' }],
                    isError: false,
                    timestamp: Date.now(),
                  },
                ]
              : [],
          ),
        ],
      });
      for (const id of conversations.keys()) {
        if (conversations.size <= MAX_AUXILIARY_CONVERSATIONS) break;
        conversations.delete(id);
      }
    }
    return { response, settleGoalUsage };
  };

  const informationalMessage = (message: {
    type: string;
    text: string;
    display?: boolean;
    details?: unknown;
  }): AgentMessage => {
    if (!message || typeof message.type !== 'string' || !message.type.trim() || typeof message.text !== 'string')
      throw new TypeError('Informational messages require a non-empty type and string text.');
    if (message.display !== undefined && typeof message.display !== 'boolean')
      throw new TypeError('Informational message display must be a boolean.');
    const details = message.details === undefined ? undefined : boundedJsonCopy(message.details);
    return {
      role: 'custom',
      customType: message.type,
      content: message.text,
      display: message.display ?? true,
      ...(details === undefined ? {} : { details }),
      timestamp: Date.now(),
    };
  };
  async function* entriesNewestFirst(
    query?: Parameters<PoHeadlessExecutionContext['session']['entries']>[0],
    includeEvidence = false,
  ) {
    const limit = query?.limit;
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0))
      throw new TypeError('History limit must be a non-negative safe integer.');
    if (limit === 0) return;
    let count = 0;
    for await (const entry of projectedHistory(
      runtime.scanEntries.bind(runtime),
      BACKGROUND_CONTEXT,
      includeEvidence,
      // Message consumers often stop at the last human request. Keep full pages for deeper reads.
      includeEvidence && query?.type === 'message' ? 16 : undefined,
    )) {
      if (query?.type && entry.type !== query.type) continue;
      if (query?.customType && (entry.type !== 'custom' || entry.customType !== query.customType)) continue;
      yield entry as unknown as AnyRecord;
      if (++count === limit) return;
    }
  }

  return {
    emitFrame,
    readAppliedContext,
    readMcpContext,
    settleHost,
    completeAuxiliaryModel,
    informationalMessage,
    entriesNewestFirst,
    headlessEntriesNewestFirst: (query?: Parameters<typeof entriesNewestFirst>[0]) => entriesNewestFirst(query, true),
  };
}

export type SessionServices = ReturnType<typeof createSessionServices>;
