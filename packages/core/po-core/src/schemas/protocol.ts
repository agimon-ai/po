import { isPoProtocolError, RELOADING } from '@agimon-ai/po-contract';
import { Context, Effect, References } from 'effect';
import { type Static, type TSchema, Type } from 'typebox';
import { Check, Errors } from 'typebox/value';

import type { PoBoundaryFailure } from '../dataTypes/effectBoundaryErrors';
import { PluginRetiredError } from '../dataTypes/effectErrors';
import { PoProtocolError, PoProtocolValidationError } from '../dataTypes/protocolErrors';
import { poBoundaryFailure, runPoBoundaryPromise } from './effectBoundary';
export { PoProtocolError, PoProtocolValidationError } from '../dataTypes/protocolErrors';

export const PO_PROTOCOL_ERROR_CODE = {
  aborted: 'ABORTED',
  invalidMessage: 'INVALID_MESSAGE',
  providerError: 'PROVIDER_ERROR',
  timeout: 'TIMEOUT',
} as const;

const DEFAULT_PROTOCOL_TIMEOUT_MS = 5_000;
/** The text a requester sees for a provider failure that is not a `PoProtocolError`; its cause stays with the provider. */
const PROVIDER_FAILED_MESSAGE = 'The provider could not complete the request.';
const DEFAULT_DUPLICATE_WINDOW = 256;

export interface EventBusLike {
  emit(event: string, data: unknown): void;
  on(event: string, handler: (data: unknown) => void): () => void;
}

export const ProtocolErrorSchema = Type.Object(
  {
    code: Type.String({ minLength: 1 }),
    message: Type.String({ minLength: 1 }),
    retryable: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export type ProtocolErrorPayload = Static<typeof ProtocolErrorSchema>;

export interface ProtocolIdentity {
  source: string;
  sessionId: string;
}

interface ProtocolEnvelope<TPayload> extends ProtocolIdentity {
  protocol: string;
  version: 1;
  kind: string;
  messageId: string;
  correlationId?: string;
  payload: TPayload;
}

export interface NotificationDefinition<TPayload extends TSchema> {
  channel: string;
  kind: string;
  payload: TPayload;
}

export interface RequestReplyDefinition<TRequest extends TSchema, TResponse extends TSchema> {
  requestChannel: string;
  responseChannel: string;
  errorChannel: string;
  requestKind: string;
  responseKind: string;
  request: TRequest;
  response: TResponse;
}

export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Ignore correlated replies from any source except this exact provider. */
  expectedSource?: string;
}

export interface ProtocolRuntimeOptions extends ProtocolIdentity {
  bus: EventBusLike;
  defaultTimeoutMs?: number;
  createMessageId?: () => string;
  duplicateWindow?: number;
  /** Receives a provider failure that is not a `PoProtocolError`; requesters only see a fixed message. */
  logContext?: Context.Context<never>;
  onError?: (error: unknown) => void;
}

export interface ProtocolRuntime {
  notify<TPayload extends TSchema>(definition: NotificationDefinition<TPayload>, payload: Static<TPayload>): void;
  onNotification<TPayload extends TSchema>(
    definition: NotificationDefinition<TPayload>,
    handler: (payload: Static<TPayload>, identity: ProtocolIdentity) => void | Promise<void>,
  ): () => void;
  request<TRequest extends TSchema, TResponse extends TSchema>(
    definition: RequestReplyDefinition<TRequest, TResponse>,
    payload: Static<TRequest>,
    options?: RequestOptions,
  ): Promise<Static<TResponse>>;
  provide<TRequest extends TSchema, TResponse extends TSchema>(
    definition: RequestReplyDefinition<TRequest, TResponse>,
    handler: (payload: Static<TRequest>, identity: ProtocolIdentity) => Static<TResponse> | Promise<Static<TResponse>>,
  ): () => void;
}

const EnvelopeBaseSchema = Type.Object(
  {
    protocol: Type.String({ minLength: 1 }),
    version: Type.Literal(1),
    kind: Type.String({ minLength: 1 }),
    messageId: Type.String({ minLength: 1 }),
    correlationId: Type.Optional(Type.String({ minLength: 1 })),
    source: Type.String({ minLength: 1 }),
    sessionId: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

function envelopeSchema<TPayload extends TSchema>(payload: TPayload) {
  return Type.Object({ ...EnvelopeBaseSchema.properties, payload }, { additionalProperties: false });
}

function protocolName(channel: string): string {
  const match = /^(po:[^:]+(?::[^:]+)*):v\d+:/.exec(channel);
  if (!match) throw new Error(`Invalid Po protocol channel: ${channel}`);
  return match[1];
}

/** Up to three field-level problems, e.g. `/ must have required properties path`. */
export function validationDetails(schema: TSchema, value: unknown): string {
  return (
    Errors(schema, value)
      // Each extra key also yields a bare `schema is false`; the additionalProperties entry names them instead.
      .filter((error) => !(error.keyword === 'boolean' && error.schemaPath.endsWith('/additionalProperties')))
      .slice(0, 3)
      .map((error) => {
        const extra =
          error.keyword === 'additionalProperties'
            ? `: ${((error.params as { additionalProperties?: string[] }).additionalProperties ?? []).join(', ')}`
            : '';
        return `${error.instancePath || '/'} ${error.message}${extra}`;
      })
      .join('; ')
  );
}

function assertValid<TSchemaValue extends TSchema>(
  channel: string,
  schema: TSchemaValue,
  value: unknown,
): asserts value is Static<TSchemaValue> {
  if (!Check(schema, value))
    throw new PoProtocolValidationError({ channel, details: validationDetails(schema, value) });
}

function asProtocolError(error: unknown, report: (error: unknown) => void): ProtocolErrorPayload {
  if (error instanceof PoProtocolError) {
    return { code: error.code, message: error.message, retryable: error.retryable };
  }
  // A provider whose plugin generation retired mid-request: the next attempt reaches the new generation.
  if (isPoProtocolError(error, RELOADING) || error instanceof PluginRetiredError) {
    return { code: RELOADING, message: error.message, retryable: true };
  }
  report(error);
  return { code: PO_PROTOCOL_ERROR_CODE.providerError, message: PROVIDER_FAILED_MESSAGE };
}

export function defineNotification<TPayload extends TSchema>(definition: {
  channel: `po:${string}:${string}:v1:${string}`;
  kind: string;
  payload: TPayload;
}): NotificationDefinition<TPayload> {
  protocolName(definition.channel);
  return definition;
}

export function defineRequestReply<TRequest extends TSchema, TResponse extends TSchema>(definition: {
  channels: {
    request: `po:${string}:${string}:v1:${string}`;
    response: `po:${string}:${string}:v1:${string}`;
    error: `po:${string}:${string}:v1:${string}`;
  };
  kinds: { request: string; response: string };
  request: TRequest;
  response: TResponse;
}): RequestReplyDefinition<TRequest, TResponse> {
  const protocol = protocolName(definition.channels.request);
  for (const channel of [definition.channels.response, definition.channels.error]) {
    if (protocolName(channel) !== protocol) throw new Error('Request/reply channels must share one protocol');
  }
  return {
    requestChannel: definition.channels.request,
    responseChannel: definition.channels.response,
    errorChannel: definition.channels.error,
    requestKind: definition.kinds.request,
    responseKind: definition.kinds.response,
    request: definition.request,
    response: definition.response,
  };
}

export const defineJob = defineRequestReply;

export function createProtocolRuntime(options: ProtocolRuntimeOptions): ProtocolRuntime {
  const timeoutDefault = options.defaultTimeoutMs ?? DEFAULT_PROTOCOL_TIMEOUT_MS;
  const duplicateWindow = options.duplicateWindow ?? DEFAULT_DUPLICATE_WINDOW;
  const report =
    options.onError ??
    ((error: unknown) =>
      Effect.runSyncWith(options.logContext ?? Context.make(References.MinimumLogLevel, 'Info'))(
        Effect.logError(`Po protocol provider ${options.source} failed:`, error),
      ));
  const createMessageId = options.createMessageId ?? (() => `${options.source}:${crypto.randomUUID()}`);

  const rethrowAsync = (error: unknown): void => {
    queueMicrotask(() => {
      throw error instanceof Error ? error : new Error(String(error));
    });
  };

  function duplicateGuard(): (messageId: string) => boolean {
    const handled = new Set<string>();
    return (messageId) => {
      if (handled.has(messageId)) return false;
      handled.add(messageId);
      if (handled.size > duplicateWindow) handled.delete(handled.values().next().value as string);
      return true;
    };
  }

  function base(channel: string, kind: string, messageId = createMessageId(), correlationId?: string) {
    return {
      protocol: protocolName(channel),
      version: 1 as const,
      kind,
      messageId,
      ...(correlationId ? { correlationId } : {}),
      source: options.source,
      sessionId: options.sessionId,
    };
  }

  return {
    notify<TPayload extends TSchema>(definition: NotificationDefinition<TPayload>, payload: Static<TPayload>) {
      assertValid(definition.channel, definition.payload, payload);
      options.bus.emit(definition.channel, { ...base(definition.channel, definition.kind), payload });
    },

    onNotification<TPayload extends TSchema>(
      definition: NotificationDefinition<TPayload>,
      handler: (payload: Static<TPayload>, identity: ProtocolIdentity) => void | Promise<void>,
    ) {
      const schema = envelopeSchema(definition.payload);
      const remember = duplicateGuard();
      return options.bus.on(definition.channel, (message) => {
        assertValid(definition.channel, schema, message);
        const envelope = message as unknown as ProtocolEnvelope<Static<TPayload>>;
        if (envelope.sessionId !== options.sessionId) return;
        if (!remember(envelope.messageId)) return;
        void Promise.resolve(handler(envelope.payload, envelope)).catch(rethrowAsync);
      });
    },

    request<TRequest extends TSchema, TResponse extends TSchema>(
      definition: RequestReplyDefinition<TRequest, TResponse>,
      payload: Static<TRequest>,
      requestOptions: RequestOptions = {},
    ) {
      assertValid(definition.requestChannel, definition.request, payload);
      const messageId = createMessageId();
      const responseSchema = envelopeSchema(definition.response);
      const errorSchema = envelopeSchema(ProtocolErrorSchema);
      return runPoBoundaryPromise(
        Effect.callback<Static<typeof definition.response>, PoBoundaryFailure>((resume) => {
          let settled = false;
          const cleanups: Array<() => void> = [];
          const cleanupAll = () => {
            for (const cleanup of cleanups.splice(0)) cleanup();
          };
          const finish = (action: () => void) => {
            if (settled) return;
            settled = true;
            cleanupAll();
            action();
          };
          const fail = (error: unknown) => finish(() => resume(Effect.fail(poBoundaryFailure(error))));
          cleanups.push(
            options.bus.on(definition.responseChannel, (message) => {
              assertValid(definition.responseChannel, responseSchema, message);
              const envelope = message as unknown as ProtocolEnvelope<Static<TResponse>>;
              if (envelope.sessionId !== options.sessionId) return;
              if (envelope.correlationId !== messageId) return;
              if (requestOptions.expectedSource && envelope.source !== requestOptions.expectedSource) return;
              finish(() => resume(Effect.succeed(envelope.payload)));
            }),
            options.bus.on(definition.errorChannel, (message) => {
              assertValid(definition.errorChannel, errorSchema, message);
              const envelope = message as unknown as ProtocolEnvelope<ProtocolErrorPayload>;
              if (envelope.sessionId !== options.sessionId) return;
              if (envelope.correlationId !== messageId) return;
              if (requestOptions.expectedSource && envelope.source !== requestOptions.expectedSource) return;
              fail(new PoProtocolError(envelope.payload));
            }),
          );
          const timer = setTimeout(
            () =>
              fail(
                new PoProtocolError({
                  code: PO_PROTOCOL_ERROR_CODE.timeout,
                  message: `Timed out waiting for ${definition.responseKind}`,
                }),
              ),
            requestOptions.timeoutMs ?? timeoutDefault,
          );
          cleanups.push(() => clearTimeout(timer));
          if (requestOptions.signal) {
            const abort = () =>
              fail(new PoProtocolError({ code: PO_PROTOCOL_ERROR_CODE.aborted, message: 'Request aborted' }));
            requestOptions.signal.addEventListener('abort', abort, { once: true });
            cleanups.push(() => requestOptions.signal?.removeEventListener('abort', abort));
            if (requestOptions.signal.aborted) {
              abort();
              return Effect.sync(cleanupAll);
            }
          }
          try {
            options.bus.emit(definition.requestChannel, {
              ...base(definition.requestChannel, definition.requestKind, messageId),
              payload,
            });
          } catch (error) {
            fail(error);
          }
          return Effect.sync(cleanupAll);
        }),
      );
    },

    provide<TRequest extends TSchema, TResponse extends TSchema>(
      definition: RequestReplyDefinition<TRequest, TResponse>,
      handler: (
        payload: Static<TRequest>,
        identity: ProtocolIdentity,
      ) => Static<TResponse> | Promise<Static<TResponse>>,
    ) {
      const requestSchema = envelopeSchema(definition.request);
      const remember = duplicateGuard();
      return options.bus.on(definition.requestChannel, (message) => {
        assertValid(definition.requestChannel, requestSchema, message);
        const envelope = message as unknown as ProtocolEnvelope<Static<TRequest>>;
        if (envelope.sessionId !== options.sessionId) return;
        if (!remember(envelope.messageId)) return;
        void Promise.resolve()
          .then(() => handler(envelope.payload, envelope))
          .then(
            (payload) => {
              assertValid(definition.responseChannel, definition.response, payload);
              options.bus.emit(definition.responseChannel, {
                ...base(definition.responseChannel, definition.responseKind, createMessageId(), envelope.messageId),
                payload,
              });
            },
            (error) => {
              options.bus.emit(definition.errorChannel, {
                ...base(definition.errorChannel, 'error', createMessageId(), envelope.messageId),
                payload: asProtocolError(error, report),
              });
            },
          );
      });
    },
  };
}
