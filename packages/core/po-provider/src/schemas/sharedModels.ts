import type { JsonValue } from './json';

/** A model wire event (`createModelGatewayEncoder` shape); a stream ends with `done` or `error`. */
export interface SharedModelEvent {
  readonly type: string;
  readonly [key: string]: JsonValue;
}

/** One chat model a source offers, as catalog JSON. The host adds the API and chat type. */
export interface SharedModelEntry {
  readonly id: string;
  readonly name: string;
  readonly [key: string]: JsonValue;
}

/** One call on a shared model: the reference, the request context, and allowlisted options. */
export interface SharedModelCall {
  readonly model: string;
  readonly context: JsonValue;
  readonly options: Readonly<Record<string, JsonValue>>;
  readonly signal?: AbortSignal;
}

/** A provider a source lends to this host's sessions. Ids already registered on a session are skipped. */
export interface SharedModelProvider {
  readonly id: string;
  readonly name: string;
  readonly models: readonly SharedModelEntry[];
  /** Yields wire events up to a terminal `done` or `error`; a throw ends the call as an `error`. */
  stream(call: SharedModelCall): AsyncIterable<SharedModelEvent>;
}
