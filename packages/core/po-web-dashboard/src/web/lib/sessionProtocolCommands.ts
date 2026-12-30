import {
  isPoProtocolError,
  type SessionDeliveryLookupRequest,
  type SessionDeliveryLookupResponse,
  type ImageContentPart,
  type SessionMessageArgs,
  type SessionRef,
  type SessionPromptReceiptRef,
  type SessionTargetedSteerRef,
  type ThinkingLevel,
} from '@agimon-ai/po-core/sessionProtocol';
import { currentLocale, t } from '@agimon-ai/po-core/web';
import { Data, Deferred, Duration, Effect } from 'effect';

import { composerSubmitBinding } from './composerSubmissions';
import type { ReconnectPhase } from './reconnectSupervisor';
import { settingClientFor } from './settingClient';

export type ReceiptLookupResult = SessionDeliveryLookupResponse | { status: 'inconclusive_timeout' | 'auth_denied' };

/** Manual recovery only. This does not grant send authority or bypass the outbox freshness barrier. */
export function receiptRecoveryActions(phase: ReconnectPhase, receipt?: ReceiptLookupResult) {
  const blockedReason =
    phase !== 'connected' ? phase : receipt?.status === 'auth_denied' ? 'reauth_required' : undefined;
  if (blockedReason) return { blockedReason, canCheck: false, resend: 'disabled' } as const;
  return {
    blockedReason: undefined,
    canCheck: true,
    resend:
      receipt?.status === 'admitted'
        ? 'disabled'
        : receipt?.status === 'not_seen'
          ? 'retry_same_id'
          : 'confirm_duplicate_risk',
  } as const;
}

/** Only the delivery sidecar can prove non-admission. A transcript preview is never a receipt. */
export async function lookupReceipt(
  client: { lookupReceipt(request: SessionDeliveryLookupRequest): Promise<SessionDeliveryLookupResponse> },
  request: SessionDeliveryLookupRequest,
): Promise<ReceiptLookupResult> {
  class ReceiptLookupError extends Data.TaggedError('ReceiptLookupError')<{ readonly cause: unknown }> {}
  try {
    return await Effect.runPromise(
      Effect.tryPromise({
        try: () => client.lookupReceipt(request),
        catch: (cause) => new ReceiptLookupError({ cause }),
      }).pipe(
        Effect.timeoutOption(Duration.millis(10_000)),
        Effect.map((found): ReceiptLookupResult =>
          found._tag === 'Some' ? found.value : { status: 'inconclusive_timeout' },
        ),
      ),
    );
  } catch (error) {
    const cause = error instanceof ReceiptLookupError ? error.cause : error;
    if (isPoProtocolError(cause)) {
      if (cause.code === 'unauthorized') return { status: 'auth_denied' };
      // Preserve revocation and unsupported-host handling at the outbox boundary.
      if (cause.code === 'forbidden' || cause.code === 'not_found') throw cause;
    }
    return { status: 'inconclusive_timeout' };
  }
}

type Frame = Record<string, unknown>;
const senders = new Map<string, (frame: Frame) => void>();
const releases = new Map<string, () => void>();
type CommandResponse = { success: boolean; data?: unknown; error?: string; uncertain?: boolean; reported?: boolean };

export function steerEndedMessage(): string {
  return t(
    'webDashboard.session.steerEnded',
    'That reply ended before your message arrived. Your draft is still here. Send it again when ready.',
  );
}
interface PendingAcknowledgement {
  resolve: (response: CommandResponse) => void;
  commandType: string;
  clear: boolean;
  commandId?: string;
}
export interface SessionCommandTelemetryEvent {
  event: 'compact_submit' | 'compact_ack' | 'compact_binding_released';
  sessionId: string;
  commandId: string;
  status?: string;
  taskId?: string;
  reason?: string;
}
const requesters = new Map<string, (frame: Frame) => Promise<CommandResponse>>();
let requestSequence = 0;
let recordCommandTelemetry: (event: SessionCommandTelemetryEvent) => void = () => undefined;

export function bindSessionCommandTelemetry(record: (event: SessionCommandTelemetryEvent) => void): void {
  recordCommandTelemetry = record;
}
/** Reserved abort operation id the host reads as Stop all. */
export const STOP_ALL_OPERATION_ID = 'po.stop_all';
const PARALLEL_COMMANDS = new Set([
  'compact',
  'abort',
  'stop_all',
  'dismiss_settings_switch',
  'steer',
  'enqueue_automatic',
  'remove_queued',
  'clear_queue',
  'promote_queued',
  'resume_queue',
  'extension_ui_response',
  'get_commands',
  'get_available_models',
  'get_available_thinking_levels',
]);
// Each client reads its own resolved scheme (DOM, native runtime); this module stays DOM-free.
let readColorScheme: () => 'light' | 'dark' | undefined = () => undefined;

/** Bind how this client reads the scheme the person sees, sent with every message so rendering tools match it. */
export function bindSessionColorScheme(read: () => 'light' | 'dark' | undefined): void {
  readColorScheme = read;
}
export function bindSessionProtocol(
  sessionId: string,
  service: SessionRef,
  receive: (frame: Frame) => void,
  lookupPrompt?: (clientRequestId: string) => ReturnType<SessionPromptReceiptRef['lookupReceipt']>,
  openSteer?: () => Promise<SessionTargetedSteerRef>,
): () => void {
  let settled = Promise.resolve();
  let active = true;
  const acknowledgements = new Map<string, PendingAcknowledgement>();
  const lifetime = new AbortController();
  const text = (value: unknown): string => {
    if (typeof value !== 'string') throw new Error('Expected command text.');
    return value;
  };
  const images = (value: unknown): ImageContentPart[] | undefined => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) throw new Error('Invalid command images.');
    return value.map((image: unknown) => {
      if (
        !image ||
        typeof image !== 'object' ||
        !('type' in image) ||
        image.type !== 'image' ||
        !('data' in image) ||
        !('mimeType' in image)
      )
        throw new Error('Invalid command image.');
      return { type: 'image', data: text(image.data), mimeType: text(image.mimeType) };
    });
  };
  // `requestId` is an optional extra key the host may use to admit a retried action once; the wire contract is unchanged.
  const messageArgs = (frame: Frame): SessionMessageArgs & { readonly requestId?: string } => {
    const parsedImages = images(frame.images);
    // The device's zone and Po's language ride on every message, so a remote host learns where the person is and
    // which language to reply in. The host validates both.
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const colorScheme = readColorScheme();
    return {
      text: text(frame.message),
      ...(parsedImages === undefined ? {} : { images: parsedImages }),
      ...(timeZone ? { timeZone } : {}),
      locale: currentLocale(),
      ...(colorScheme ? { colorScheme } : {}),
      ...(typeof frame.clientRequestId === 'string' && frame.clientRequestId
        ? { requestId: frame.clientRequestId }
        : {}),
    };
  };
  // Only a dispatched prompt can have a lost admission reply. Never repeat the write.
  const prompt = async (frame: Frame, send: () => Promise<unknown>) => {
    const actor = composerSubmitBinding(sessionId);
    try {
      return await send();
    } catch (error) {
      const id = frame.clientRequestId;
      if (
        !active ||
        !lookupPrompt ||
        !id ||
        typeof id !== 'string' ||
        text(frame.message).trimStart().startsWith('/') ||
        composerSubmitBinding(sessionId) !== actor ||
        (isPoProtocolError(error) && !['disconnected', 'timeout'].includes(error.code))
      )
        throw error;
      const receipt = await lookupPrompt(id).catch(() => undefined);
      if (
        active &&
        composerSubmitBinding(sessionId) === actor &&
        receipt?.status === 'admitted' &&
        receipt.intent === 'ordinary_prompt' &&
        receipt.clientRequestId === id
      )
        return receipt;
      throw error;
    }
  };
  const invoke = async (frame: Frame, signal?: AbortSignal): Promise<unknown> => {
    signal?.throwIfAborted();
    const settings = settingClientFor(sessionId);
    if (frame.type === 'steer' && frame.targetOperationId !== undefined) {
      if (!openSteer) throw new Error('Targeted Steer is unavailable on this host.');
      const actor = composerSubmitBinding(sessionId);
      const targetOperationId = text(frame.targetOperationId);
      const requestId = text(frame.clientRequestId);
      const args = messageArgs(frame);
      const displayedRevisions =
        settings && !settings.legacy ? (await settings.barrier()).displayedRevisions : undefined;
      const ref = await openSteer();
      try {
        if (!active || actor !== composerSubmitBinding(sessionId))
          throw new Error('The session connection was replaced.');
        return await prompt(frame, () => ref.steer({ ...args, requestId, targetOperationId, displayedRevisions }));
      } finally {
        ref.release();
      }
    }
    if (
      settings &&
      !settings.legacy &&
      ['prompt', 'steer', 'follow_up', 'enqueue_automatic', 'promote_queued'].includes(String(frame.type))
    ) {
      const actor = composerSubmitBinding(sessionId);
      const { ref, displayedRevisions } = await settings.barrier();
      if (frame.type === 'prompt' && (!active || actor !== composerSubmitBinding(sessionId)))
        throw new Error('The session connection was replaced.');
      signal?.throwIfAborted();
      if (frame.type === 'promote_queued')
        return ref.promoteQueued({
          id: text(frame.id),
          displayedRevisions,
          ...(frame.operationId === undefined ? {} : { operationId: text(frame.operationId) }),
        });
      const args = { ...messageArgs(frame), displayedRevisions };
      if (frame.type === 'prompt') return prompt(frame, () => ref.prompt({ ...args, waitFor: 'accepted' }));
      if (frame.type === 'steer') return ref.steer(args);
      if (frame.type === 'follow_up') return ref.followUp(args);
      return ref.enqueueAutomatic(args);
    }
    switch (frame.type) {
      case 'prompt':
        // An accepted prompt owns the agent turn. Its context must outlive a
        // focused-session replacement so leaving the page cannot abort Pi.
        return prompt(frame, () => service.prompt({ ...messageArgs(frame), waitFor: 'accepted' }));
      case 'steer':
        return service.steer(messageArgs(frame));
      case 'follow_up':
        return service.followUp(messageArgs(frame));
      case 'enqueue_automatic':
        return service.enqueueAutomatic(messageArgs(frame));
      case 'remove_queued':
        return service.removeQueued({ id: text(frame.id) });
      case 'promote_queued':
        return service.promoteQueued({
          id: text(frame.id),
          ...(frame.operationId === undefined ? {} : { operationId: text(frame.operationId) }),
        });
      case 'resume_queue':
        return service.resumeQueue();
      case 'abort':
        return typeof frame.operationId === 'string'
          ? service.abortOperation({ operationId: frame.operationId })
          : service.abort();
      case 'clear_queue':
        return service.clearQueue();
      case 'rewind':
        return service.rewind({ itemId: text(frame.itemId) });
      case 'compact': {
        const waitFor = frame.waitFor === 'accepted' || frame.waitFor === 'completed' ? frame.waitFor : undefined;
        const commandId = typeof frame.commandId === 'string' && frame.commandId.trim() ? frame.commandId : undefined;
        if (commandId && frame.clear !== true) {
          recordCommandTelemetry({ event: 'compact_submit', sessionId, commandId });
        }
        return service.compact({
          ...(frame.customInstructions === undefined ? {} : { customInstructions: text(frame.customInstructions) }),
          ...(frame.clear === true ? { clear: true } : {}),
          ...(waitFor === undefined ? {} : { waitFor }),
          ...(commandId === undefined ? {} : { commandId }),
        });
      }
      case 'set_session_name':
        return service.setName(text(frame.name));
      case 'set_model':
        return service.setModel({ provider: text(frame.provider), id: text(frame.modelId) });
      case 'retry_settings_switch':
        return service.extensionUiResponse({ id: 'settings-switch:' + text(frame.id), confirmed: true });
      case 'dismiss_settings_switch':
        return service.extensionUiResponse({ id: 'settings-switch:' + text(frame.id), cancelled: true });
      case 'stop_all':
        return service.abortOperation({ operationId: STOP_ALL_OPERATION_ID });
      case 'set_fast_mode':
        if (typeof frame.enabled !== 'boolean') throw new Error('Invalid Fast mode.');
        return service.setFastMode(frame.enabled);
      case 'set_agent_lock':
        if (typeof frame.locked !== 'boolean') throw new Error('Invalid agent lock.');
        return service.setAgentLock(frame.locked);
      case 'set_thinking_level': {
        const level = text(frame.level);
        if (!['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(level))
          throw new Error('Invalid thinking level.');
        return service.setThinking(level as ThinkingLevel);
      }
      case 'extension_ui_response': {
        const id = text(frame.id);
        if (frame.cancelled === true) return service.extensionUiResponse({ id, cancelled: true });
        if (typeof frame.confirmed === 'boolean')
          return service.extensionUiResponse({ id, confirmed: frame.confirmed });
        return service.extensionUiResponse({ id, value: text(frame.value) });
      }
      case 'get_state':
        return service.getState();
      case 'get_session_stats':
        return service.getSessionStats();
      case 'get_commands':
        return { commands: await service.getCommands() };
      case 'get_available_models':
        return { models: await service.getAvailableModels() };
      case 'get_available_thinking_levels':
        return { levels: await service.getAvailableThinkingLevels() };
      default:
        throw new Error(`Unsupported session command: ${String(frame.type)}`);
    }
  };
  const sender = (frame: Frame) => {
    const execute = async (signal?: AbortSignal) => {
      if (!active) return;
      let response: CommandResponse;
      try {
        response = { success: true, data: await invoke(frame, signal) };
      } catch (error) {
        const ended =
          frame.type === 'steer' &&
          isPoProtocolError(error) &&
          error.code === 'conflict' &&
          error.message === 'target_ended';
        const message = error instanceof Error ? error.message : String(error);
        response = { success: false, error: ended ? steerEndedMessage() : message };
      }
      if (!active) return;
      if (frame.type === 'compact' && frame.clear !== true && typeof frame.commandId === 'string' && frame.commandId) {
        const data =
          response.data && typeof response.data === 'object' && !Array.isArray(response.data)
            ? (response.data as Record<string, unknown>)
            : undefined;
        recordCommandTelemetry({
          event: 'compact_ack',
          sessionId,
          commandId: frame.commandId,
          status: response.success ? (typeof data?.status === 'string' ? data.status : 'completed') : 'error',
          ...(typeof data?.taskId === 'string' ? { taskId: data.taskId } : {}),
        });
      }
      receive({ type: 'response', id: frame.requestId ?? frame.id, command: frame.type, ...response });
      if (typeof frame.requestId === 'string') {
        // Failed command responses already create a notice. Local failures before dispatch do not.
        acknowledgements.get(frame.requestId)?.resolve(response.success ? response : { ...response, reported: true });
        acknowledgements.delete(frame.requestId);
      }
    };
    // Long-running work must not block interruption, abort, or a dialog response that can release it.
    // An accepted prompt or accepted compaction owns the server task, so leaving the page cannot abort Pi.
    if (frame.type === 'prompt' || (frame.type === 'compact' && frame.waitFor === 'accepted' && frame.clear !== true)) {
      void execute();
    } else if (PARALLEL_COMMANDS.has(String(frame.type))) void execute(lifetime.signal);
    else settled = settled.then(() => execute(lifetime.signal));
  };
  const request = (frame: Frame): Promise<CommandResponse> => {
    const requestId = `${sessionId}:${String(++requestSequence)}`;
    const settledAck = Deferred.makeUnsafe<CommandResponse>();
    acknowledgements.set(requestId, {
      resolve: (response) => {
        Deferred.doneUnsafe(settledAck, Effect.succeed(response));
      },
      commandType: typeof frame.type === 'string' ? frame.type : '',
      clear: frame.clear === true,
      ...(typeof frame.commandId === 'string' && frame.commandId ? { commandId: frame.commandId } : {}),
    });
    sender({ ...frame, requestId });
    return Effect.runPromise(Deferred.await(settledAck));
  };
  const release = () => {
    if (senders.get(sessionId) !== sender) return;
    active = false;
    for (const pending of acknowledgements.values()) {
      const isCompact = pending.commandType === 'compact' && !pending.clear;
      if (isCompact && pending.commandId) {
        recordCommandTelemetry({
          event: 'compact_binding_released',
          sessionId,
          commandId: pending.commandId,
          reason: 'binding_replaced',
        });
      }
      pending.resolve({
        success: false,
        uncertain: true,
        error: isCompact
          ? 'Compaction acceptance could not be confirmed because the session connection was replaced. Check session status before trying again.'
          : 'Delivery uncertain: the session connection was replaced. Check the queue before resending.',
      });
    }
    acknowledgements.clear();
    lifetime.abort(new Error('The session protocol binding was replaced.'));
    senders.delete(sessionId);
    requesters.delete(sessionId);
    releases.delete(sessionId);
  };
  releases.get(sessionId)?.();
  senders.set(sessionId, sender);
  requesters.set(sessionId, request);
  releases.set(sessionId, release);
  return release;
}

export function hasSessionProtocol(sessionId: string): boolean {
  return senders.has(sessionId);
}

export function sendSessionProtocolFrame(sessionId: string, frame: Frame): void {
  const sender = senders.get(sessionId);
  if (!sender) throw new Error('The session protocol is not connected.');
  sender(frame);
}

/** Await admission without equating its response with native input consumption. */
export async function requestSessionProtocolFrame(
  sessionId: string,
  frame: Frame,
  onAccepted?: (receiptId?: string) => void,
): Promise<CommandResponse> {
  const request = requesters.get(sessionId);
  if (!request) return Promise.resolve({ success: false, error: 'The session protocol is not connected.' });
  const actor = composerSubmitBinding(sessionId);
  const response = await request(frame);
  if (
    response.success &&
    (frame.type === 'prompt' || (frame.type === 'steer' && frame.targetOperationId !== undefined)) &&
    requesters.get(sessionId) === request &&
    composerSubmitBinding(sessionId) === actor
  ) {
    const data = response.data;
    onAccepted?.(
      data && typeof data === 'object' && 'receiptId' in data && typeof data.receiptId === 'string'
        ? data.receiptId
        : undefined,
    );
  }
  return response;
}
