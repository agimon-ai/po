// SDK message/event stream → pi AssistantMessageEventStream translation.
// Ported from pi-claude-bridge verbatim; operates on a QueryContext plus a
// stream sink, no module state beyond the completed-streams registry.

import type { Query, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import {
  calculateCost,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type ToolCall,
} from '@earendil-works/pi-ai';
import { Result, Schema } from 'effect';

import { NOOP_BRIDGE_LOGGER, type BridgeLogger } from './debug.js';
import type { QueryContext } from './query-state.js';
import { mapToolArgs, mapToolName } from './tool-mapping.js';

export function mapStopReason(reason: string | undefined): 'stop' | 'length' | 'toolUse' {
  switch (reason) {
    case 'tool_use':
      return 'toolUse';
    case 'max_tokens':
      return 'length';
    case 'end_turn':
    default:
      return 'stop';
  }
}

const toolInput = Schema.Record(Schema.String, Schema.Unknown);
const decodeInput = Schema.decodeUnknownResult(toolInput);
const decodeJsonInput = Schema.decodeUnknownResult(Schema.fromJsonString(toolInput));

function completedToolInput(input: unknown, partialJson?: string): Record<string, unknown> {
  const decoded = partialJson ? decodeJsonInput(partialJson) : decodeInput(input);
  if (Result.isFailure(decoded)) throw new Error('Invalid tool input: expected a JSON object');
  return decoded.success;
}

export function parsePartialJson(input: string, fallback: Record<string, unknown>): Record<string, unknown> {
  if (!input) return fallback;
  try {
    return JSON.parse(input);
  } catch {
    return fallback;
  }
}

export interface SdkUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  reasoning_tokens?: number;
  thinking_tokens?: number;
  cache_creation?: {
    ephemeral_5m_input_tokens?: number;
    ephemeral_1h_input_tokens?: number;
  } | null;
}

const hourCacheWrites = new WeakMap<AssistantMessage, number>();

export function logCacheUsage(
  usage: SdkUsage,
  diagnostics: Record<string, unknown> = {},
  logger: Pick<BridgeLogger, 'diagDump'> = NOOP_BRIDGE_LOGGER,
): void {
  const input = usage.input_tokens ?? 0;
  const read = usage.cache_read_input_tokens ?? 0;
  const write = usage.cache_creation_input_tokens ?? 0;
  logger.diagDump('cache_usage', {
    ...diagnostics,
    'gen_ai.usage.input_tokens': input,
    'gen_ai.usage.output_tokens': usage.output_tokens ?? 0,
    'gen_ai.usage.cache_read_tokens': read,
    'gen_ai.usage.cache_write_tokens': write,
    'gen_ai.usage.total_tokens': input + read + write + (usage.output_tokens ?? 0),
    ...(usage.cache_creation
      ? {
          // gen_ai.usage.* keys: the logsink redacts any other key containing "token".
          'gen_ai.usage.cache_write_5m_tokens': usage.cache_creation.ephemeral_5m_input_tokens ?? 0,
          'gen_ai.usage.cache_write_1h_tokens': usage.cache_creation.ephemeral_1h_input_tokens ?? 0,
        }
      : {}),
    cacheHitPercent: input + read + write > 0 ? (100 * read) / (input + read + write) : 0,
  });
}

export function updateUsage(
  output: AssistantMessage,
  usage: SdkUsage,
  model: Model<Api>,
  logger: Pick<BridgeLogger, 'debug'> = NOOP_BRIDGE_LOGGER,
): void {
  if (usage.input_tokens != null) output.usage.input = usage.input_tokens;
  if (usage.output_tokens != null) output.usage.output = usage.output_tokens;
  if (usage.cache_read_input_tokens != null) output.usage.cacheRead = usage.cache_read_input_tokens;
  if (usage.cache_creation_input_tokens != null) output.usage.cacheWrite = usage.cache_creation_input_tokens;
  const reasoning = usage.reasoning_tokens ?? usage.thinking_tokens;
  if (reasoning != null) (output.usage as typeof output.usage & { reasoning?: number }).reasoning = reasoning;
  output.usage.totalTokens =
    output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
  if (usage.cache_creation?.ephemeral_1h_input_tokens != null)
    hourCacheWrites.set(output, usage.cache_creation.ephemeral_1h_input_tokens);
  calculateCost(model, output.usage);
  // The catalog's cacheWrite rate is for 5m writes; 1h writes cost 2x base input.
  const hourWriteCost =
    ((hourCacheWrites.get(output) ?? 0) * (2 * model.cost.input - model.cost.cacheWrite)) / 1_000_000;
  output.usage.cost.cacheWrite += hourWriteCost;
  output.usage.cost.total += hourWriteCost;
  const promptTokens = output.usage.input + output.usage.cacheRead + output.usage.cacheWrite;
  const cachePct = promptTokens > 0 ? Math.round((output.usage.cacheRead / promptTokens) * 100) : 0;
  const reasoningText = reasoning != null ? ` reasoning=${reasoning}` : '';
  logger.debug(
    `usage: in=${output.usage.input} out=${output.usage.output} cacheRead=${output.usage.cacheRead} cacheWrite=${output.usage.cacheWrite} total=${output.usage.totalTokens}${reasoningText} cachePct=${cachePct}% model=${model.id}`,
  );
}

export function logServedContextWindow(
  label: string,
  message: SDKMessage,
  model: Model<Api>,
  output?: AssistantMessage,
  logger: Pick<BridgeLogger, 'debug'> = NOOP_BRIDGE_LOGGER,
): void {
  const modelUsage = (
    message as unknown as {
      modelUsage?: Record<string, { contextWindow?: number; maxOutputTokens?: number }>;
    }
  ).modelUsage;
  if (!modelUsage) return;
  for (const [k, v] of Object.entries(modelUsage)) {
    if (!v) continue;
    // SDK results can include other models used by child queries.
    const limit = v.contextWindow;
    if (output && k === model.id && typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0)
      Object.assign(output.usage, { contextWindow: limit });
    logger.debug(
      `${label}: served contextWindow=${v.contextWindow ?? '?'} maxOutputTokens=${v.maxOutputTokens ?? '?'} servedModel=${k} registered=${model.contextWindow}`,
    );
  }
}

const completedStreams = new WeakSet<object>();

export function markStreamComplete(stream: AssistantMessageEventStream | null): void {
  if (stream) completedStreams.add(stream as object);
}

export function claimCurrentPiStream(stream: AssistantMessageEventStream, label: string, c: QueryContext): void {
  if (c.currentPiStream && !completedStreams.has(c.currentPiStream as object)) {
    c.logger.debug(
      `WARNING: currentPiStream overwritten before terminal event (${label}); activeQuery=${Boolean(c.activeQuery)} pendingHandlers=${c.pendingToolCalls.size}`,
    );
  }
  c.currentPiStream = stream;
}

export function ensureTurnStarted(c: QueryContext): void {
  if (!c.turnStarted && c.currentPiStream && c.turnOutput) {
    c.currentPiStream!.push({ type: 'start', partial: c.turnOutput });
    c.turnStarted = true;
  }
}

export function finalizeCurrentStream(c: QueryContext, stopReason?: string): void {
  if (!c.currentPiStream || !c.turnOutput) return;
  c.logger.debug(
    `provider: finalizeCurrentStream called, stopReason=${stopReason}, turnOutput=${JSON.stringify({ stopReason: c.turnOutput!.stopReason, error: c.turnOutput!.errorMessage })}`,
  );
  if (!c.turnStarted) ensureTurnStarted(c);
  const reason = stopReason === 'length' ? 'length' : 'stop';
  const stream = c.currentPiStream;
  stream!.push({ type: 'done', reason, message: c.turnOutput });
  markStreamComplete(stream);
  stream!.end();
  c.currentPiStream = null;
}

// SDK stream events arrive as loosely-typed Anthropic API event payloads; the
// SDK's own types don't cover the raw `event` field, so this module reads it
// through a structural view rather than `any`.
interface RawStreamEvent {
  type?: string;
  index?: number;
  message?: { usage?: SdkUsage };
  content_block?: {
    type?: string;
    id?: string;
    name?: string;
    input?: Record<string, unknown>;
  };
  delta?: {
    type?: string;
    text?: string;
    thinking?: string;
    partial_json?: string;
    signature?: string;
    stop_reason?: string;
  };
  usage?: SdkUsage;
}

export function processStreamEvent(
  message: SDKMessage,
  customToolNameToPi: Map<string, string>,
  model: Model<Api>,
  c: QueryContext,
): void {
  if (!c.currentPiStream || !c.turnOutput) return;
  c.turnSawStreamEvent = true;
  const event = (message as SDKMessage & { event?: RawStreamEvent }).event;

  if (event?.type === 'message_start') {
    c.turnToolCallIds = [];
    c.nextHandlerIdx = 0;
    if (event.message?.usage) updateUsage(c.turnOutput, event.message.usage, model, c.logger);
    return;
  }

  if (event?.type === 'content_block_start') {
    ensureTurnStarted(c);
    if (event.content_block?.type === 'text') {
      c.turnBlocks.push({ type: 'text', text: '', index: event.index });
      c.currentPiStream!.push({
        type: 'text_start',
        contentIndex: c.turnBlocks.length - 1,
        partial: c.turnOutput,
      });
    } else if (event.content_block?.type === 'thinking') {
      c.turnBlocks.push({
        type: 'thinking',
        thinking: '',
        thinkingSignature: '',
        index: event.index,
      });
      c.currentPiStream!.push({
        type: 'thinking_start',
        contentIndex: c.turnBlocks.length - 1,
        partial: c.turnOutput,
      });
    } else if (event.content_block?.type === 'tool_use') {
      c.turnSawToolCall = true;
      c.turnToolCallIds.push(event.content_block.id!);
      c.toolNames.set(event.content_block.id!, mapToolName(event.content_block.name!, customToolNameToPi));
      c.turnBlocks.push({
        type: 'toolCall',
        id: event.content_block.id!,
        name: mapToolName(event.content_block.name!, customToolNameToPi),
        arguments: event.content_block.input as ToolCall['arguments'],
        index: event.index,
      });
      c.currentPiStream!.push({
        type: 'toolcall_start',
        contentIndex: c.turnBlocks.length - 1,
        partial: c.turnOutput,
      });
    } else {
      c.logger.debug('processStreamEvent: unhandled content_block_start type', event.content_block?.type);
    }
    return;
  }

  if (event?.type === 'content_block_delta') {
    const index = c.turnBlocks.findIndex((b: { index?: number }) => b.index === event.index);
    const block = c.turnBlocks[index];
    if (!block) return;
    if (event.delta?.type === 'text_delta' && block.type === 'text') {
      block.text += event.delta.text;
      c.currentPiStream!.push({
        type: 'text_delta',
        contentIndex: index,
        delta: event.delta.text!,
        partial: c.turnOutput,
      });
    } else if (event.delta?.type === 'thinking_delta' && block.type === 'thinking') {
      block.thinking += event.delta.thinking;
      c.currentPiStream!.push({
        type: 'thinking_delta',
        contentIndex: index,
        delta: event.delta.thinking!,
        partial: c.turnOutput,
      });
    } else if (event.delta?.type === 'input_json_delta' && block.type === 'toolCall') {
      block.partialJson = (block.partialJson ?? '') + (event.delta.partial_json ?? '');
      block.arguments = parsePartialJson(block.partialJson, block.arguments) as ToolCall['arguments'];
      c.currentPiStream!.push({
        type: 'toolcall_delta',
        contentIndex: index,
        delta: event.delta.partial_json!,
        partial: c.turnOutput,
      });
    } else if (event.delta?.type === 'signature_delta' && block.type === 'thinking') {
      block.thinkingSignature = (block.thinkingSignature ?? '') + event.delta.signature;
    } else {
      c.logger.debug('processStreamEvent: unhandled content_block_delta type', event.delta?.type);
    }
    return;
  }

  if (event?.type === 'content_block_stop') {
    const index = c.turnBlocks.findIndex((b: { index?: number }) => b.index === event.index);
    const block = c.turnBlocks[index];
    if (!block) return;
    delete block.index;
    if (block.type === 'text') {
      c.currentPiStream!.push({
        type: 'text_end',
        contentIndex: index,
        content: block.text,
        partial: c.turnOutput,
      });
    } else if (block.type === 'thinking') {
      c.currentPiStream!.push({
        type: 'thinking_end',
        contentIndex: index,
        content: block.thinking,
        partial: c.turnOutput,
      });
    } else if (block.type === 'toolCall') {
      c.turnSawToolCall = true;
      block.arguments = mapToolArgs(
        block.name,
        completedToolInput(block.arguments, block.partialJson),
      ) as ToolCall['arguments'];
      delete block.partialJson;
      c.currentPiStream!.push({
        type: 'toolcall_end',
        contentIndex: index,
        toolCall: block,
        partial: c.turnOutput,
      });
    }
    return;
  }

  if (event?.type === 'message_delta') {
    c.turnOutput.stopReason = mapStopReason(event.delta?.stop_reason);
    if (event.usage) updateUsage(c.turnOutput, event.usage, model, c.logger);
    return;
  }

  if (event?.type === 'message_stop' && c.turnSawToolCall) {
    c.turnOutput.stopReason = 'toolUse';
    const stream = c.currentPiStream;
    stream!.push({
      type: 'done',
      reason: 'toolUse',
      message: c.turnOutput,
    });
    markStreamComplete(stream);
    stream!.end();
    c.currentPiStream = null;
    return;
  }

  if (event?.type !== 'message_stop' && event?.type !== 'ping') {
    c.logger.debug('processStreamEvent: unhandled event type', event?.type);
  }
}

// Non-streaming assistant message payload, structurally (see RawStreamEvent note).
interface RawAssistantBlock {
  type: string;
  text?: string;
  thinking?: string;
  signature?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
}

export function processAssistantMessage(
  message: SDKMessage,
  model: Model<Api>,
  customToolNameToPi: Map<string, string>,
  c: QueryContext,
): void {
  if (c.turnSawStreamEvent) return;
  const assistantMsg = (
    message as unknown as {
      message?: {
        content?: RawAssistantBlock[];
        usage?: SdkUsage;
      };
    }
  ).message;
  if (!assistantMsg?.content) return;
  c.turnToolCallIds = [];
  c.nextHandlerIdx = 0;
  c.logger.debug(
    `processAssistantMessage fallback: ${assistantMsg.content.length} blocks, types=${assistantMsg.content.map((b) => b.type).join(',')}`,
  );
  for (const block of assistantMsg.content) {
    if (block.type === 'text' && block.text) {
      ensureTurnStarted(c);
      c.turnBlocks.push({ type: 'text', text: block.text });
      const idx = c.turnBlocks.length - 1;
      c.currentPiStream?.push({
        type: 'text_start',
        contentIndex: idx,
        partial: c.turnOutput!,
      });
      c.currentPiStream?.push({
        type: 'text_delta',
        contentIndex: idx,
        delta: block.text,
        partial: c.turnOutput!,
      });
      c.currentPiStream?.push({
        type: 'text_end',
        contentIndex: idx,
        content: block.text,
        partial: c.turnOutput!,
      });
    } else if (block.type === 'thinking') {
      ensureTurnStarted(c);
      c.turnBlocks.push({
        type: 'thinking',
        thinking: block.thinking ?? '',
        thinkingSignature: block.signature ?? '',
      });
      const idx = c.turnBlocks.length - 1;
      c.currentPiStream?.push({
        type: 'thinking_start',
        contentIndex: idx,
        partial: c.turnOutput!,
      });
      if (block.thinking)
        c.currentPiStream?.push({
          type: 'thinking_delta',
          contentIndex: idx,
          delta: block.thinking,
          partial: c.turnOutput!,
        });
      c.currentPiStream?.push({
        type: 'thinking_end',
        contentIndex: idx,
        content: block.thinking ?? '',
        partial: c.turnOutput!,
      });
    } else if (block.type === 'tool_use') {
      ensureTurnStarted(c);
      c.turnSawToolCall = true;
      c.turnToolCallIds.push(block.id!);
      c.toolNames.set(block.id!, mapToolName(block.name!, customToolNameToPi));
      const mappedArgs = mapToolArgs(mapToolName(block.name!, customToolNameToPi), completedToolInput(block.input));
      c.turnBlocks.push({
        type: 'toolCall',
        id: block.id!,
        name: mapToolName(block.name!, customToolNameToPi),
        arguments: mappedArgs as ToolCall['arguments'],
      });
      const idx = c.turnBlocks.length - 1;
      const toolBlock = c.turnBlocks[idx] as ToolCall;
      c.currentPiStream?.push({
        type: 'toolcall_start',
        contentIndex: idx,
        partial: c.turnOutput!,
      });
      c.currentPiStream?.push({
        type: 'toolcall_end',
        contentIndex: idx,
        toolCall: toolBlock,
        partial: c.turnOutput!,
      });
    } else {
      c.logger.debug('processAssistantMessage: unhandled block type', block.type);
    }
  }
  if (assistantMsg.usage && c.turnOutput) updateUsage(c.turnOutput, assistantMsg.usage, model, c.logger);

  if (c.turnSawToolCall && c.currentPiStream && c.turnOutput) {
    c.turnOutput.stopReason = 'toolUse';
    const stream = c.currentPiStream;
    stream.push({
      type: 'done',
      reason: 'toolUse',
      message: c.turnOutput,
    });
    markStreamComplete(stream);
    stream.end();
    c.currentPiStream = null;
  }
}

/** Fixed guidance per SDK failure category. Never includes provider text, account details or credentials. */
const FAILURE_GUIDANCE: Record<string, string> = {
  authentication_failed: 'Claude sign-in failed. Sign in to Claude Code again, then retry.',
  oauth_org_not_allowed: 'This Claude organization does not allow this sign-in. Check the account, then retry.',
  account_on_hold: 'The Claude account is on hold. Resolve it with Anthropic, then retry.',
  verification_required: 'The Claude account needs verification. Complete it, then retry.',
  billing_error: 'Claude billing blocked the request. Check the plan or usage limits, then retry.',
  rate_limit: 'Claude rate limit reached. Wait for the limit to reset, then retry.',
  overloaded: 'Claude is overloaded. Retry shortly.',
  invalid_request: 'Claude rejected the request as invalid. Check the model and thinking level for this account.',
  model_not_found: 'This Claude model is not available to the signed-in account. Choose another model explicitly.',
  server_error: 'Claude returned a server error. Retry shortly.',
  unknown: 'Claude failed for an unknown reason. Retry, or check the session log.',
  max_output_tokens: 'Claude stopped at the output token limit.',
  cloud_credential_error: 'The cloud provider credentials for Claude failed. Check them, then retry.',
};

export interface ConsumeQueryHooks {
  /** Rate-limit notices surfaced to the user. */
  notify?: (message: string, level: 'warning' | 'error') => void;
}

export async function consumeQuery(
  sdkQuery: Query,
  customToolNameToPi: Map<string, string>,
  model: Model<Api>,
  wasAborted: () => boolean,
  queryCtx: QueryContext,
  hooks?: ConsumeQueryHooks,
): Promise<{ capturedSessionId?: string }> {
  let capturedSessionId: string | undefined;
  const publishedUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  let publishedHourWrites = 0;
  // The SDK marks a synthetic API-error assistant message with a fixed category. Keep only that enum value.
  let failureCategory: string | undefined;

  for await (const message of sdkQuery) {
    if (wasAborted()) break;
    if (message.type === 'result' && message.usage)
      logCacheUsage(message.usage, queryCtx.cacheDiagnostics, queryCtx.logger);
    if (message.type === 'assistant') {
      const category = (message as { error?: unknown }).error;
      if (typeof category === 'string' && Object.hasOwn(FAILURE_GUIDANCE, category)) failureCategory = category;
    }
    // A failed query is not a successful stop, even while the host runs a tool
    // and no Pi stream is attached. Let the provider's error path clean it up.
    if (message.type === 'result' && (message.subtype !== 'success' || message.is_error)) {
      // A known category gets fixed guidance: provider text may quote account or request details.
      if (failureCategory)
        throw new Error(`Claude query ${message.subtype} (${failureCategory}): ${FAILURE_GUIDANCE[failureCategory]}`);
      const detail = message.subtype === 'success' ? message.result : message.errors.join('; ');
      throw new Error(`Claude query ${message.subtype}: ${detail || 'Unknown SDK error'}`);
    }
    if (!queryCtx.currentPiStream || !queryCtx.turnOutput) continue;
    const output = queryCtx.turnOutput;

    switch (message.type) {
      case 'stream_event':
        processStreamEvent(message, customToolNameToPi, model, queryCtx);
        break;
      case 'assistant':
        processAssistantMessage(message, model, customToolNameToPi, queryCtx);
        break;
      case 'result':
        logServedContextWindow('result', message, model, output, queryCtx.logger);
        if (message.usage && output.usage.totalTokens === 0) {
          // SDK result usage totals the whole query. Only attach its unreported
          // remainder to a result-only turn, never re-count published tool turns.
          const remaining: SdkUsage = {};
          for (const key of Object.keys(publishedUsage) as Array<keyof typeof publishedUsage>)
            remaining[key] = Math.max(0, (message.usage[key] ?? 0) - publishedUsage[key]);
          if (message.usage.cache_creation)
            remaining.cache_creation = {
              ephemeral_1h_input_tokens: Math.max(
                0,
                message.usage.cache_creation.ephemeral_1h_input_tokens - publishedHourWrites,
              ),
            };
          updateUsage(output, remaining, model, queryCtx.logger);
        }
        if (!queryCtx.turnSawStreamEvent && queryCtx.turnBlocks.length === 0 && message.subtype === 'success') {
          ensureTurnStarted(queryCtx);
          const text = message.result || '';
          queryCtx.turnBlocks.push({ type: 'text', text });
          const idx = queryCtx.turnBlocks.length - 1;
          queryCtx.currentPiStream?.push({
            type: 'text_start',
            contentIndex: idx,
            partial: queryCtx.turnOutput,
          });
          queryCtx.currentPiStream?.push({
            type: 'text_delta',
            contentIndex: idx,
            delta: text,
            partial: queryCtx.turnOutput,
          });
          queryCtx.currentPiStream?.push({
            type: 'text_end',
            contentIndex: idx,
            content: text,
            partial: queryCtx.turnOutput,
          });
        }
        break;
      case 'system':
        if ((message as { subtype?: string }).subtype === 'init' && (message as { session_id?: string }).session_id) {
          capturedSessionId = (message as { session_id?: string }).session_id;
          queryCtx.logger.diagDump('query_init', { messageCount: queryCtx.latestCursor });
        }
        break;
      case 'user':
        break;
      case 'rate_limit_event': {
        const info = (
          message as unknown as {
            rate_limit_info?: {
              status?: string;
              rateLimitType?: string;
              resetsAt?: number | string;
              utilization?: number;
            };
          }
        ).rate_limit_info;
        const status = typeof info?.status === 'string' ? info.status : undefined;
        const limit = typeof info?.rateLimitType === 'string' ? info.rateLimitType : undefined;
        const reset =
          typeof info?.resetsAt === 'number' || typeof info?.resetsAt === 'string' ? info.resetsAt : undefined;
        const utilization = typeof info?.utilization === 'number' ? info.utilization : 0;
        queryCtx.logger.debug(
          'consumeQuery: rate_limit_event',
          JSON.stringify({ status, limit, reset, utilization }).slice(0, 300),
        );
        if (status === 'rejected') {
          const resetsAt = reset ? new Date(reset).toLocaleTimeString() : 'unknown';
          hooks?.notify?.(`Claude rate limited (${limit ?? 'unknown'}) — resets at ${resetsAt}`, 'warning');
        } else if (status === 'allowed_warning') {
          hooks?.notify?.(`Claude rate limit warning: ${Math.round(utilization)}% used (${limit ?? ''})`, 'warning');
        }
        break;
      }
      default:
        queryCtx.logger.debug('consumeQuery: unhandled SDK message type', message.type);
        break;
    }
    if (!queryCtx.currentPiStream && output.stopReason === 'toolUse') {
      publishedUsage.input_tokens += output.usage.input;
      publishedUsage.output_tokens += output.usage.output;
      publishedUsage.cache_read_input_tokens += output.usage.cacheRead;
      publishedUsage.cache_creation_input_tokens += output.usage.cacheWrite;
      publishedHourWrites += hourCacheWrites.get(output) ?? 0;
    }
  }

  queryCtx.logger.debug(
    `consumeQuery: for-await loop exited, wasAborted=${wasAborted()}, capturedSessionId=${capturedSessionId?.slice(0, 8) ?? 'none'}`,
  );

  return { capturedSessionId };
}
