import type {
  PoHubChannelHost,
  PoHubChannelSource,
  PoHubSessionScope,
  PoHubChannel,
} from '@agimon-ai/po-core/hubChannel';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, type Context, Effect, Exit } from 'effect';

import { AuthorTransportError } from '../../dataTypes/AuthorTransportError';
import { AUTHOR_ALIAS_PATTERN } from '../../schemas/authorTools';
import { routes } from '../../types/apiRoutes';
import { API_BASE_PATH } from '../../types/authorApi';
import {
  AUTHOR_MAX_CANVASES,
  authorCanvasesFrame,
  authorChannelType,
  type AuthorBrowserMessage,
  type AuthorCanvasesMessage,
  type AuthorHubMessage,
  type AuthorOpenCanvas,
} from '../../types/webAuthor';

/**
 * Which route carries each message the browser sends.
 *
 * The paths come from the package's one route table, so the hub cannot address
 * a bridge route the session no longer serves. `release` is absent because it
 * is answered by the disconnect route rather than one of its own.
 */
const BRIDGE_ROUTE: Readonly<Record<Exclude<AuthorBrowserMessage['kind'], 'release'>, string>> = {
  register: routes.bridgeRegister.path,
  catalog: routes.bridgeCatalog.path,
  result: routes.bridgeResult.path,
  cancelled: routes.bridgeCancelled.path,
};

interface Binding {
  alias: string;
  scope: PoHubSessionScope;
  connectionId: string;
  generation: number;
  ownerToken: string;
  poll?: AbortController;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function browserMessage(value: unknown): AuthorBrowserMessage | undefined {
  if (
    !isRecord(value) ||
    typeof value.kind !== 'string' ||
    typeof value.alias !== 'string' ||
    !AUTHOR_ALIAS_PATTERN.test(value.alias)
  )
    return undefined;
  if (!['register', 'release', 'catalog', 'result', 'cancelled'].includes(value.kind)) return undefined;
  return value as unknown as AuthorBrowserMessage;
}

/** The session's open canvases, or undefined when the frame is not a bounded list of valid aliases, paths and types. */
function openCanvases(value: unknown): AuthorOpenCanvas[] | undefined {
  if (!isRecord(value) || !Array.isArray(value.canvases) || value.canvases.length > AUTHOR_MAX_CANVASES)
    return undefined;
  const canvases: AuthorOpenCanvas[] = [];
  for (const entry of value.canvases as unknown[]) {
    if (
      !isRecord(entry) ||
      typeof entry.alias !== 'string' ||
      !AUTHOR_ALIAS_PATTERN.test(entry.alias) ||
      typeof entry.path !== 'string' ||
      entry.path === '' ||
      typeof entry.type !== 'string' ||
      entry.type === ''
    )
      return undefined;
    canvases.push({ alias: entry.alias, path: entry.path, type: entry.type });
  }
  return canvases;
}

async function responsePayload(response: Response): Promise<AuthorHubMessage> {
  const value = (await response.json()) as unknown;
  if (response.ok) return value as AuthorHubMessage;
  const reason =
    isRecord(value) && typeof value.error === 'string' ? value.error : `Author bridge HTTP ${response.status}`;
  return { kind: 'rejected', reason };
}

const asError = (cause: unknown) =>
  new AuthorTransportError({ message: cause instanceof Error ? cause.message : String(cause), cause });

export function createAuthorChannel(
  invocation: Context.Service.Shape<typeof PoInvocation>,
  bridgeScope?: AuthorCanvasesMessage['bridgeScope'],
): PoHubChannel {
  const bindings = new Map<string, Binding>();
  // Keep the latest open-canvas snapshot alongside bindings so targeted replies cannot coalesce it away.
  const latest = new Map<string, AuthorCanvasesMessage>();
  let host: PoHubChannelHost | undefined;
  let closed = false;
  const keyOf = (sessionId: string, connectionId: string, alias: string): string =>
    `${sessionId}\0${connectionId}\0${alias}`;
  const send = (scope: PoHubSessionScope, path: string, value: Record<string, unknown>) =>
    Effect.tryPromise({
      try: (signal) =>
        host!.requestSessionApi(scope, {
          basePath: API_BASE_PATH,
          path,
          method: 'POST',
          body: JSON.stringify(value),
          signal,
        }),
      catch: asError,
    });
  // po.channels keeps only the latest payload and drops an unchanged one, so an identical lease renewal
  // would never reach the browser and its lease would lapse. The sequence makes every frame distinct.
  let sequence = 0;
  const withLatestCanvases = (sessionId: string, payload: AuthorHubMessage): AuthorHubMessage => {
    const snapshot = latest.get(sessionId);
    if (snapshot === undefined) return payload;
    return {
      ...payload,
      canvases: snapshot.canvases,
      ...(snapshot.bridgeScope ? { bridgeScope: snapshot.bridgeScope } : {}),
    };
  };
  const publish = (binding: Binding, payload: AuthorHubMessage): boolean =>
    host?.publishToConnection?.(binding.connectionId, binding.scope.sessionId, {
      ...withLatestCanvases(binding.scope.sessionId, payload),
      alias: binding.alias,
      seq: ++sequence,
    }) ?? false;

  const run = (program: Effect.Effect<unknown, AuthorTransportError>, signal?: AbortSignal) => {
    void invocation.runExit(program, { signal }).then((exit) => {
      if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
        const error = Cause.squash(exit.cause);
        host?.onNotice(error instanceof Error ? error.message : String(error));
      }
    });
  };
  const exchange = (scope: PoHubSessionScope, path: string, value: Record<string, unknown>) =>
    Effect.gen(function* () {
      const response = yield* send(scope, path, value);
      return yield* Effect.tryPromise({ try: () => responsePayload(response), catch: asError });
    });
  const poll = (binding: Binding) => {
    const controller = new AbortController();
    binding.poll = controller;
    const delivery = Effect.gen(function* () {
      while (!controller.signal.aborted) {
        const payload = yield* exchange(binding.scope, routes.bridgeNext.path, {
          alias: binding.alias,
          bindingId: binding.connectionId,
          generation: binding.generation,
          ownerToken: binding.ownerToken,
        });
        if (controller.signal.aborted || !publish(binding, payload) || payload.kind === 'rejected') return;
      }
    });
    run(
      delivery.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (binding.poll === controller) binding.poll = undefined;
          }),
        ),
      ),
      controller.signal,
    );
  };

  type Lease = Pick<Binding, 'scope' | 'alias' | 'connectionId' | 'generation'>;
  const pending = new Set<Lease & { register: boolean; controller: AbortController }>();
  const disconnect = (lease: Lease) =>
    run(
      send(lease.scope, routes.bridgeDisconnect.path, {
        alias: lease.alias,
        bindingId: lease.connectionId,
        generation: lease.generation,
      }),
    );
  const remove = (matches: (lease: Lease) => boolean) => {
    // A register may already have acquired ownership before its response arrives.
    for (const request of pending) {
      if (!matches(request)) continue;
      pending.delete(request);
      request.controller.abort();
      const current = bindings.get(keyOf(request.scope.sessionId, request.connectionId, request.alias));
      if (request.register && current?.generation !== request.generation) disconnect(request);
    }
    for (const [key, binding] of bindings) {
      if (!matches(binding)) continue;
      bindings.delete(key);
      binding.poll?.abort();
      disconnect(binding);
    }
  };
  const channel: PoHubChannel = {
    frameType: authorChannelType,
    lifecycle: 'hub',
    receiveWithoutSubscription: true,
    start(channelHost) {
      host = channelHost;
      // The session server publishes its open canvases; every browser of the session gets the latest on subscribe.
      const subscriptions = new Map<string, () => void>();
      const source: PoHubChannelSource = {
        payloadFor: (scope) => latest.get(scope.sessionId),
        sessionAdded(scope) {
          subscriptions.get(scope.sessionId)?.();
          latest.delete(scope.sessionId);
          const unsubscribe = channelHost.directEvents.subscribe(
            authorCanvasesFrame,
            scope.sessionId,
            (payload) => {
              const canvases = openCanvases(payload);
              if (canvases === undefined) return;
              const message: AuthorCanvasesMessage = {
                kind: 'canvases',
                canvases,
                ...(bridgeScope ? { bridgeScope } : {}),
              };
              latest.set(scope.sessionId, message);
              channelHost.publish(scope.sessionId, message);
            },
            { replayLatest: true },
          );
          subscriptions.set(scope.sessionId, unsubscribe);
        },
        sessionRemoved(sessionId) {
          subscriptions.get(sessionId)?.();
          subscriptions.delete(sessionId);
          latest.delete(sessionId);
          remove((binding) => binding.scope.sessionId === sessionId);
        },
        close() {
          closed = true;
          for (const unsubscribe of subscriptions.values()) unsubscribe();
          subscriptions.clear();
          latest.clear();
          remove(() => true);
        },
      };
      return source;
    },
    receive(scope, payload, connection) {
      const message = browserMessage(payload);
      if (message === undefined || host === undefined || closed) return;
      const key = keyOf(scope.sessionId, connection.connectionId, message.alias);
      const previous = bindings.get(key);
      if (message.kind === 'release') {
        remove(
          (lease) =>
            keyOf(lease.scope.sessionId, lease.connectionId, lease.alias) === key &&
            lease.generation === message.generation,
        );
        return;
      }
      const request = {
        scope,
        connectionId: connection.connectionId,
        alias: message.alias,
        generation: message.generation,
        register: message.kind === 'register',
        controller: new AbortController(),
      };
      pending.add(request);
      const receive = Effect.gen(function* () {
        const reply = yield* exchange(scope, BRIDGE_ROUTE[message.kind], {
          ...message,
          bindingId: connection.connectionId,
        });
        if (request.controller.signal.aborted) return;
        if (reply.kind === 'accepted') {
          const current = bindings.get(key);
          if (current?.generation === reply.generation && current.ownerToken === reply.ownerToken) {
            publish(current, reply);
            if (current.poll === undefined) poll(current);
            return;
          }
          const binding: Binding = {
            alias: message.alias,
            scope,
            connectionId: connection.connectionId,
            generation: reply.generation,
            ownerToken: reply.ownerToken,
          };
          current?.poll?.abort();
          bindings.set(key, binding);
          publish(binding, reply);
          poll(binding);
        } else if (reply.kind === 'rejected') {
          if (previous !== undefined) publish(previous, reply);
          else
            host?.publishToConnection?.(connection.connectionId, scope.sessionId, {
              ...withLatestCanvases(scope.sessionId, reply),
              alias: message.alias,
              seq: ++sequence,
            });
        }
      });
      run(receive.pipe(Effect.ensuring(Effect.sync(() => pending.delete(request)))), request.controller.signal);
    },
    disconnected(connection) {
      remove((binding) => binding.connectionId === connection.connectionId);
    },
  };
  return channel;
}
