import { Context } from 'effect';

import type { PoContract, PoFactory, ProtocolClient, ProtocolLink } from './protocolContracts';

export const PO_PROTOCOL_SERVICE = 'po/protocol';

export interface PoProtocolServerOptions {
  /** Distinguishes this server in transport diagnostics. */
  readonly name: string;
  /** Extra fields of the server's own principal. */
  readonly principal?: Readonly<Record<string, unknown>>;
  /** `request` names the contract or contract method that failed, when one did. */
  readonly onError?: (error: unknown, request?: string) => void;
  /** Pings each link and closes one that stays silent for `timeoutMs`. Unset means no timers, so a host can hibernate. */
  readonly heartbeat?: { readonly intervalMs: number; readonly timeoutMs: number };
  /** Enables disposable in-memory Wire v2 delta resume. Unset keeps resume disabled. */
  readonly resume?:
    | boolean
    | {
        readonly ttlMs?: number;
        readonly maxDisconnected?: number;
        readonly maxBytes?: number;
        readonly maxSnapshotsPerHold?: number;
      };
}

export interface PoServeOptions {
  /** How long an object stays active after its last holder leaves, in milliseconds. */
  readonly linger?: number;
  /** Enables Wire v2 delta resume for this contract when the server also opts in. */
  readonly resume?: boolean;
}

/** Serves Po contracts to linked clients. Every `serve` comes before the first `accept`. */
export interface PoProtocolServer<P extends Record<string, unknown>> {
  serve<C extends PoContract>(contract: C, factory: PoFactory<C, P>, options?: PoServeOptions): void;
  /** Serves one client link as `principal`. */
  accept(link: ProtocolLink, principal: P): void;
  /** Ends every object and link held as `principal`. */
  revoke(principal: P, code?: number, reason?: string): void;
  /** Purges retained delta-resume baselines for `resumeIdentity`, or all baselines when omitted. */
  purgeResume?(resumeIdentity?: string): void;
  close(): Promise<void>;
}

/**
 * Po's wire protocol for server code: serve and hold Po contracts without importing the library beneath it.
 * The host composition binds the transport (`PoPlatform.protocol`); core never picks one itself.
 */
export interface PoProtocolService {
  createServer<P extends Record<string, unknown>>(options: PoProtocolServerOptions): PoProtocolServer<P>;
  createClient(options: {
    name?: string;
    openLink: () => Promise<ProtocolLink>;
    onError?: (error: unknown) => void;
  }): ProtocolClient;
}

/** The `po/protocol` key; its string identity matches po-core's `PO_PROTOCOL_CONTRACT`, so either resolves the same binding. */
export class Protocol extends Context.Service<Protocol, PoProtocolService>()(PO_PROTOCOL_SERVICE) {}
