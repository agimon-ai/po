/**
 * OAuth Callback Server
 *
 * DESIGN PATTERNS:
 * - Process-wide singleton: one loopback listener serves every concurrent flow
 * - Bind first, ask questions second: ownership of the socket is the only proof that
 *   this process will receive its own redirects
 * - A process that loses the bind becomes a guest of the peer holding the port, so
 *   every process in a workspace can advertise the same redirect URI
 * - CSRF state is reserved before the listener binds and before the browser opens
 * - The listener is bound only while a flow is in progress, never for the life of
 *   the process, so concurrent hosts are not permanently locked out of the port
 *
 * CODING STANDARDS:
 * - Only ever accept a callback whose `state` was reserved by this process or by a
 *   peer that left a reservation behind
 * - Always release reservations, including on timeout, so the port can be freed
 * - Publish `host.json` on every bind and withdraw it on every close
 *
 * AVOID:
 * - Surfacing an authorization URL before the redirect target is verified live
 * - Treating any listener on the port as proof of a peer callback server
 * - Rebinding the listener while an authorization is pending
 * - Echoing untrusted query parameters back into the response body
 */

import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';

import { type ProxyHostService, type ProxyHttpResponse, type ProxyHttpServer, requireProxyHost } from '../host';
import type { LoggerLike } from '../services/logger';
import { type BrokeredResult, CallbackRendezvous, type CallbackRendezvousOptions } from './callbackRendezvous';

/** Lowest loopback port a workspace-derived callback may occupy. */
export const DEFAULT_CALLBACK_PORT = 19876;

/**
 * How many ports the workspace-derived callback may spread across.
 *
 * Wide enough that checkouts on one machine rarely collide, narrow enough that the
 * range stays recognisable and easy to allow through a local firewall.
 */
export const CALLBACK_PORT_SPAN = 100;

/**
 * The loopback port a given workspace authorizes on.
 *
 * Derived rather than fixed because the listener is process-wide and honoured
 * strictly: two checkouts of one repository authorizing against the same fixed port
 * means whichever binds first locks the other out for as long as it runs. Hashing
 * the workspace root gives each checkout its own port while keeping that port
 * identical on every run, which is what the registered redirect URI requires.
 * @param workspaceRoot - Absolute path identifying the checkout
 * @returns A port in `[DEFAULT_CALLBACK_PORT, DEFAULT_CALLBACK_PORT + CALLBACK_PORT_SPAN)`
 */
export function workspaceCallbackPort(workspaceRoot: string, host?: ProxyHostService): number {
  const digest = requireProxyHost(host).crypto.sha256(workspaceRoot);
  const word = ((digest[0] ?? 0) << 8) | (digest[1] ?? 0);
  return DEFAULT_CALLBACK_PORT + (word % CALLBACK_PORT_SPAN);
}

/** Default path the authorization server redirects back to. */
export const DEFAULT_CALLBACK_PATH = '/callback';

/** How long a single pending authorization may stay open. */
export const CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * How long to wait for a contended callback port before giving up.
 *
 * A peer releases the port the moment its flow settles, so a wait of this order
 * covers the overwhelmingly common case of two flows that do not overlap. It only
 * applies to a holder that is not a broker; a broker is joined immediately instead.
 */
export const CALLBACK_BIND_WAIT_MS = 60_000;

/** How often a contended bind is retried, and how often a guest polls. */
export const CALLBACK_POLL_INTERVAL_MS = 250;

export interface CallbackResult {
  code: string;
  state: string;
  /** RFC 9207 authorization response issuer, forwarded to SDK finishAuth. */
  iss?: string;
}

interface PendingAuthorization {
  promise: Promise<CallbackResult>;
  resolve: (result: CallbackResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** Whether a waiter has taken this reservation's promise. */
  claimed?: boolean;
  /** Set while this process is waiting on a peer to forward the redirect. */
  guest?: { port: number; poll: ReturnType<typeof setTimeout> | undefined };
}

const RESPONSE_HEADERS = { 'content-type': 'text/html; charset=utf-8' } as const;

/** Message a denied authorization raises, identical whether local or brokered. */
function deniedMessage(error: string): string {
  return `Authorization failed: ${error}`;
}

/** Message a redirect without a code raises, identical whether local or brokered. */
const MALFORMED_MESSAGE = 'Authorization response did not include a code.';

function page(title: string, detail: string): string {
  return `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui;padding:2rem"><h1>${title}</h1><p>${detail}</p></body>`;
}

const MAX_LOG_ERROR_LENGTH = 200;

function sanitizeLogError(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
          ? error.code
          : 'Unknown error';
  return raw.replace(/[^\x20-\x7E]/g, '').slice(0, MAX_LOG_ERROR_LENGTH);
}

function isAddressInUse(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EADDRINUSE';
}

function delay(ms: number): Promise<void> {
  return Effect.runPromise(
    Effect.callback<void>((resume) => {
      const timer = setTimeout(() => resume(Effect.void), ms);
      timer.unref?.();
      return Effect.sync(() => {
        clearTimeout(timer);
      });
    }),
  );
}

export interface OAuthCallbackServerOptions extends CallbackRendezvousOptions {
  /** Disable all disk rendezvous state for explicitly ephemeral credentials. */
  rendezvous?: boolean;
  /** Path the authorization server redirects back to. */
  path?: string;
  /** How often a contended bind is retried and a guest polls, for tests. */
  pollIntervalMs?: number;
  /** How long to wait for a non-broker to release the port, for tests. */
  bindWaitMs?: number;
  /** Optional injected logger for sanitized lifecycle diagnostics. */
  logger?: LoggerLike;
}

/**
 * Pluggable receiver for OAuth authorization redirects.
 *
 * mcp-proxy ships a loopback listener because it is distributed via `npx` and
 * cannot assume the host serves HTTP of its own. A host that already owns a
 * listener the operator's browser can reach injects its own implementation
 * instead, points `oauth.redirectUri` at it, and no loopback port is bound at
 * all. That is the only way a redirect can complete when the browser is on a
 * different machine from the proxy, since `127.0.0.1` resolves to whichever
 * machine the browser runs on.
 *
 * {@link OAuthCallbackServer} is the built-in implementation.
 */
export interface OAuthCallbackSink {
  /**
   * Absolute URL the authorization server must redirect back to.
   *
   * A sink that does not own a loopback port has no port to derive one from,
   * so it states its own. An explicit `oauth.redirectUri` still outranks it,
   * because that one is already registered with the authorization server.
   */
  redirectUri?(): string | undefined;
  /** Port redirects currently arrive on, or undefined before anything binds. */
  getPort(): number | undefined;
  /**
   * Prepare to receive redirects on a port. An implementation that does not
   * own a socket may treat this as a no-op and return the port it was given.
   */
  listen(preferredPort: number): Promise<number>;
  /** Accept the given state, which must happen before the authorization URL is surfaced. */
  reserve(state: string, timeoutMs?: number): Promise<void>;
  /** Resolve once the redirect carrying this state arrives. */
  waitForCallback(state: string, timeoutMs?: number): Promise<CallbackResult>;
  /** Drop a reservation whose flow ended without a redirect. */
  cancel(state: string): void;
}

/**
 * Loopback HTTP listener that receives OAuth authorization redirects.
 *
 * A single instance is shared by every server being authorized, because the redirect
 * URI is frequently pre-registered against one fixed port and because binding a port
 * per server would be both wasteful and racy.
 *
 * When the port is already held by a peer instance of this class, the instance runs
 * as a guest: it advertises the same redirect URI, leaves a reservation the holder
 * can find, and collects the result the holder banks for it. Guests keep retrying the
 * bind, so whoever ends up owning the socket also ends up serving everyone else.
 */
export class OAuthCallbackServer implements OAuthCallbackSink {
  private server?: ProxyHttpServer;
  private boundPort?: number;
  /** Port the current listener was asked for. 0 means the OS chose it. */
  private requestedPort?: number;
  /** Port this process authorizes on while a peer owns the socket. */
  private guestPort?: number;
  /** Guards `close` against the re-entry its own settling would otherwise cause. */
  private closing = false;
  /** The bind currently in flight, so concurrent callers never create two sockets. */
  private listening?: { port: number; promise: Promise<number> };
  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly path: string;
  private readonly rendezvous?: CallbackRendezvous;
  private readonly pollIntervalMs: number;
  private readonly bindWaitMs: number;
  private readonly host?: ProxyHostService;
  private readonly logger?: LoggerLike;

  constructor(pathOrOptions: string | OAuthCallbackServerOptions = DEFAULT_CALLBACK_PATH) {
    const options: OAuthCallbackServerOptions =
      typeof pathOrOptions === 'string' ? { path: pathOrOptions } : pathOrOptions;
    this.path = options.path ?? DEFAULT_CALLBACK_PATH;
    this.host = options.host;
    this.rendezvous = options.rendezvous === false ? undefined : new CallbackRendezvous(options);
    this.pollIntervalMs = options.pollIntervalMs ?? CALLBACK_POLL_INTERVAL_MS;
    this.bindWaitMs = options.bindWaitMs ?? CALLBACK_BIND_WAIT_MS;
    this.logger = options.logger;
  }

  /** Port the listener is currently bound to, if any. */
  getPort(): number | undefined {
    return this.boundPort;
  }

  /**
   * Port this process's redirect URI points at, whether it owns the socket or not.
   *
   * Distinct from {@link getPort}, which answers "is a socket bound here": a guest
   * advertises a port it deliberately does not own.
   */
  getRedirectPort(): number | undefined {
    return this.boundPort ?? this.guestPort;
  }

  /** True while at least one authorization is awaiting its redirect. */
  hasPendingAuthorizations(): boolean {
    return this.pending.size > 0;
  }

  /**
   * Ensure this process can receive redirects on `preferredPort`.
   *
   * `preferredPort` is honoured strictly: a caller with a pre-registered redirect URI
   * cannot silently fall back to a different port, because the authorization server
   * would reject the mismatch. Callers without that constraint pass `0` for an
   * OS-assigned port.
   *
   * Concurrent calls share one attempt. A caller that loses the bind to a peer broker
   * returns as a guest, which is indistinguishable from owning the socket as far as
   * the redirect URI is concerned.
   * @param preferredPort - Exact port to bind, or 0 for ephemeral
   * @returns The port redirects will arrive on
   */
  async listen(preferredPort: number): Promise<number> {
    const inFlight = this.listening;
    if (inFlight) {
      // Same target: share the attempt rather than racing it with a second socket.
      if (inFlight.port === preferredPort) return inFlight.promise;
      // Different target: let it settle so the rebind guard sees a finished listener.
      await inFlight.promise.catch((error: unknown) => {
        this.logger?.debug('Previous OAuth callback listen failed while waiting to rebind.', {
          previousPort: inFlight.port,
          requestedPort: preferredPort,
          error: sanitizeLogError(error),
        });
      });
    }

    const promise = this.acquire(preferredPort);
    this.listening = { port: preferredPort, promise };
    try {
      return await promise;
    } finally {
      // Cleared unconditionally: a retained rejection would fail every later flow for
      // the life of the process, long after the contending peer has gone.
      if (this.listening?.promise === promise) this.listening = undefined;
    }
  }

  /** Bind, join a peer broker, or wait out an unrelated holder. */
  private async acquire(preferredPort: number): Promise<number> {
    const current = this.getRedirectPort();
    if (current !== undefined) {
      if (preferredPort !== 0 && preferredPort !== current) {
        // Guest or host, an authorization in flight is pinned to the port whose
        // address is already registered and already in a browser's address bar.
        if (this.hasPendingAuthorizations()) {
          throw new Error(
            `OAuth callback server is bound to port ${current} with an authorization in progress; cannot rebind to ${preferredPort}.`,
          );
        }
        await this.close();
      } else if (this.server || this.guestPort !== undefined) {
        return current;
      }
    }

    const deadline = Date.now() + this.bindWaitMs;
    for (;;) {
      try {
        return await this.bind(preferredPort);
      } catch (error) {
        if (preferredPort === 0 || !isAddressInUse(error)) throw error;

        // Something holds the port. A peer broker can forward our redirects; anything
        // else has to be waited out, because handing an authorization code to an
        // unrelated process is worse than failing to authorize at all.
        if (await this.rendezvous?.readHost(preferredPort)) {
          this.guestPort = preferredPort;
          return preferredPort;
        }
        if (Date.now() >= deadline) {
          throw new Error(
            `OAuth callback port ${preferredPort} is held by another process that cannot forward callbacks. ` +
              `Waited ${Math.round(this.bindWaitMs / 1000)}s for it to be released. Finish or cancel the other ` +
              `authorization, or set this server's oauth.redirectUri to a different port.`,
          );
        }
        await delay(this.pollIntervalMs);
      }
    }
  }

  /** Bind the socket and announce ownership of the port. */
  private async bind(preferredPort: number): Promise<number> {
    const server = requireProxyHost(this.host).http.createServer((req, res) => {
      void this.handleRequest(req.url ?? '/', preferredPort, res);
    });

    await Effect.runPromise(
      Effect.callback<void, Error>((resume) => {
        const onError = (error: Error) => resume(Effect.fail(error));
        server.once('error', onError);
        server.listen(preferredPort, '127.0.0.1', () => {
          server.removeListener('error', onError);
          resume(Effect.void);
        });
        return Effect.sync(() => {
          server.removeListener('error', onError);
        });
      }),
    );

    const address = server.address();
    if (address === null || typeof address === 'string') {
      server.close();
      throw new Error('OAuth callback server failed to report a bound port.');
    }

    // Do not keep the process alive purely for a callback listener.
    server.unref();
    this.server = server;
    this.boundPort = address.port;
    this.requestedPort = preferredPort;
    // No longer a guest of anyone: this process now owns the port it was waiting on.
    this.guestPort = undefined;

    if (preferredPort !== 0) {
      await this.rendezvous?.claimHost(this.boundPort).catch(() => undefined);
      await this.rendezvous?.collectGarbage(this.boundPort).catch(() => undefined);
      // Reservations this process left with the previous holder are now its own to
      // answer, and a peer must not find them pointing at a flow nobody is brokering.
      await this.adoptOwnReservations(this.boundPort);
    }
    return this.boundPort;
  }

  /**
   * Take local ownership of the reservations this process made as a guest.
   *
   * Their poll loops stop: the redirect will now arrive here directly, and the state
   * is already registered in `pending`, which is what the request handler consults.
   */
  private async adoptOwnReservations(port: number): Promise<void> {
    for (const [state, entry] of this.pending) {
      if (!entry.guest) continue;
      if (entry.guest.poll) clearTimeout(entry.guest.poll);
      entry.guest = undefined;
      await this.rendezvous?.release(port, state).catch(() => undefined);
    }
  }

  /**
   * Answer one redirect, for this process's own flow or for a peer's.
   *
   * A state this process did not reserve is checked against the rendezvous before it
   * is refused: a peer that lost the bind is waiting on exactly such a redirect, and
   * refusing it would strand the flow whose URL is already in a browser.
   */
  private async handleRequest(rawUrl: string, preferredPort: number, res: ProxyHttpResponse): Promise<void> {
    const url = new URL(rawUrl, `http://localhost:${this.boundPort ?? preferredPort}`);
    if (url.pathname !== this.path) {
      res.writeHead(404, RESPONSE_HEADERS).end(page('Not found', 'Unexpected callback path.'));
      return;
    }

    const state = url.searchParams.get('state') ?? '';
    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    const iss = url.searchParams.get('iss');
    const outcome: BrokeredResult = error
      ? { status: 'denied', error }
      : code
        ? { status: 'ok', code, ...(iss !== null ? { iss } : {}) }
        : { status: 'malformed' };

    if (this.pending.has(state)) {
      this.settleOutcome(state, outcome);
      this.respond(res, outcome);
      return;
    }

    const port = this.boundPort;
    if (port !== undefined && state && (await this.rendezvous?.hasReservation(port, state))) {
      await this.rendezvous?.bank(port, state, outcome).catch(() => undefined);
      this.respond(res, outcome);
      return;
    }

    // Either a replay or a flow nobody in this workspace started; do not leak whether
    // the state merely expired.
    res.writeHead(400, RESPONSE_HEADERS).end(page('Invalid request', 'This authorization request is not recognised.'));
  }

  private respond(res: ProxyHttpResponse, outcome: BrokeredResult): void {
    if (outcome.status === 'ok') {
      res
        .writeHead(200, RESPONSE_HEADERS)
        .end(page('Authorized', 'You can close this window and return to your terminal.'));
      return;
    }
    const detail = outcome.status === 'denied' ? 'You can close this window.' : 'No authorization code was returned.';
    res.writeHead(400, RESPONSE_HEADERS).end(page('Authorization failed', detail));
  }

  private settleOutcome(state: string, outcome: BrokeredResult): void {
    if (outcome.status === 'ok') {
      this.settle(state, { code: outcome.code, state, ...(outcome.iss !== undefined ? { iss: outcome.iss } : {}) });
      return;
    }
    const message = outcome.status === 'denied' ? deniedMessage(outcome.error) : MALFORMED_MESSAGE;
    this.settle(state, undefined, new Error(message));
  }

  /**
   * Reserve a CSRF state value so the redirect it carries can be recognised.
   *
   * Must complete before the authorization URL is surfaced: the moment the user has
   * the URL the redirect can land, and one whose state is not yet reserved is refused.
   * As a guest that means publishing the reservation the holder of the port will look
   * for, which is why this is asynchronous.
   * @param state - CSRF state that will appear in the redirect
   * @param timeoutMs - How long to wait before giving up
   */
  async reserve(state: string, timeoutMs: number = CALLBACK_TIMEOUT_MS): Promise<void> {
    if (this.pending.has(state)) {
      throw new Error('An authorization with this state is already pending.');
    }

    const guestPort = this.server ? undefined : this.guestPort;
    if (guestPort !== undefined) {
      // Published before the entry is registered, so a redirect can never arrive at
      // the holder before the reservation it will look for exists.
      await this.rendezvous?.reserve(guestPort, state);
    }

    const entry = this.register(state, timeoutMs);
    if (guestPort !== undefined) {
      entry.guest = { port: guestPort, poll: undefined };
      this.scheduleGuestPoll(state, entry);
    }
  }

  /**
   * The promise for a reservation's redirect.
   *
   * Reserves synchronously when the caller has not already, which is only correct
   * while this process owns the socket; a guest must call {@link reserve} and await it.
   * @param state - CSRF state that will appear in the redirect
   * @param timeoutMs - How long to wait before giving up
   * @returns The authorization code and echoed state
   */
  waitForCallback(state: string, timeoutMs: number = CALLBACK_TIMEOUT_MS): Promise<CallbackResult> {
    const existing = this.pending.get(state);
    if (existing) {
      // The reservation is handed to exactly one waiter. A second caller is either a
      // replay or two flows that collided on a state, and neither may take it over.
      if (existing.claimed) {
        return Promise.reject(new Error('An authorization with this state is already pending.'));
      }
      existing.claimed = true;
      return existing.promise;
    }

    if (!this.server && this.guestPort !== undefined) {
      return Promise.reject(
        new Error('This process does not own the OAuth callback port; reserve the state before waiting on it.'),
      );
    }
    const entry = this.register(state, timeoutMs);
    entry.claimed = true;
    return entry.promise;
  }

  private register(state: string, timeoutMs: number): PendingAuthorization {
    const deferred = Deferred.makeUnsafe<CallbackResult, unknown>();
    const timer = setTimeout(() => {
      void this.abandon(state, new Error(this.timeoutMessage(state, timeoutMs)));
    }, timeoutMs);
    timer.unref?.();
    const promise = Effect.runPromise(Deferred.await(deferred));
    const entry: PendingAuthorization = {
      promise,
      resolve: (value) => {
        Deferred.doneUnsafe(deferred, Exit.succeed(value));
      },
      reject: (error) => {
        const failure = error instanceof Error ? error : new Error(String(error));
        Deferred.doneUnsafe(deferred, Exit.fail(failure));
      },
      timer,
    };
    // Never surfaces as an unhandled rejection: a caller that abandons the flow still
    // leaves this handler attached.
    promise.catch(() => undefined);
    this.pending.set(state, entry);
    return entry;
  }

  private timeoutMessage(state: string, timeoutMs: number): string {
    const seconds = Math.round(timeoutMs / 1000);
    if (!this.pending.get(state)?.guest) {
      return `Timed out after ${seconds}s waiting for the OAuth redirect.`;
    }
    // A guest cannot tell "the user never finished" from "the process brokering the
    // redirect went away mid-flow", so the message has to cover both.
    return `Timed out after ${seconds}s waiting for the OAuth redirect. Another process was receiving it and may have exited; reload the redirect page in your browser or start the authorization again.`;
  }

  /** Abandon a pending authorization, e.g. when the caller aborts. */
  cancel(state: string): void {
    void this.abandon(state, new Error('Authorization cancelled.'));
  }

  /** Settle a flow with an error and take its reservation back down. */
  private async abandon(state: string, error: Error): Promise<void> {
    const guest = this.pending.get(state)?.guest;
    this.settle(state, undefined, error);
    // A reservation left behind would keep the holder's port bound for a flow that
    // has already given up.
    if (guest) await this.rendezvous?.release(guest.port, state).catch(() => undefined);
  }

  private settle(state: string, result?: CallbackResult, error?: Error): void {
    const pending = this.pending.get(state);
    if (!pending) return;
    clearTimeout(pending.timer);
    if (pending.guest?.poll) clearTimeout(pending.guest.poll);
    this.pending.delete(state);
    if (error) {
      pending.reject(error);
    } else if (result) {
      pending.resolve(result);
    }
    void this.releaseWhenIdle();
  }

  /**
   * Look for the redirect a peer is receiving on this process's behalf.
   *
   * Every tick also retries the bind. A holder gives the port up as soon as its own
   * flow settles, and may exit entirely; taking the socket over the moment it is free
   * keeps the window in which nobody is listening down to a single interval, and
   * makes the promoted process the broker for whichever peers are still waiting.
   */
  private scheduleGuestPoll(state: string, entry: PendingAuthorization): void {
    const guest = entry.guest;
    if (!guest) return;
    const timer = setTimeout(() => {
      void this.pollAsGuest(state);
    }, this.pollIntervalMs);
    timer.unref?.();
    guest.poll = timer;
  }

  /**
   * Try to take the socket over from whoever holds it.
   *
   * Distinct from {@link listen}, which answers "can this process receive redirects
   * on that port" and is satisfied by being a guest. Promotion is the opposite
   * question, and only a real bind answers it.
   *
   * Shares the bind memo, so a promotion racing an ordinary `listen` cannot end up
   * with two sockets for one port.
   * @param port - Port to take over
   * @returns Whether this process now owns the socket
   */
  private async tryPromote(port: number): Promise<boolean> {
    if (this.server) return true;
    const inFlight = this.listening;
    if (inFlight) {
      await inFlight.promise.catch(() => undefined);
      return this.server !== undefined;
    }

    const promise = this.bind(port);
    this.listening = { port, promise };
    try {
      await promise;
      return true;
    } catch {
      // Still held, by the incumbent or by whichever peer promoted first. The
      // reservation stands and the next tick tries again.
      return false;
    } finally {
      if (this.listening?.promise === promise) this.listening = undefined;
    }
  }

  private async pollAsGuest(state: string): Promise<void> {
    const entry = this.pending.get(state);
    const guest = entry?.guest;
    if (!entry || !guest) return;

    const result = await this.rendezvous?.takeResult(guest.port, state).catch(() => undefined);
    if (result) {
      this.settleOutcome(state, result);
      await this.rendezvous?.release(guest.port, state).catch(() => undefined);
      return;
    }

    // Promotion attempt. Failure is the normal case while the holder is alive; a bind
    // that succeeds adopts this reservation and starts brokering for the peers that
    // are still waiting.
    await this.tryPromote(guest.port);
    if (!this.pending.get(state)?.guest) return;

    await this.rendezvous?.heartbeat(guest.port, state).catch(() => undefined);
    this.scheduleGuestPoll(state, entry);
  }

  /**
   * Give the port back once no flow needs it.
   *
   * A listener that outlives its authorization locks every other process out of the
   * port for the rest of this one's life, and the port is frequently a fixed,
   * pre-registered one that cannot simply be swapped for another. `listen` rebinds
   * the same port on the next flow, so nothing is lost by letting it go.
   *
   * Peers count too. This process may be the only one listening for a redirect
   * another process is waiting on, and dropping the socket would strand a flow whose
   * URL is already in a browser.
   *
   * An OS-assigned port is kept: callers that passed 0 have no configured port to
   * rebuild their redirect URI from and read it back off the live listener instead,
   * so closing would silently change the address they advertise.
   *
   * Closing does not cut off the response still being written. `Server.close` stops
   * new connections and lets established ones finish.
   */
  private async releaseWhenIdle(): Promise<void> {
    if (this.closing || !this.server || this.pending.size > 0 || this.requestedPort === 0) return;
    const port = this.boundPort;
    if (port !== undefined && (await this.rendezvous?.hasLiveReservations(port).catch(() => false))) return;
    // A flow may have started while the reservation scan was in flight.
    if (this.closing || !this.server || this.pending.size > 0) return;
    await this.close();
  }

  /** Stop the listener and reject anything still pending. */
  async close(): Promise<void> {
    // Settling the last reservation would otherwise re-enter here through
    // `releaseWhenIdle` and race this call for the same server handle.
    this.closing = true;
    try {
      for (const state of Array.from(this.pending.keys())) {
        await this.abandon(state, new Error('OAuth callback server shut down.'));
      }

      const server = this.server;
      const port = this.boundPort;
      this.server = undefined;
      this.boundPort = undefined;
      this.requestedPort = undefined;
      this.guestPort = undefined;
      // Withdrawn before the socket closes: a record outliving the bind would point a
      // peer at whatever grabs the port next.
      if (port !== undefined) await this.rendezvous?.releaseHost(port).catch(() => undefined);
      if (!server) return;

      await Effect.runPromise(
        Effect.callback<void>((resume) => {
          server.close(() => resume(Effect.void));
        }),
      );
    } finally {
      this.closing = false;
    }
  }
}

let sharedServer: OAuthCallbackServer | undefined;
/** Containers holding the shared server open. */
let sharedServerHolders = 0;

/**
 * Get the process-wide callback server, creating it on first use.
 * @returns The shared callback server
 */
export function getSharedCallbackServer(host?: ProxyHostService): OAuthCallbackServer {
  sharedServer ??= new OAuthCallbackServer({ host });
  return sharedServer;
}

/**
 * Register interest in the process-wide callback server.
 *
 * Hosts build and dispose containers independently — po-mcp replaces one on every
 * `/domains` switch — but the callback server is process-wide, so an unconditional
 * close on dispose would reject flows belonging to a container that is still live.
 * @returns The shared callback server
 */
export function acquireSharedCallbackServer(host?: ProxyHostService): OAuthCallbackServer {
  sharedServerHolders += 1;
  return getSharedCallbackServer(host);
}

/**
 * Release one holder's interest, shutting the server down at the last one.
 *
 * A pending authorization defers the shutdown regardless: the flow's URL is already
 * in a browser, and this process may be the one brokering a peer's redirect.
 */
export async function releaseSharedCallbackServer(): Promise<void> {
  if (sharedServerHolders > 0) sharedServerHolders -= 1;
  if (sharedServerHolders > 0) return;
  if (sharedServer?.hasPendingAuthorizations()) return;
  await closeSharedCallbackServer();
}

/**
 * Shut down the process-wide callback server, if one was created.
 */
export async function closeSharedCallbackServer(): Promise<void> {
  const server = sharedServer;
  sharedServer = undefined;
  sharedServerHolders = 0;
  await server?.close();
}
