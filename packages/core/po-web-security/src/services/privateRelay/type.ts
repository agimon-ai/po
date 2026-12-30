import type { SealedChannel as BrowserChannel } from '../browserSealedChannel';
import type { WebSecurityCryptoInput } from '../hostBindings';
import type { SealedChannel as NodeChannel } from '../nodeSealedChannel';

export interface PrivateRelayAddress {
  origin: string;
  route: string;
}

export interface PrivateRelayPeerOptions extends PrivateRelayAddress {
  readonly crypto: WebSecurityCryptoInput;
  send(bytes: Uint8Array): void;
  close(): void;
  attest(tag: 'po/private-relay-channel/v1', fields: readonly string[]): string | undefined;
  fetch(request: Request): Promise<Response>;
}

export interface PrivateRelayPeerIdentity extends PrivateRelayAddress {
  signer: string;
  signal?: AbortSignal;
}

export interface PrivateRelayClientOptions extends PrivateRelayPeerIdentity {
  capability: string;
  Socket?: typeof WebSocket;
}

/** An already-open binary socket owned by the caller, such as an accepted Worker WebSocket pair. */
export interface AdmittedPrivateRelaySocket {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: ArrayBuffer): void;
  close(): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'close', listener: (event: { code: number }) => void): void;
  addEventListener(type: 'error', listener: () => void): void;
}

export interface PrivateRelayClient {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  alive?(): boolean;
  close(): void;
}

export interface PrivateRelayWire {
  send(bytes: Uint8Array): void;
  fail(error: Error): void;
}

export type PrivateRelayChannel = NodeChannel | BrowserChannel;

export interface BodyInfo {
  headers: [string, string][];
  body: boolean;
}

export interface IncomingBody {
  stream: ReadableStream<Uint8Array>;
  controller?: ReadableStreamDefaultController<Uint8Array>;
  expected: number;
  granted: boolean;
  size: number;
}

export interface OutgoingBody {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  remaining?: Uint8Array;
  sequence: number;
  busy: boolean;
  size: number;
}

export interface Exchange {
  id: number;
  abort: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  cleanup?: () => void;
  request?: { method: string; resolve(response: Response): void; reject(error: unknown): void };
  replied?: boolean;
  protocol?: boolean;
  live?: boolean;
  incoming?: IncomingBody;
  outgoing?: OutgoingBody;
}
