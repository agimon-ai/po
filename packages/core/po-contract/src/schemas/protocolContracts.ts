import { Effect, Logger, References } from 'effect';
import type { Static, TSchema } from 'typebox';

import { PoProtocolError } from '../dataTypes/PoProtocolError';
import type { PoLogger } from '../services/observability/logger';

/**
 * Po's own protocol vocabulary: contracts, live values, references, links and errors. Nothing here imports Chord;
 * `services/chordAdapter` is the one module that maps these onto Chord, so a Chord release changes only the adapter.
 */

/** Name of the Po server host; every Po contract places its objects on it. */
export const PO_SERVER_HOST = 'server';

/** One method's argument and result schemas; a missing one means no arguments or a void result. */
export interface PoMethodSchemas {
  readonly args?: TSchema;
  readonly result?: TSchema;
}

export interface PoContractSpec {
  readonly version: number;
  /** String fields that select one object; each object of a contract is one set of params. */
  readonly params: Readonly<Record<string, TSchema>>;
  /** Live values the server keeps and every holder follows. */
  readonly state: Readonly<Record<string, TSchema>>;
  readonly methods: Readonly<Record<string, PoMethodSchemas>>;
}

/** A Po object type on the Po server. A changed version or schema is refused as an update-required client. */
export interface PoContract<N extends string = string, S extends PoContractSpec = PoContractSpec> {
  readonly name: N;
  readonly spec: S;
}

export function definePoContract<const N extends string, const S extends PoContractSpec>(
  name: N,
  spec: S,
): PoContract<N, S> {
  return { name, spec };
}

export type ParamsOf<C extends PoContract> = { [K in keyof C['spec']['params']]: Static<C['spec']['params'][K]> };
export type StateOf<C extends PoContract> = { [K in keyof C['spec']['state']]: Static<C['spec']['state'][K]> };
type MethodsOf<C extends PoContract> = C['spec']['methods'];
type ArgsOf<M> = M extends { readonly args: infer A extends TSchema } ? Static<A> : never;
type ResultOf<M> = M extends { readonly result: infer R extends TSchema } ? Static<R> : void;

/** A value that changes; `subscribe` hears the current value at once, then each new one. */
export interface PoLive<T> {
  readonly value: T;
  /**
   * A listener that returns a promise is not called again until it settles; values that arrive meanwhile fold
   * into one call with the newest. Returns the unsubscribe.
   */
  subscribe(listener: (value: T) => void | Promise<void>): () => void;
}

export interface PoMutableLive<T> extends PoLive<T> {
  replace(value: T): void;
  /** Applies `recipe` to a copy; a returned value replaces the copy. */
  change(recipe: (draft: T) => T | void): void;
}

/** Error sink for live-value subscriber failures: callback, PoLogger, or Effect Logger. */
export type LiveListenerErrorHandler = ((error: unknown) => void) | PoLogger | Logger.Logger<unknown, unknown>;

export interface LiveValueOptions {
  /** Optional error sink invoked when a subscriber throws or rejects. */
  readonly onListenerError?: LiveListenerErrorHandler;
}

/** A live value owned by its caller. Values are compared by identity; `change` always publishes a new copy. */
export function createLiveValue<T>(initial: T, options?: LiveValueOptions): PoMutableLive<T> {
  let current = initial;
  const listeners = new Set<(value: T) => void>();
  const replace = (value: T): void => {
    if (Object.is(value, current)) return;
    current = value;
    for (const listener of Array.from(listeners)) listener(value);
  };
  return {
    get value() {
      return current;
    },
    subscribe(listener) {
      const deliver = foldDeliveries(listener, options?.onListenerError);
      listeners.add(deliver);
      deliver(current);
      return () => {
        listeners.delete(deliver);
      };
    },
    replace,
    change(recipe) {
      const draft = structuredClone(current);
      const result = recipe(draft);
      replace(result === undefined ? draft : result);
    },
  };
}

function isPoLogger(handler: PoLogger | Logger.Logger<unknown, unknown>): handler is PoLogger {
  return 'error' in handler && typeof handler.error === 'function';
}

/** A failing listener misses that value only; later ones still reach it. */
function reportListenerFailure(handler: LiveListenerErrorHandler | undefined, error: unknown): void {
  if (handler === undefined) return;
  if (typeof handler === 'function') {
    handler(error);
    return;
  }
  if (isPoLogger(handler)) {
    handler.error('A live value listener failed', { error });
    return;
  }
  const effect = Effect.logError('A live value listener failed').pipe(
    Effect.annotateLogs({ error }),
    Effect.provideService(Logger.CurrentLoggers, new Set([handler])),
    Effect.provideService(References.MinimumLogLevel, 'Error'),
  );
  Effect.runSync(effect);
}

/** One listener's deliveries: synchronous ones run at once, a pending promise folds later values to the newest. */
export function foldDeliveries<T>(
  listener: (value: T) => void | Promise<void>,
  onError?: LiveListenerErrorHandler,
): (value: T) => void {
  let running = false;
  let pending: { value: T } | undefined;
  const listenerFailed = (error: unknown): void => reportListenerFailure(onError, error);
  const run = (value: T): void => {
    let result: void | Promise<void>;
    try {
      result = listener(value);
    } catch (error) {
      listenerFailed(error);
      return;
    }
    if (!(result instanceof Promise)) return;
    running = true;
    void result.catch(listenerFailed).finally(() => {
      running = false;
      const next = pending;
      pending = undefined;
      if (next !== undefined) run(next.value);
    });
  };
  return (value) => {
    if (running) pending = { value };
    else run(value);
  };
}

export interface PoCallOptions {
  readonly signal?: AbortSignal;
}

/** A method as a holder calls it. */
export type PoClientMethod<M> = [ArgsOf<M>] extends [never]
  ? (options?: PoCallOptions) => Promise<ResultOf<M>>
  : (args: ArgsOf<M>, options?: PoCallOptions) => Promise<ResultOf<M>>;

export type PoRefStatus = 'loading' | 'live' | 'gone';

/** What every reference has besides its contract's members. */
export interface PoRefLifecycle {
  /** `loading` until live and again while the link is down; `gone` for good, with `error`. */
  readonly status: PoRefStatus;
  readonly error: unknown;
  /** Settles once live, or rejects when the reference is gone first. */
  readonly ready: Promise<void>;
  onStatus(listener: (status: PoRefStatus) => void): () => void;
  release(): void;
}

/** A held object. A state member's `value` throws until the reference has been live once. */
export type PoRef<C extends PoContract> = { readonly [K in keyof StateOf<C>]: PoLive<StateOf<C>[K]> } & {
  readonly [K in keyof MethodsOf<C>]: PoClientMethod<MethodsOf<C>[K]>;
} & PoRefLifecycle;

/** What a server method gets besides its arguments. */
export interface PoCall<P> {
  readonly principal: P;
  /** Aborted when the caller gives up or the object ends. */
  readonly signal: AbortSignal | undefined;
}

export type PoServerMethod<M, P> = [ArgsOf<M>] extends [never]
  ? (call: PoCall<P>) => Promise<ResultOf<M>>
  : (args: ArgsOf<M>, call: PoCall<P>) => Promise<ResultOf<M>>;

/** What a factory returns: a live value per state member and a function per method. */
export type PoImplementation<C extends PoContract, P> = {
  readonly [K in keyof StateOf<C>]: PoLive<StateOf<C>[K]>;
} & { readonly [K in keyof MethodsOf<C>]: PoServerMethod<MethodsOf<C>[K], P> };

/** What a factory declares with, besides returning its members. Valid only while the factory runs. */
export interface PoServeSelf {
  /** `attach` runs once the object is live and its returned function once the object ends. */
  subscribe(attach: () => () => void): void;
  /** A resource opened once the object activates and closed when it ends; `value` is readable once it is live. */
  open<T>(open: () => Promise<T>, close: (value: T) => void | Promise<void>): { readonly value: T };
}

export type PoFactory<C extends PoContract, P> = (
  params: ParamsOf<C>,
  principal: P,
  self: PoServeSelf,
) => PoImplementation<C, P>;

/** The caller may not reach this object or run this method. */
export function poForbidden(message: string): PoProtocolError {
  return new PoProtocolError({ code: 'forbidden', message });
}

/** Whether `error` is a Po protocol error, optionally with `code`. */
export function isPoProtocolError(error: unknown, code?: string): error is PoProtocolError {
  return error instanceof PoProtocolError && (code === undefined || error.code === code);
}

/** Code a client reports when this code is older or newer than the server's contracts. */
export const UPDATE_REQUIRED = 'update_required';

/** Whether `error` means this client's code does not match the server's. Retrying cannot help, only new code can. */
export function isUpdateRequired(error: unknown): boolean {
  return isPoProtocolError(error, UPDATE_REQUIRED);
}

/** Code a server sends while the plugin behind a call is swapping generations; a later attempt may reach the new one. */
export const RELOADING = 'reloading';

/** Whether `error` means the target was reloading. Idempotent work may retry once after a short wait. */
export function isReloading(error: unknown): boolean {
  return isPoProtocolError(error, RELOADING);
}

/** An ordered channel of messages between two hosts. Po links carry UTF-8 JSON, so any text transport fits. */
export interface ProtocolLink {
  /** Optional local diagnostics for the sending end only. Never serialize these into the message. */
  send(
    message: Uint8Array,
    source?: { frame: string; contract: string; method?: string; rootReplacement: boolean },
  ): void;
  /** The one listener; messages that arrived earlier are delivered to it first. */
  onMessage(listener: (message: Uint8Array) => void): void;
  close(code?: number, reason?: string): void;
  /** Adds a listener for the close of either end; it runs at once when the link is closed already. */
  onClose(listener: () => void): void;
}

/** A transport that carries text messages in order; `send` may be asynchronous (sealing). */
export interface TextPort {
  send(text: string): void;
  close(code?: number, reason?: string): void;
}

/** Not a protocol message (those are JSON arrays): tells the peer of a text port that this end closed. */
const BYE = '{"t":"bye"}';
/**
 * Peers on Chord before 1.5.1 open with a JSON object `hello` that this protocol rejects as malformed. Answering in
 * their framing with `protocol-version <ours>` makes them report `update_required` instead of retrying forever with
 * nothing held (an empty session list). 1 is Chord 1.5.1's protocol version.
 */
const OLD_HELLO = '{"t":"hello"';
const OLD_PEER_BYE = '{"t":"bye","reason":"protocol-version 1"}';

/**
 * The most a link holds for a peer that is not reading yet: messages received before the listener, a held greeting,
 * or sends while a socket connects. Past either bound the link closes, so a silent peer cannot grow host memory.
 */
export const PROTOCOL_LINK_BUFFER_LIMIT = { messages: 1_024, bytes: 8 * 1024 * 1024 } as const;

/** Counts a buffer by messages and encoded bytes; `add` answers false once either bound is passed. */
function bufferBudget(): { add(bytes: number): boolean; reset(): void } {
  let messages = 0;
  let total = 0;
  return {
    add(bytes) {
      messages += 1;
      total += bytes;
      return messages <= PROTOCOL_LINK_BUFFER_LIMIT.messages && total <= PROTOCOL_LINK_BUFFER_LIMIT.bytes;
    },
    reset() {
      messages = 0;
      total = 0;
    },
  };
}

/** How a text link behaves before the peer speaks. */
export interface TextLinkOptions {
  /**
   * Hold outgoing messages until the peer's first message arrives. Server ends set it so a pre-1.5.1 peer reads
   * the update reply before a greeting it would reject as a protocol error. Never set it on a client end: a server
   * waits for the client's hello, so both ends would wait forever.
   */
  readonly waitForPeer?: boolean;
}

/**
 * A protocol link over any ordered text transport. Feed received text to `deliver` and the transport's end to
 * `ended`.
 */
export function createTextLink(
  port: TextPort,
  options: TextLinkOptions = {},
): {
  link: ProtocolLink;
  deliver(text: string): void;
  ended(reason?: string): void;
} {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let listener: ((message: Uint8Array) => void) | undefined;
  let queue: Uint8Array[] = [];
  const queued = bufferBudget();
  let closeListeners: (() => void)[] = [];
  let held: string[] | undefined = options.waitForPeer ? [] : undefined;
  const holding = bufferBudget();
  let closed = false;
  const ended = (code?: number, reason?: string): void => {
    if (closed) return;
    closed = true;
    queue = [];
    held = undefined;
    try {
      if (code === undefined) port.close();
      else port.close(code, reason);
    } finally {
      const listeners = closeListeners;
      closeListeners = [];
      for (const close of listeners) close();
    }
  };
  const link: ProtocolLink = {
    send(message) {
      if (closed) return;
      const text = decoder.decode(message);
      if (held === undefined) port.send(text);
      else if (holding.add(message.byteLength)) held.push(text);
      else link.close();
    },
    onMessage(next) {
      if (closed) return;
      listener = next;
      for (const message of queue.splice(0)) next(message);
      queued.reset();
    },
    onClose(close) {
      if (closed) close();
      else closeListeners.push(close);
    },
    close(code, reason) {
      if (closed) return;
      // A generic bye would make the peer close before it receives the WebSocket close reason.
      if (code !== undefined) return ended(code, reason);
      try {
        port.send(BYE);
      } finally {
        ended();
      }
    },
  };
  return {
    link,
    deliver(text) {
      if (closed) return;
      if (text === BYE) {
        ended();
        return;
      }
      if (text.startsWith(OLD_HELLO)) {
        try {
          port.send(OLD_PEER_BYE);
        } finally {
          ended();
        }
        return;
      }
      if (held !== undefined) {
        const greeting = held;
        held = undefined;
        for (const text of greeting) port.send(text);
      }
      const message = encoder.encode(text);
      if (listener !== undefined) listener(message);
      else if (queued.add(message.byteLength)) queue.push(message);
      else ended();
    },
    ended: () => ended(),
  };
}

/** The part of a WebSocket a Po link uses: the browser's, `ws`'s, React Native's and a Worker's all fit. */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'close' | 'error', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
}

const WEBSOCKET_CONNECTING = 0;
const WEBSOCKET_OPEN = 1;

/** A Po link over a WebSocket, one text frame per message. Messages sent while it connects wait for `open`. */
export function webSocketLink(socket: WebSocketLike, options: TextLinkOptions = {}): ProtocolLink {
  let waiting: string[] = [];
  const pending = bufferBudget();
  const encoder = new TextEncoder();
  const port = createTextLink(
    {
      send(text) {
        if (socket.readyState === WEBSOCKET_OPEN) socket.send(text);
        else if (socket.readyState !== WEBSOCKET_CONNECTING) return;
        else if (pending.add(encoder.encode(text).byteLength)) waiting.push(text);
        else {
          waiting = [];
          port.ended();
        }
      },
      close: (code, reason) => (code === undefined ? socket.close() : socket.close(code, reason)),
    },
    options,
  );
  if (socket.readyState === WEBSOCKET_CONNECTING)
    socket.addEventListener('open', () => {
      for (const text of waiting.splice(0)) socket.send(text);
      pending.reset();
    });
  else if (socket.readyState !== WEBSOCKET_OPEN) port.ended();
  const decoder = new TextDecoder();
  socket.addEventListener('message', ({ data }) => {
    if (typeof data === 'string') port.deliver(data);
    else if (data instanceof ArrayBuffer) port.deliver(decoder.decode(data));
    else if (ArrayBuffer.isView(data))
      port.deliver(decoder.decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)));
    else port.ended();
  });
  socket.addEventListener('close', () => {
    waiting = [];
    port.ended();
  });
  socket.addEventListener('error', () => port.ended());
  return port.link;
}

/** Two in-memory protocol links connected back-to-back, delivering messages asynchronously in order. */
export function memoryLinkPair(): [ProtocolLink, ProtocolLink] {
  const createEnd = (): {
    link: ProtocolLink;
    peer?: { receive: (message: Uint8Array) => void; closeFromPeer: () => void };
    receive: (message: Uint8Array) => void;
    closeFromPeer: () => void;
  } => {
    let listener: ((message: Uint8Array) => void) | undefined;
    let queue: Uint8Array[] = [];
    let closeListeners: (() => void)[] = [];
    let closed = false;

    const finishClose = (): void => {
      if (closed) return;
      closed = true;
      queue = [];
      const listeners = closeListeners;
      closeListeners = [];
      for (const onClose of listeners) onClose();
    };

    const end = {
      peer: undefined as { receive: (message: Uint8Array) => void; closeFromPeer: () => void } | undefined,
      receive(message: Uint8Array): void {
        if (closed) return;
        const copy = new Uint8Array(message);
        queueMicrotask(() => {
          if (closed) return;
          if (listener === undefined) queue.push(copy);
          else listener(copy);
        });
      },
      closeFromPeer(): void {
        queueMicrotask(finishClose);
      },
      link: {
        send(message: Uint8Array): void {
          if (closed) return;
          end.peer?.receive(message);
        },
        onMessage(next: (message: Uint8Array) => void): void {
          if (closed) return;
          listener = next;
          for (const message of queue.splice(0)) next(message);
        },
        onClose(onClose: () => void): void {
          if (closed) onClose();
          else closeListeners.push(onClose);
        },
        close(): void {
          if (closed) return;
          finishClose();
          end.peer?.closeFromPeer();
        },
      } satisfies ProtocolLink,
    };
    return end;
  };

  const left = createEnd();
  const right = createEnd();
  left.peer = right;
  right.peer = left;
  return [left.link, right.link];
}

/** `update_required` is heard once, before the closing link's `disconnected`; the client never connects again. */
export type ProtocolConnectionState = 'connected' | 'disconnected' | 'update_required';

/** A browser, native or host-side client with one reconnectable link to a Po server. */
export interface ProtocolClient {
  readonly connected: boolean;
  /** The server needs newer client code; `connect` rejects from now on. */
  readonly updateRequired: boolean;
  connect(): Promise<void>;
  /** Closes the current link; listeners hear `disconnected`. */
  disconnect(): void;
  /** Hands over the error a held reference ended with; an update-required error stops the client for good. */
  reportError(error: unknown): void;
  dispose(): void;
  onConnectionStateChange(listener: (change: { state: ProtocolConnectionState }) => void): () => void;
  /** A reference at once, following its object until released; held again over each new link. */
  hold<C extends PoContract>(contract: C, params: ParamsOf<C>): PoRef<C>;
  /** A reference once live; rejects (and releases it) when it is gone first or `signal` aborts. */
  get<C extends PoContract>(contract: C, params: ParamsOf<C>, options?: PoCallOptions): Promise<PoRef<C>>;
}
