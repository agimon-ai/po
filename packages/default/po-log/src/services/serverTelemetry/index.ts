import { isRecord } from '@agimon-ai/po-contract/json';
import {
  isPoLogLevelEnabled,
  type PoLogLevel,
  resolvePoLogLevel,
  toEffectLogLevel,
} from '@agimon-ai/po-contract/observability';
import type { PoChildSessionHooks } from '@agimon-ai/po-core/childSession';
import type {
  PoHeadlessActivity,
  PoHeadlessCommand,
  PoHeadlessExecutionContext,
  PoHeadlessHook,
} from '@agimon-ai/po-core/headless';
import { translateMessage } from '@agimon-ai/po-core/locale';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { hostTelemetryBackend } from '@agimon-ai/po-core/serverTelemetry';
import { createPoTelemetry, type PoTelemetry, type PoTraceContext } from '@agimon-ai/po-core/telemetry';
import { type Context, Deferred, Effect, Logger, Queue, References } from 'effect';

import { PACKAGE_NAME, SERVICE_NAME } from '../../constants/telemetry';
import { TelemetryOperationError } from '../../dataTypes/serverTelemetryErrors';
import type { PastDaySessionSummary, PiTelemetryExtensionOptions } from '../../types/piTelemetry';
import { sessionTelemetryKey } from '../../types/sessionKey';
import { isEnabled } from '../telemetryEnabled';

/** A reason is a fixed token such as an error class or code, never free text that could carry output. */
const FAILURE_REASON_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u;

/** Export only fixed categories from structured tool details, never displayed output. */
// Provider text can contain request content. Only emit fixed codes.
function providerFailureCode(detail: unknown) {
  if (typeof detail !== 'string') return 'unknown';
  // Both providers can report context overflow as a generic invalid request.
  if (
    /prompt is too long|context[_ ](?:length[_ ]exceeded|window exceeded|overflow)|input token count.*exceeds|maximum context length/i.test(
      detail,
    )
  )
    return 'context_overflow';
  if (
    /authentication_error|unauthenticated|permission_denied|permission_error|invalid (?:x-)?api[-_ ]key|api key not valid|api_key_invalid|^(?:HTTP )?40[13]\b/i.test(
      detail,
    )
  )
    return 'authentication';
  if (/resource_exhausted|rate[_ ]limit|quota exceeded|exceeded your current quota|^(?:HTTP )?429\b/i.test(detail))
    return 'quota';
  if (/\boverloaded(?:_error)?\b|\bUNAVAILABLE\b|high demand|^(?:HTTP )?(?:529|503)\b/i.test(detail)) return 'overload';
  if (/invalid_request_error|invalid_argument|^(?:HTTP )?400\b/i.test(detail)) return 'invalid_request';
  return 'unknown';
}

// Count text only, without copying, serializing, or recording any payload.
function codeModeSize(result: unknown, tool: unknown): Record<string, string | number> {
  if (tool !== 'exec' && tool !== 'run_script' && tool !== 'discover') return {};
  if (!isRecord(result)) return {};
  const attributes: Record<string, string | number> = {};
  const content = result.content;
  if (typeof content === 'string') {
    attributes['tool.result.text_units'] = content.length;
  } else if (Array.isArray(content)) {
    let units = 0;
    for (const part of content) {
      if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') units += part.text.length;
    }
    attributes['tool.result.text_units'] = units;
  }
  const details = isRecord(result.details) ? result.details : undefined;
  if (details) {
    const bodyUnits = details.bodyUnits;
    if (typeof bodyUnits === 'number' && Number.isSafeInteger(bodyUnits) && bodyUnits >= 0) {
      attributes['tool.result.body_units'] = bodyUnits;
    }
    const originalUnits = details.originalBodyUnits;
    if (typeof originalUnits === 'number' && Number.isSafeInteger(originalUnits) && originalUnits >= 0) {
      attributes['tool.result.original_units'] = originalUnits;
    }
    const spill = details.spill;
    if (spill === 'none' || spill === 'saved' || spill === 'unavailable') {
      attributes['tool.result.spill'] = spill;
    }
  }
  return attributes;
}
function resultAttributes(result: unknown, tool: unknown): Record<string, string | number> {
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
    ...(typeof reason === 'string' && FAILURE_REASON_PATTERN.test(reason) ? { 'failure.reason': reason } : {}),
    ...('exit_code' in details && typeof details.exit_code === 'number' && Number.isFinite(details.exit_code)
      ? { exit_code: details.exit_code }
      : {}),
  };
}

function contextAttributes(execution: PoHeadlessExecutionContext): Record<string, unknown> {
  return {
    'po.mode': 'json',
    'po.session.id': execution.sessionId,
    ...(execution.model === undefined
      ? {}
      : {
          'gen_ai.provider.name': execution.model.provider,
          'gen_ai.request.model': execution.model.id,
        }),
  };
}

/** Headless hooks carry untrusted records, not Pi's typed assistant messages. */
function usageAttributes(message: Record<string, unknown>): Record<string, unknown> {
  const usage = isRecord(message.usage) ? message.usage : {};
  const attributes: Record<string, unknown> = {};
  for (const [field, attribute] of Object.entries({
    input: 'gen_ai.usage.input_tokens',
    output: 'gen_ai.usage.output_tokens',
    cacheRead: 'gen_ai.usage.cache_read_tokens',
    cacheWrite: 'gen_ai.usage.cache_write_tokens',
    totalTokens: 'gen_ai.usage.total_tokens',
    reasoning: 'gen_ai.usage.reasoning_tokens',
  })) {
    const value = usage[field];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) attributes[attribute] = value;
  }
  // Providers may leave the SDK's zero-initialized usage untouched.
  if (
    ![usage.input, usage.output, usage.cacheRead, usage.cacheWrite].some(
      (value) => typeof value === 'number' && Number.isFinite(value) && value > 0,
    )
  ) {
    for (const key of Object.keys(attributes)) if (attributes[key] === 0) delete attributes[key];
  }
  const cost = isRecord(usage.cost) ? usage.cost.total : undefined;
  if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) attributes['gen_ai.usage.cost'] = cost;
  return attributes;
}

const shortHash = Effect.fnUntraced(function* (value: unknown) {
  if (value === undefined) return undefined;
  const bytes = new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value));
  const digest = new Uint8Array(
    yield* Effect.tryPromise({
      try: () => globalThis.crypto.subtle.digest('SHA-256', bytes),
      catch: (cause) => new TelemetryOperationError({ cause }),
    }),
  );
  return Array.from(digest.subarray(0, 6), (byte) => byte.toString(16).padStart(2, '0')).join('');
});

// Keep only digests, not conversation IDs or payloads. Beyond the individual
// segment limit, compare the previous full prefix as one opaque segment.
const HISTORY_LIMIT = 64;
const LANE_LIMIT = 64;
type Prefix = {
  fixed: Record<string, string | undefined>;
  history: (string | undefined)[];
  length: number;
  version: string | undefined;
  suffix: string | undefined;
  markers: string | undefined;
};

function cacheMarkers(payload: Record<string, unknown>) {
  const markers: unknown[] = [];
  function scan(value: unknown, path: string, depth: number) {
    if (!value || typeof value !== 'object' || depth > 8) return;
    for (const [key, child] of Object.entries(value)) {
      if (key === 'cache_control' || key === 'cacheControl' || key === 'cachePoint') markers.push([path, key, child]);
      else if (
        ['system', 'tools', 'messages', 'input', 'contents', 'content', 'parts'].includes(key) ||
        Array.isArray(value)
      )
        scan(child, `${path}.${key}`, depth + 1);
    }
  }
  scan(payload, '', 0);
  return markers;
}

const prefixAttributes = Effect.fnUntraced(function* (
  payload: Record<string, unknown>,
  attributes: Record<string, unknown>,
  suffixCount: number,
  previous: Prefix | undefined,
) {
  const items = payload.input ?? payload.messages ?? payload.contents;
  const input = Array.isArray(items) ? items : typeof items === 'string' ? [items] : [];
  // Anthropic effort markers follow the ephemeral messages on the wire.
  let end = input.length;
  while (suffixCount && end > 0) {
    const item = input[end - 1];
    if (
      !isRecord(item) ||
      item.role !== 'system' ||
      !Array.isArray(item.content) ||
      item.content.length ||
      item.output_config === undefined
    )
      break;
    end--;
  }
  const length = Math.max(0, end - suffixCount);
  const history = input.slice(0, length);
  const current: Prefix = {
    fixed: Object.fromEntries(
      ['cache_key', 'instructions', 'tools'].map((key) => [
        key,
        attributes[`po.request.${key}_version`] as string | undefined,
      ]),
    ),
    history: yield* Effect.forEach(history.slice(0, HISTORY_LIMIT), (item) => shortHash([item]), { concurrency: 8 }),
    length,
    version: yield* shortHash(history),
    suffix: yield* shortHash(input.slice(length)),
    markers: yield* shortHash(cacheMarkers(payload)),
  };
  Object.assign(attributes, {
    'po.request.input_count': input.length,
    'po.request.history_version': current.version,
    'po.request.suffix_version': current.suffix,
    'po.request.cache_markers_version': current.markers,
    'po.request.first_changed_segment_type': 'initial',
    'po.request.history_truncated': length > HISTORY_LIMIT,
  });
  if (!previous) return current;
  let changed = Object.keys(current.fixed).find((key) => current.fixed[key] !== previous.fixed[key]);
  let matched = 0;
  if (!changed) {
    const limit = Math.min(length, previous.length, HISTORY_LIMIT);
    while (matched < limit && previous.history[matched] === current.history[matched]) matched++;
    if (matched === HISTORY_LIMIT && previous.length > HISTORY_LIMIT && length >= previous.length) {
      const version =
        length === previous.length ? current.version : yield* shortHash(history.slice(0, previous.length));
      if (version === previous.version) matched = previous.length;
    }
    if (matched < previous.length || length !== previous.length) changed = 'history';
    else if (previous.suffix !== current.suffix) changed = 'suffix';
    else if (previous.markers !== current.markers) changed = 'cache_markers';
  }
  Object.assign(attributes, {
    'po.request.first_changed_segment_type': changed ?? 'none',
    'po.request.matched_prefix_len': matched,
    'po.request.append_only': changed === 'history' && matched === previous.length && length > matched,
  });
  return current;
});

/** Common provider fields shared by pre-hook and final observations. */
const requestShapeAttributes = Effect.fnUntraced(function* (payload: Record<string, unknown>) {
  const attributes: Record<string, unknown> = {
    'po.request.cache_key_version': yield* shortHash(payload.prompt_cache_key ?? payload.cachedContent),
    'po.request.instructions_version': yield* shortHash(
      payload.instructions ?? payload.system ?? payload.systemInstruction ?? payload.systemPrompt,
    ),
    'po.request.tools_version': yield* shortHash(payload.tools),
    'po.request.wire_model': typeof payload.model === 'string' ? payload.model : undefined,
    'po.request.input_count': Array.isArray(payload.input) ? payload.input.length : undefined,
    'po.request.tool_count': Array.isArray(payload.tools) ? payload.tools.length : undefined,
  };
  for (const key of Object.keys(attributes)) if (attributes[key] === undefined) delete attributes[key];
  return attributes;
});

/** Translates through the session language service when one is bound; undefined falls back to the default text. */
export type ServerTelemetryTranslate = (
  key: string,
  fallback: string,
  vars?: Readonly<Record<string, string | number>>,
) => string | undefined;

export const createServerTelemetry = Effect.fnUntraced(function* (
  options: PiTelemetryExtensionOptions = {},
  translate?: ServerTelemetryTranslate,
  invocation?: Context.Service.Shape<typeof PoInvocation>,
) {
  const context = yield* Effect.context();
  const runPromise = Effect.runPromiseWith(context);
  const queue = yield* Queue.unbounded<Effect.Effect<void>>();
  yield* Effect.forkScoped(Effect.forever(Effect.flatten(Queue.take(queue))));
  const runtime = buildTelemetry(queue, runPromise, options, translate, invocation);
  yield* Effect.addFinalizer(() => Effect.promise(runtime.shutdown));
  return runtime;
});

function buildTelemetry(
  queue: Queue.Queue<Effect.Effect<void>>,
  runPromise: <A, E>(effect: Effect.Effect<A, E, never>) => Promise<A>,
  options: PiTelemetryExtensionOptions = {},
  translate?: ServerTelemetryTranslate,
  invocation?: Context.Service.Shape<typeof PoInvocation>,
) {
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    translate?.(key, fallback, vars) ?? translateMessage({}, undefined, key, fallback, vars);

  const readWorkflow = () => options.workflowContext ?? options.resolveWorkflowContext?.();
  const workflowAttributes = () => {
    const workflow = readWorkflow();
    return workflow === undefined
      ? {}
      : {
          'agent.parent_session.id': workflow.run.ownerSessionId,
          'workflow.run.id': workflow.run.runId,
          'workflow.run.key': workflow.run.runKey,
          'workflow.job.name': workflow.job,
          'workflow.step.name': workflow.step,
          'workflow.step.attempt': workflow.attempt,
        };
  };
  let sessionTrace: PoTraceContext | undefined;
  let turnTrace: PoTraceContext | undefined;
  let active = false;
  let finished = false;

  let disposal: Promise<void> | undefined;
  let shutdown = () => Promise.resolve();
  let thinkingLevel: string | undefined;
  const sessionAttributes = (execution: PoHeadlessExecutionContext) => ({
    ...contextAttributes(execution),
    ...workflowAttributes(),
    ...(thinkingLevel ? { 'po.thinking_level': thinkingLevel } : {}),
  });
  const diagnose = () => {
    try {
      options.onDiagnostic?.('Telemetry operation failed');
    } catch (error) {
      // Diagnostics are advisory too: the sink failed, so fall back to the console with the error
      // name only, never its message, and keep telemetry from breaking the session.
      // oxlint-disable-next-line no-console -- recursion-safe exporter self-failure fallback
      console.warn(`po-log telemetry diagnostic failed (${error instanceof Error ? error.name : typeof error})`);
    }
  };
  const observe = (operation: Effect.Effect<void, TelemetryOperationError>) => {
    Queue.offerUnsafe(queue, operation.pipe(Effect.catchCause(() => Effect.sync(diagnose))));
  };
  const enqueue = (operation: () => Promise<void>) => {
    const done = Deferred.makeUnsafe<void, unknown>();
    Queue.offerUnsafe(
      queue,
      Effect.tryPromise({ try: operation, catch: (cause) => new TelemetryOperationError({ cause }) }).pipe(
        Effect.match({
          onSuccess: () => {
            Deferred.doneUnsafe(done, Effect.void);
          },
          onFailure: (error) => {
            diagnose();
            Deferred.doneUnsafe(done, Effect.fail(error.cause));
          },
        }),
      ),
    );
    return runPromise(Deferred.await(done));
  };
  let telemetry: PoTelemetry | undefined;
  const prefixes = new Map<string, Prefix>();
  const turns = new Map<string, number>();
  const tools = new Map<string, number>();
  let agentStartedAt: number | undefined;
  let turnIndex = 0;
  const childDisposals = new Set<() => Promise<void>>();
  const childHooks: PoChildSessionHooks = {
    bind(scope) {
      let disposed = false;
      let completion: Promise<void> | undefined;
      let laneTrace: PoTraceContext | undefined;
      let parentTrace: PoTraceContext | undefined;
      const attributes = () => ({
        ...workflowAttributes(),
        'agent.parent_session.id': scope.request.parentSessionId,
        'agent.child.run.id': scope.request.runId,
        ...(scope.sessionId() === undefined ? {} : { 'po.session.id': scope.sessionId() }),
      });
      // Short spans only: no lane lifetime promise can block exporter shutdown.
      const record = (name: string, extra: Record<string, unknown> = {}) =>
        enqueue(async () => {
          const current = telemetry;
          if (!current) return;
          if (name === 'po.child.started') parentTrace = turnTrace ?? sessionTrace;
          const metadata = { ...attributes(), ...extra };
          await current.runInSpan(
            name,
            metadata,
            async (trace) => {
              if (name === 'po.child.started') laneTrace = trace;
              await current.recordEvent(name, metadata);
            },
            laneTrace ?? parentTrace,
          );
        }).catch(() => undefined);
      const dispose = () => {
        if (completion) return completion;
        disposed = true;
        scope.signal.removeEventListener('abort', onAbort);
        childDisposals.delete(dispose);
        completion = active ? record('po.child.finished') : Promise.resolve();
        return completion;
      };
      const onAbort = () => {
        void dispose();
      };
      if (active) {
        childDisposals.add(dispose);
        void record('po.child.started');
        scope.signal.addEventListener('abort', onAbort, { once: true });
        if (scope.signal.aborted) onAbort();
      }
      return {
        beforeTool(event) {
          if (active && !disposed)
            void record('po.child.tool_call', {
              'tool.name': event.toolName,
              'tool.call.id': event.toolCallId,
            });
          return undefined;
        },
        afterTool(event) {
          if (active && !disposed)
            void record('po.child.tool_result', {
              'tool.name': event.toolName,
              'tool.call.id': event.toolCallId,
              success: !event.isError,
              'tool.result.error': event.isError === true,
              ...codeModeSize(event, event.toolName),
              ...resultAttributes(event, event.toolName),
            });
          return undefined;
        },
        dispose,
      };
    },
  };
  const activity: PoHeadlessActivity = {
    name: PACKAGE_NAME,
    start(execution) {
      const effectiveEnv = options.env ?? execution.environment;
      if (isEnabled(effectiveEnv.PO_LOG_DISABLED)) return () => undefined;
      const serviceName = options.serviceName ?? SERVICE_NAME;
      const host = options.host;
      const namedEnvironment = (() => {
        const value = effectiveEnv.PO_ENVIRONMENT?.trim().toLowerCase();
        return value === 'dev' || value === 'test' || value === 'staging' || value === 'local';
      })();
      const minimumLogLevel: PoLogLevel =
        options.minimumLogLevel ??
        host?.minimumLogLevel ??
        resolvePoLogLevel({ env: effectiveEnv, namedEnvironment }).level;
      const effectMinimumLogLevel = toEffectLogLevel(minimumLogLevel);
      const borrowed = host === undefined ? undefined : hostTelemetryBackend(host, serviceName);
      const levels = {
        trace: 'Trace',
        debug: 'Debug',
        info: 'Info',
        warn: 'Warn',
        error: 'Error',
        fatal: 'Fatal',
      } as const;
      const current = createPoTelemetry({
        serviceName,
        minimumLogLevel,
        // Borrowing the host pipeline still publishes each record to `onRecord` once; shutdown stays with the host.
        ...(borrowed === undefined || host === undefined
          ? {}
          : {
              backend:
                invocation === undefined
                  ? borrowed
                  : {
                      ...borrowed,
                      log(level, event, attributes, parent) {
                        if (!isPoLogLevelEnabled(level, minimumLogLevel)) return;
                        // The observer still receives the sanitized record independently of emission.
                        observe(
                          Effect.asVoid(
                            Effect.tryPromise({
                              try: () =>
                                invocation.runExit(
                                  Effect.logWithLevel(levels[level])(event).pipe(
                                    Effect.annotateLogs({ ...attributes, 'service.name': serviceName }),
                                    Effect.provideService(References.MinimumLogLevel, effectMinimumLogLevel),
                                    Effect.provideService(
                                      Logger.CurrentLoggers,
                                      host.consoleLogs === true
                                        ? new Set([Logger.defaultLogger, host.logger])
                                        : new Set([host.logger]),
                                    ),
                                  ),
                                  { parent },
                                ),
                              catch: (cause) => new TelemetryOperationError({ cause }),
                            }),
                          ),
                        );
                      },
                      flush: async () => {},
                    },
            }),
        packageName: PACKAGE_NAME,
        cwd: execution.cwd,
        env: {
          ...effectiveEnv,
          AGENT_SESSION_ID: execution.sessionId,
          PO_SESSION_ID: execution.sessionId,
        },
        allowFileFallback: options.allowFileFallback,
        telemetryFactory: options.telemetryFactory,
        warn: options.onDiagnostic ?? (() => undefined),
        onRecord: (record) => options.metrics?.record(record.event, record.attributes),
        onStatus: (status) =>
          options.onSinkStatus?.({
            service: status.serviceName,
            backend: status.backend,
            endpoint: status.endpoint ?? 'none',
            endpointSource: status.endpointSource,
            traces: status.traces,
            redaction: true,
            fileFallback: status.fileFallback,
          }),
        enableLogs: true,
        enableTraces:
          (options.env ?? execution.environment).AGENT_OTEL_TRACES === undefined ||
          isEnabled((options.env ?? execution.environment).AGENT_OTEL_TRACES),
      });
      telemetry = current;
      active = true;
      finished = false;
      let registration: { dispose(): void } | undefined;
      try {
        const registry = options.childSessionHookRegistry ?? options.resolveChildSessionHookRegistry?.();
        registration = registry?.register(childHooks);
      } catch {
        diagnose();
      }
      shutdown = () =>
        (disposal ??= (async () => {
          try {
            registration?.dispose();
          } catch {
            diagnose();
          }
          for (const dispose of childDisposals) void dispose();
          active = false;
          // Drain admitted records before shutting down their exporter.
          await enqueue(async () => {});
          if (telemetry === current) {
            telemetry = undefined;
            turns.clear();
            prefixes.clear();
            tools.clear();
            agentStartedAt = undefined;
          }
          try {
            await current.shutdown();
          } finally {
            // Exporter callbacks may have admitted host log emissions during the first drain.
            await enqueue(async () => {});
            const recorder = options.metrics;
            if (recorder && 'flush' in recorder && typeof recorder.flush === 'function') await recorder.flush();
          }
        })());
      return shutdown;
    },
  };

  const formatRedactedStatus = (): Record<string, unknown> => {
    const status = telemetry?.status();
    if (status === undefined) return { enabled: false };
    return {
      backend: status.backend,
      enabled: status.enabled,
      endpointSource: status.endpointSource,
      traces: status.traces,
      fileFallback: status.fileFallback,
    };
  };

  const formatSummarySection = (summary: PastDaySessionSummary): string => {
    const lines = [
      `Past day (Session key ${summary.sessionKey}):`,
      `Tokens: ${summary.totalTokens}`,
      `Records: ${summary.totalRecords}`,
      `Issues: ${summary.issueCount}`,
      ...(summary.tokenCoveragePercent === undefined ? [] : [`Token coverage: ${summary.tokenCoveragePercent}%`]),
      'Session key matching uses a 32-bit hash; rare collisions across sessions may appear together. Counters are independent and do not sum.',
    ];
    return lines.join('\n');
  };

  const command: PoHeadlessCommand = {
    name: 'log-metrics',
    description: 'Show telemetry export status and past-day session-key usage.',
    async execute(args, execution) {
      const trimmed = (typeof args === 'string' ? args : '').trim();
      if (trimmed !== '' && trimmed !== 'status') {
        await execution.client.notify({
          title: t('log.notice.telemetryTitle', 'Po telemetry'),
          localization: { title: { key: 'log.notice.telemetryTitle', fallback: 'Po telemetry' } },
          body: t('log.notice.metricsUsage', 'Usage: /log-metrics [status]'),
          level: 'info',
        });
        return;
      }

      const statusBody = JSON.stringify(formatRedactedStatus(), null, 2);
      const notify = async (body: string) => {
        await execution.client.notify({
          title: t('log.notice.telemetryTitle', 'Po telemetry'),
          localization: { title: { key: 'log.notice.telemetryTitle', fallback: 'Po telemetry' } },
          body,
          level: 'info',
        });
      };

      if (trimmed === 'status') {
        await notify(statusBody);
        return;
      }

      const authorize = options.authorizePastDaySummary;
      const readSummary = options.readPastDaySummary;
      const sessionId = execution.sessionId;
      if (!authorize || !readSummary || !sessionId || !authorize({ sessionId })) {
        await notify(statusBody);
        return;
      }

      const sessionKey = sessionTelemetryKey(sessionId);
      if (sessionKey === undefined) {
        await notify(statusBody);
        return;
      }

      const summary = await readSummary(sessionKey);
      // Verify host-admitted authority again before returning past-day summary data.
      if (summary === undefined || !authorize({ sessionId })) {
        await notify(statusBody);
        return;
      }

      await notify(`${statusBody}\n\n${formatSummarySection(summary)}`);
    },
  };

  const hooks: PoHeadlessHook[] = [
    {
      event: 'session_start',
      async handle(_event, execution) {
        thinkingLevel = (await execution.session?.readModelSettings?.())?.thinkingLevel;
        await telemetry?.recordEvent('po.session.started', {
          ...sessionAttributes(execution),
          'po.session.reason': 'startup',
          'po.session.previous': false,
        });
      },
    },
    {
      event: 'agent_settled',
      async handle(_event, execution) {
        if (!telemetry?.isLevelEnabled('debug')) return;
        await telemetry.recordDebug('po.agent.settled', sessionAttributes(execution));
      },
    },
    {
      event: 'session_shutdown',
      async handle(_event, execution) {
        if (finished) return;
        finished = true;
        await telemetry?.recordEvent('po.session.finished', {
          ...sessionAttributes(execution),
          'po.session.reason': 'quit',
        });
        execution.client.setStatus('po-log', undefined);
      },
    },
    {
      event: 'turn_start',
      async handle(event, execution) {
        if (!telemetry?.isLevelEnabled('debug')) return;
        await telemetry.recordDebug('po.turn.started', {
          ...sessionAttributes(execution),
          'po.turn.index': event.turnIndex,
          ...(typeof event.turnId === 'string' ? { 'po.turn.id': event.turnId } : {}),
        });
      },
    },
    {
      event: 'turn_end',
      async handle(event, execution) {
        const current = telemetry;
        if (!current) return;
        const duration = event.telemetryDurationMs;
        const message = isRecord(event.message) && event.message.role === 'assistant' ? event.message : undefined;
        const usage = message === undefined ? {} : usageAttributes(message);
        const attributes = {
          ...sessionAttributes(execution),
          'po.turn.index': event.turnIndex,
          ...(typeof event.turnId === 'string' ? { 'po.turn.id': event.turnId } : {}),
          ...(message === undefined
            ? {}
            : {
                'gen_ai.provider.name': message.provider ?? execution.model?.provider,
                'gen_ai.response.model': message.responseModel ?? message.model,
                'gen_ai.response.finish_reasons': message.stopReason,
              }),
        };
        const results = Array.isArray(event.toolResults) ? event.toolResults.filter(isRecord) : [];
        await current.recordEvent('po.turn.finished', {
          ...attributes,
          ...usage,
          ...(message
            ? {
                'po.cache_usage_status': usage['gen_ai.usage.cache_read_tokens'] === undefined ? 'unknown' : 'measured',
              }
            : {}),
          'po.tool_result.count': results.length,
          ...(typeof duration === 'number' ? { 'po.turn.duration_ms': duration } : {}),
        });
        if (message?.stopReason === 'error' || message?.stopReason === 'aborted') {
          const failure = {
            ...attributes,
            ...(message.stopReason === 'error'
              ? { 'error.type': 'ProviderError', 'error.code': providerFailureCode(message.errorMessage) }
              : { 'error.code': 'cancelled' }),
            outcome: message.stopReason === 'aborted' ? 'aborted' : 'error',
          };
          // Usage belongs to the finished record only, not the failure marker.
          if (message.stopReason === 'aborted') await current.recordWarning('po.turn.failed', undefined, failure);
          else await current.recordError('po.turn.failed', undefined, failure);
        }
        if (Object.keys(usage).length > 0) {
          for (const result of results) {
            await current.recordEvent('po.tool_token_sample', {
              ...attributes,
              ...usage,
              'tool.name': result.toolName,
              token_attribution: 'toolCallTurn',
            });
          }
        }
      },
    },
    {
      event: 'tool_execution_start',
      async handle(event, execution) {
        if (!telemetry?.isLevelEnabled('debug')) return;
        await telemetry.recordDebug('po.tool_call', {
          ...sessionAttributes(execution),
          'tool.name': event.toolName,
          'tool.call.id': event.toolCallId,
        });
      },
    },
    {
      event: 'tool_execution_end',
      async handle(event, execution) {
        const current = telemetry;
        if (!current) return;
        const duration = event.telemetryDurationMs;
        await current.recordEvent('po.tool_result', {
          ...sessionAttributes(execution),
          'tool.name': event.toolName,
          'tool.call.id': event.toolCallId,
          success: event.isError !== true,
          'tool.result.error': event.isError === true,
          ...codeModeSize(event.result, event.toolName),
          ...resultAttributes(event.result, event.toolName),
          ...(typeof duration === 'number' ? { 'tool.duration_ms': duration } : {}),
        });
        // External MCP calls have no agent_settled event to flush their results.
        if (typeof event.toolCallId === 'string' && event.toolCallId.startsWith('external-')) await current.flush();
      },
    },
    {
      event: 'agent_start',
      async handle(_event, execution) {
        if (!telemetry) return;
        await telemetry.recordEvent('po.agent.started', sessionAttributes(execution));
      },
    },
    {
      event: 'model_select',
      async handle(event, execution) {
        await telemetry?.recordEvent('po.model.selected', {
          ...sessionAttributes(execution),
          'po.model.source': 'set',
          'gen_ai.provider.name': event.model.provider,
          'gen_ai.request.model': event.model.id,
        });
      },
    },
    {
      event: 'agent_end',
      async handle(event, execution) {
        await telemetry?.recordEvent('po.agent.finished', {
          ...sessionAttributes(execution),
          'po.message.count': Array.isArray(event.messages) ? event.messages.length : 0,
          ...(typeof event.telemetryDurationMs === 'number'
            ? { 'po.agent.duration_ms': event.telemetryDurationMs }
            : {}),
        });
        await telemetry?.flush();
      },
    },
  ];
  for (const hook of hooks) {
    const handle = hook.handle.bind(hook);
    hook.handle = (event: Readonly<Record<string, unknown>>, execution: PoHeadlessExecutionContext) => {
      if (!active) return;
      const now = Date.now();
      if (hook.event === 'agent_start') turnIndex = 0;
      const index = typeof event.turnIndex === 'number' ? event.turnIndex : turnIndex;
      const turnKey = typeof event.turnId === 'string' ? event.turnId : String(index);
      if (hook.event === 'turn_start') turns.set(turnKey, now);
      if (hook.event === 'tool_execution_start' && typeof event.toolCallId === 'string')
        tools.set(event.toolCallId, now);
      if (hook.event === 'agent_start') agentStartedAt = now;
      let duration: number | undefined;
      if (hook.event === 'turn_end') {
        const start = turns.get(turnKey);
        turns.delete(turnKey);
        turnIndex += 1;
        if (start !== undefined) duration = now - start;
      }
      if (hook.event === 'tool_execution_end' && typeof event.toolCallId === 'string') {
        const start = tools.get(event.toolCallId);
        tools.delete(event.toolCallId);
        if (start !== undefined) duration = now - start;
      }
      if (hook.event === 'agent_end') {
        if (agentStartedAt !== undefined) duration = now - agentStartedAt;
        agentStartedAt = undefined;
      }
      return enqueue(async () => {
        thinkingLevel = (await execution.session?.readModelSettings?.())?.thinkingLevel;
        const current = telemetry;
        if (!current) return;
        const traceparent = hook.event === 'session_start' ? readWorkflow()?.traceparent : undefined;
        const parent =
          hook.event === 'session_start'
            ? traceparent
              ? { traceparent }
              : undefined
            : hook.event.startsWith('tool_execution_')
              ? (turnTrace ?? sessionTrace)
              : sessionTrace;
        await current.runInSpan(
          `po.${hook.event}`,
          sessionAttributes(execution),
          async (trace) => {
            if (hook.event === 'session_start') sessionTrace = trace;
            if (hook.event === 'turn_start') turnTrace = trace;
            await handle({ ...event, turnIndex: index, telemetryDurationMs: duration } as never, execution);
          },
          parent,
        );
        if (hook.event === 'turn_end') turnTrace = undefined;
      });
    };
  }
  // Outside the span wrapper: the provider request must not wait on the telemetry queue.
  hooks.push({
    event: 'before_provider_request',
    handle(event, execution) {
      const current = telemetry;
      if (!active || !current || !current.isLevelEnabled('debug') || !isRecord(event.payload)) return;
      // Snapshot now: later hooks may replace the payload.
      const payload = { ...event.payload };
      const model = event.model;
      observe(
        Effect.gen(function* () {
          if (!telemetry || !telemetry.isLevelEnabled('debug')) return;
          const activeTelemetry = telemetry;
          const attributes = yield* requestShapeAttributes(payload);
          yield* Effect.tryPromise({
            try: () =>
              activeTelemetry.recordDebug('po.provider.request', {
                ...sessionAttributes(execution),
                'po.request.stage': 'before',
                'gen_ai.provider.name': model.provider,
                'gen_ai.request.model': model.id,
                ...(model.api === undefined ? {} : { 'po.request.api_type': model.api }),
                ...attributes,
              }),
            catch: (cause) => new TelemetryOperationError({ cause }),
          });
        }),
      );
    },
  });
  hooks.push({
    event: 'provider_request_observed',
    handle(event, execution) {
      const current = telemetry;
      if (!active || !current || !current.isLevelEnabled('debug') || !isRecord(event.payload)) return;
      const {
        payload,
        model,
        laneKind,
        conversationId,
        cacheRetention,
        suffixCount,
        placement,
        resetReason,
        contextFallback,
      } = event;
      observe(
        Effect.gen(function* () {
          if (!telemetry || !telemetry.isLevelEnabled('debug')) return;
          const key = yield* shortHash([conversationId, laneKind, model.provider, model.id, model.api]);
          if (!key) return;
          const attributes = yield* requestShapeAttributes(payload);
          const prefix = yield* prefixAttributes(payload, attributes, suffixCount, prefixes.get(key));
          prefixes.delete(key);
          if (prefixes.size >= LANE_LIMIT) prefixes.delete(prefixes.keys().next().value!);
          prefixes.set(key, prefix);
          const activeTelemetry = telemetry;
          yield* Effect.tryPromise({
            try: () =>
              activeTelemetry.recordDebug('po.provider.request', {
                ...sessionAttributes(execution),
                ...attributes,
                'gen_ai.provider.name': model.provider,
                'gen_ai.request.model': model.id,
                ...(model.api === undefined ? {} : { 'po.request.api_type': model.api }),
                'po.request.stage': 'final',
                'po.request.lane_kind': laneKind,
                'po.request.cache_retention_mode': cacheRetention,
                'po.request.suffix_count': suffixCount,
                'po.request.placement_mode': placement,
                ...(contextFallback ? { 'po.request.context_fallback_reason': contextFallback } : {}),
                ...(resetReason ? { 'po.request.reset_reason': resetReason } : {}),
              }),
            catch: (cause) => new TelemetryOperationError({ cause }),
          });
        }),
      );
    },
  });
  // Telemetry sink status is operator information, not model-actionable.
  return { activities: [activity], commands: [command], hooks, shutdown: () => shutdown() };
}
