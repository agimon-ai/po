import type { ExtensionAPI, ExtensionContext, TurnEndEvent } from '@earendil-works/pi-coding-agent';

import {
  createStandaloneTelemetry,
  type NodeTelemetryHandle,
  type NodeTelemetryHost,
  type NodeTelemetryOptions,
} from '../telemetry/node.js';

const SERVICE_NAME = 'pi';
const PACKAGE_NAME = '@agimon-ai/po-logsink';

type TelemetryFactory = (options: NodeTelemetryOptions) => Promise<NodeTelemetryHandle>;

export interface PiTelemetryExtensionOptions {
  allowFileFallback?: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  telemetryFactory?: TelemetryFactory;
  telemetryHost?: NodeTelemetryHost;
  logger?: { warn(message: string): void };
}

/** Export only fixed categories from structured tool details, never displayed output. */
function resultAttributes(result: unknown, tool: string): Record<string, string | number> {
  if (!result || typeof result !== 'object' || !('details' in result)) return {};
  const details = result.details;
  if (!details || typeof details !== 'object') return {};
  const count = tool === 'bash' && 'expected_exit_count' in details ? details.expected_exit_count : undefined;
  const failure = 'failure' in details ? details.failure : undefined;
  const kind = failure && typeof failure === 'object' && 'kind' in failure ? failure.kind : undefined;
  const reason = failure && typeof failure === 'object' && 'reason' in failure ? failure.reason : undefined;
  const fields = failure && typeof failure === 'object' ? (failure as Record<string, unknown>) : {};
  const { origin, operation, code } = fields;
  const verified =
    (tool === 'exec' || tool === 'run_script' || tool === 'discover') &&
    typeof origin === 'string' &&
    ['script', 'expected', 'internal', 'unresolved'].includes(origin);
  return {
    ...(typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? { expected_exit_count: count } : {}),
    ...(verified ? { 'failure.origin': origin } : {}),
    ...(verified &&
    typeof operation === 'string' &&
    operation.length <= 160 &&
    /^[a-z]\w*(?:\.[\w-]+)+$/u.test(operation)
      ? { 'failure.operation': operation }
      : {}),
    ...(verified && typeof code === 'string' && /^[a-z][a-z0-9_/-]{0,79}$/u.test(code) ? { 'failure.code': code } : {}),
    ...(typeof kind === 'string' &&
    ['timeout', 'exit_code', 'not_found', 'permission', 'validation', 'aborted', 'unknown'].includes(kind)
      ? { 'failure.kind': kind }
      : {}),
    ...(typeof reason === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(reason) ? { 'failure.reason': reason } : {}),
    ...('exit_code' in details && typeof details.exit_code === 'number' && Number.isFinite(details.exit_code)
      ? { exit_code: details.exit_code }
      : {}),
  };
}

function isEnabled(value: string | undefined): boolean {
  return value === '1' || value?.toLowerCase() === 'true' || value?.toLowerCase() === 'yes';
}

function serialize(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return '[unserializable]';
  }
}

function reportFailure(operation: string, error: unknown, logger: { warn(message: string): void } = console): void {
  logger.warn(
    `[po-logsink pi telemetry] ${operation} failed: ${error instanceof Error ? error.message : String(error)}`,
  );
}

function contextAttributes(ctx: ExtensionContext): Record<string, string | number | boolean> {
  const attributes: Record<string, string | number | boolean> = {
    'pi.cwd': ctx.cwd,
    'pi.mode': ctx.mode,
    'pi.session.id': ctx.sessionManager.getSessionId(),
  };

  if (ctx.thinkingLevel) attributes['pi.thinking_level'] = ctx.thinkingLevel;
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (sessionFile) attributes['pi.session.file'] = sessionFile;
  if (ctx.model) {
    attributes['gen_ai.provider.name'] = ctx.model.provider;
    attributes['gen_ai.request.model'] = ctx.model.id;
  }

  return attributes;
}

/**
 * Token accounting for one turn.
 *
 * Returns nothing when the turn carries no usage, which is what lets a caller
 * skip emitting a record the metrics aggregator would only discard.
 */
function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function usageAttributes(message: TurnEndEvent['message']): Record<string, string | number> | undefined {
  if (message.role !== 'assistant' || !message.usage || typeof message.usage !== 'object') return undefined;

  const usageFields: Record<string, number> = {};
  const input = finiteNonNegative(message.usage.input);
  const output = finiteNonNegative(message.usage.output);
  const cacheRead = finiteNonNegative(message.usage.cacheRead);
  const cacheWrite = finiteNonNegative(message.usage.cacheWrite);
  const totalTokens = finiteNonNegative(message.usage.totalTokens);
  const cost = finiteNonNegative(message.usage.cost?.total);
  const reasoning = finiteNonNegative(message.usage.reasoning);

  if (input !== undefined) usageFields['gen_ai.usage.input_tokens'] = input;
  if (output !== undefined) usageFields['gen_ai.usage.output_tokens'] = output;
  if (cacheRead !== undefined) usageFields['gen_ai.usage.cache_read_tokens'] = cacheRead;
  if (cacheWrite !== undefined) usageFields['gen_ai.usage.cache_write_tokens'] = cacheWrite;
  if (totalTokens !== undefined) usageFields['gen_ai.usage.total_tokens'] = totalTokens;
  if (cost !== undefined) usageFields['gen_ai.usage.cost'] = cost;
  if (reasoning !== undefined) usageFields['gen_ai.usage.reasoning_tokens'] = reasoning;

  if (Object.keys(usageFields).length === 0) return undefined;

  return {
    'gen_ai.response.model': message.responseModel ?? message.model,
    'gen_ai.response.finish_reasons': message.stopReason,
    ...usageFields,
  };
}

function telemetryHeaders(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const headers: Record<string, string> = { 'x-agent': SERVICE_NAME };
  const sessionId = env.AGENT_SESSION_ID ?? env.PO_SESSION_ID;
  if (sessionId) headers['x-agent-session-id'] = sessionId;
  if (env.AGENT_PARENT_SESSION_ID) headers['x-agent-parent-session-id'] = env.AGENT_PARENT_SESSION_ID;
  return headers;
}

export function createPiTelemetryExtension(options: PiTelemetryExtensionOptions = {}) {
  return function registerPiTelemetry(pi: ExtensionAPI): void {
    const env = options.env ?? options.telemetryHost?.env ?? {};
    const telemetryFactory = options.telemetryFactory ?? createStandaloneTelemetry;
    const includeSensitiveDetails = env.AGENT_OTEL_REDACT === '0';
    const toolStartedAt = new Map<string, number>();
    let agentStartedAt: number | undefined;
    let telemetryPromise: Promise<NodeTelemetryHandle | undefined> | undefined;
    let closing: Promise<void> | undefined;

    const getTelemetry = (ctx: ExtensionContext): Promise<NodeTelemetryHandle | undefined> => {
      if (closing || env.AGENT_TELEMETRY_DISABLED === '1') return Promise.resolve(undefined);

      telemetryPromise ??= telemetryFactory({
        serviceName: SERVICE_NAME,
        packageName: PACKAGE_NAME,
        cwd: ctx.cwd,
        env,
        discoverEndpoint: true,
        enableLogs: true,
        enableTraces: isEnabled(env.AGENT_OTEL_TRACES),
        headers: telemetryHeaders(env),
        ...(options.telemetryHost ? { host: options.telemetryHost } : {}),
      })
        .then(async (telemetry) => {
          const allowFileFallback = options.allowFileFallback || isEnabled(env.LOG_SINK_PI_FILE_FALLBACK);
          if (telemetry.backend !== 'file' || allowFileFallback) return telemetry;

          await telemetry
            .shutdown()
            .catch((error: unknown) => reportFailure('File fallback shutdown', error, options.logger));
          return undefined;
        })
        .catch((error: unknown) => {
          reportFailure('Initialization', error, options.logger);
          return undefined;
        });
      return telemetryPromise;
    };

    pi.on('session_start', async (event, ctx) => {
      if (closing) {
        await closing;
        closing = undefined;
      }
      const telemetry = await getTelemetry(ctx);
      telemetry?.logger.info('pi.session.started', {
        attributes: {
          ...contextAttributes(ctx),
          'pi.session.reason': event.reason,
        },
      });
    });

    pi.on('before_agent_start', async (event, ctx) => {
      if (event.messageType === 'custom') return;
      const telemetry = await getTelemetry(ctx);
      telemetry?.logger.info('pi.user_prompt', {
        attributes: {
          ...contextAttributes(ctx),
          'pi.user_message.length': event.prompt.length,
          'pi.user_message.image_count': event.images?.length ?? 0,
          ...(includeSensitiveDetails ? { 'user.prompt': event.prompt } : {}),
        },
      });
    });

    pi.on('agent_start', async (_event, ctx) => {
      agentStartedAt = Date.now();
      const telemetry = await getTelemetry(ctx);
      telemetry?.logger.info('pi.agent.started', {
        attributes: contextAttributes(ctx),
      });
    });

    pi.on('turn_start', async (event, ctx) => {
      const telemetry = await getTelemetry(ctx);
      telemetry?.logger.debug('pi.turn.started', {
        attributes: {
          ...contextAttributes(ctx),
          'pi.turn.index': event.turnIndex,
        },
      });
    });

    pi.on('turn_end', async (event, ctx) => {
      const telemetry = await getTelemetry(ctx);
      const usage = usageAttributes(event.message);
      telemetry?.logger.info('pi.turn.finished', {
        attributes: {
          ...contextAttributes(ctx),
          'pi.turn.index': event.turnIndex,
          'pi.tool_result.count': event.toolResults.length,
          ...usage,
        },
      });

      // One sample per tool call, carrying the usage of the turn that issued
      // it, so the percentiles answer "how large is the context when this tool
      // runs". A turn calling several tools emits a sample each: the metric is
      // a distribution per tool, not a sum, so the repetition is the point.
      if (!usage) return;
      for (const result of event.toolResults) {
        telemetry?.logger.info('pi.tool_token_sample', {
          attributes: {
            ...contextAttributes(ctx),
            ...usage,
            'tool.name': result.toolName,
            token_attribution: 'toolCallTurn',
          },
        });
      }
    });

    pi.on('tool_execution_start', async (event, ctx) => {
      toolStartedAt.set(event.toolCallId, Date.now());
      const telemetry = await getTelemetry(ctx);
      telemetry?.logger.debug('pi.tool_call', {
        attributes: {
          ...contextAttributes(ctx),
          'tool.name': event.toolName,
          'tool.call.id': event.toolCallId,
          ...(includeSensitiveDetails && !['exec', 'run_script', 'discover', 'exec_cancel'].includes(event.toolName)
            ? { 'tool.input': serialize(event.args) }
            : {}),
        },
      });
    });

    pi.on('tool_execution_end', async (event, ctx) => {
      const startedAt = toolStartedAt.get(event.toolCallId);
      toolStartedAt.delete(event.toolCallId);
      const telemetry = await getTelemetry(ctx);
      telemetry?.logger.info('pi.tool_result', {
        attributes: {
          ...contextAttributes(ctx),
          success: !event.isError,
          tool_name: event.toolName,
          'tool.name': event.toolName,
          'tool.call.id': event.toolCallId,
          'tool.result.error': event.isError,
          ...resultAttributes(event.result, event.toolName),
          ...(startedAt === undefined ? {} : { 'tool.duration_ms': Date.now() - startedAt }),
          ...(includeSensitiveDetails && !['exec', 'run_script', 'discover', 'exec_cancel'].includes(event.toolName)
            ? { 'tool.result': serialize(event.result) }
            : {}),
        },
      });
    });

    pi.on('after_provider_response', async (event, ctx) => {
      const telemetry = await getTelemetry(ctx);
      const options = {
        attributes: {
          ...contextAttributes(ctx),
          status_code: event.status,
          'http.response.status_code': event.status,
        },
      };
      if (event.status >= 400) telemetry?.logger.error('pi.api_error', options);
      else telemetry?.logger.debug('pi.api_response', options);
    });

    pi.on('model_select', async (event, ctx) => {
      const telemetry = await getTelemetry(ctx);
      telemetry?.logger.info('pi.model.selected', {
        attributes: {
          ...contextAttributes(ctx),
          'pi.model.source': event.source,
          'gen_ai.provider.name': event.model.provider,
          'gen_ai.request.model': event.model.id,
        },
      });
    });

    pi.on('agent_end', async (event, ctx) => {
      const telemetry = await getTelemetry(ctx);
      telemetry?.logger.info('pi.agent.finished', {
        attributes: {
          ...contextAttributes(ctx),
          'pi.message.count': event.messages.length,
          ...(agentStartedAt === undefined ? {} : { 'pi.agent.duration_ms': Date.now() - agentStartedAt }),
        },
      });
      agentStartedAt = undefined;
      await telemetry?.flush().catch((error: unknown) => reportFailure('Flush', error, options.logger));
    });

    pi.on('agent_settled', async (_event, ctx) => {
      const telemetry = await getTelemetry(ctx);
      telemetry?.logger.debug('pi.agent.settled', {
        attributes: contextAttributes(ctx),
      });
    });

    pi.on('session_shutdown', (_event, ctx) => {
      const owner = telemetryPromise;
      telemetryPromise = undefined;
      return (closing ??= (async () => {
        const telemetry = await owner;
        toolStartedAt.clear();
        agentStartedAt = undefined;
        if (!telemetry) return;
        try {
          telemetry.logger.info('pi.session.finished', {
            attributes: { ...contextAttributes(ctx), 'pi.session.reason': _event.reason },
          });
        } finally {
          await telemetry.shutdown().catch((error: unknown) => reportFailure('Shutdown', error, options.logger));
        }
      })());
    });
  };
}
