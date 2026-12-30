import {
  DEV_PROXY_PREFIX,
  createSessionRemoteRuntime,
  type SessionRemoteHost,
} from '@agimon-ai/po-remote/remoteContract';
import { connectAdmittedPrivateRelay } from '@agimon-ai/po-web-security/browser';
import { verifyDeviceSignature } from '@agimon-ai/po-web-security/deviceProof';
import { Result } from 'effect';
import { Base64Url } from 'effect/encoding';
import { createHash, timingSafeEqual } from 'virtual:po-worker-crypto';

import { DoDeadlines } from './doDeadlines';
import { defaultEdgeLogger } from './edgeLogger';
import { workerWebSecurityCrypto } from './workerWebSecurityCrypto';

/**
 * The opt-in private relay broker. A paired host dials out to Po Cloud over WSS and a client joins the same
 * object, so neither needs a reachable address. The broker forwards opaque ciphertext between them and never
 * reads it: the host authenticates every application request itself. A client joining proves nothing more
 * than "holds the host's capability", which grants a connection and no authority.
 *
 * One Durable Object per org and host, named `private-relay:<org>:<host>`. The org-wide object is named
 * with the org alone and org ids never contain `:`, so the two namespaces cannot collide.
 */

export const PRIVATE_RELAY_HOST_TAG = 'po/private-relay-host/v1';
const ROUTE_PREFIX = '/api/private-relay/';
const ROUTE = /^\/api\/private-relay\/([A-Za-z0-9_-]{1,128})\/([A-Za-z0-9._:-]{1,128})$/u;
const BASE64URL_256 = /^[A-Za-z0-9_-]{43}$/u;
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/u;
const CLOUD_REQUEST_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

/** Bytes of ciphertext one frame may carry. A 64 KiB sealed record plus its envelope fits well inside. */
export const PRIVATE_RELAY_MAX_FRAME_BYTES = 128 * 1024;
const CLIENT_ID_BYTES = 4;
const MAX_CONTROL_CHARS = 1024;
const MAX_SOCKETS = 64;
const MAX_PENDING_HOSTS = 2;
const MAX_PENDING_CLIENTS = 8;
const MAX_CLIENTS = 16;
/** Workerd has no bufferedAmount. Bound bursts per host and direction, including all multiplexed clients. */
const WINDOW_MS = 1_000;
const WINDOW_BYTES = 24 * 1024 * 1024;
const CONNECTING = 0;
const OPEN = 1;
/** Never re-arm sooner than this, so a deadline the alarm cannot clear costs one alarm a second, not a spin. */
const MIN_ALARM_MS = 1_000;
/** Storage key for the admitted host's own word that it closed at its time limit. Cleared by its next admission. */
const CLOSED_AT_LIMIT_KEY = 'private-relay:closed-at-limit';

const SCOPE_KEY = 'private-relay:scope';
interface RelayScope {
  generation: number;
  linkBinding: string;
  grantEpoch: string;
  authorizedCount: number;
  terminal?: 'host_stopped' | 'grant_revoked';
}
interface ClosedAtLimit {
  readonly org: string;
  readonly hostId: string;
  readonly generation: number;
  readonly at: number;
}

export interface PrivateRelayTimings {
  /** How long an unadmitted socket may wait for its first message. */
  readonly pendingMs: number;
  /** How often an admitted host's enrollment is read again. */
  readonly revalidateMs: number;
}

const DEFAULT_TIMINGS: PrivateRelayTimings = { pendingMs: 15_000, revalidateMs: 30_000 };

interface RelayNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): { fetch(request: Request): Promise<Response> };
}

export interface PrivateRelayEnv {
  readonly PO_IDENTITY_ISSUER?: string;
  readonly PO_AUTH?: Pick<DurableObjectNamespace, 'idFromName' | 'get'>;
  readonly PO_NETWORKS: RelayNamespace;
}

interface HostEnrollment {
  readonly publicKey: string;
  readonly generation: number;
}

type RelayEnrollment = HostEnrollment & { readonly source: 'legacy' | 'member' };

type RelayRole = 'host' | 'client';

interface PrivateRelayRoute {
  readonly org: string;
  readonly hostId: string;
  readonly role: RelayRole;
}

interface Base {
  readonly privateRelay: 1;
  readonly org: string;
  readonly hostId: string;
}
type HostAttachment = Base & { role: 'host' } & (
    | { state: 'challenged'; nonce: string; expiresAt: number; attempted?: true }
    | {
        state: 'admitted';
        epoch: string;
        publicKey: string;
        generation: number;
        source?: RelayEnrollment['source'];
        capabilityHash: string;
        scope?: RelayScope;
        nextId: number;
        checkedAt: number;
      }
    /** Replaced, evicted or gone. Kept on the socket so one whose transport is still closing is never used again. */
    | { state: 'closed' }
  );
type ClientAttachment = Base & { role: 'client' } & (
    | { state: 'pending'; expiresAt: number; attempted?: true }
    | { state: 'admitted'; epoch: string; id: number; deviceAdmissionId?: string }
    /** Refused or gone, as for a host. Its pending deadline goes with it, so the alarm never waits on it again. */
    | { state: 'closed' }
  );
type Attachment = HostAttachment | ClientAttachment;

const refused = (status = 403): Response => new Response('relay refused', { status });

/** The relay's Durable Object name for one host. Org ids exclude `:`, so it never equals an org-wide name. */
export const privateRelayObjectName = (org: string, hostId: string): string => `private-relay:${org}:${hostId}`;

/** The route a request names, or undefined when it is not a private relay path at all. */
export function privateRelayRoute(request: Request): PrivateRelayRoute | undefined {
  const url = new URL(request.url);
  const match = ROUTE.exec(url.pathname);
  const keys = [...url.searchParams.keys()];
  const role = url.searchParams.get('role');
  if (!match || keys.length !== 1 || keys[0] !== 'role' || (role !== 'host' && role !== 'client')) return undefined;
  return { org: match[1]!, hostId: match[2]!, role };
}

/** True only for a same-origin HTTPS WebSocket upgrade that carries no credential the relay would ignore. */
function admissible(request: Request, env: PrivateRelayEnv): boolean {
  if (!env.PO_IDENTITY_ISSUER) return false;
  let expected: URL;
  try {
    expected = new URL(env.PO_IDENTITY_ISSUER);
  } catch {
    return false;
  }
  const url = new URL(request.url);
  const origin = request.headers.get('origin');
  return (
    request.method === 'GET' &&
    request.headers.get('upgrade')?.toLowerCase() === 'websocket' &&
    url.protocol === 'https:' &&
    url.origin === expected.origin &&
    (request.headers.get('host') ?? url.host) === expected.host &&
    (origin === null || origin === expected.origin) &&
    !request.headers.has('authorization') &&
    !request.headers.has('sec-websocket-protocol')
  );
}

/** Worker entry. Undefined means the path is not this feature's, so the caller carries on as before. */
export function privateRelayRequest(request: Request, env: PrivateRelayEnv): Promise<Response> | undefined {
  if (!new URL(request.url).pathname.startsWith(ROUTE_PREFIX)) return undefined;
  const route = privateRelayRoute(request);
  if (!route || !admissible(request, env)) return Promise.resolve(refused());
  return env.PO_NETWORKS.get(env.PO_NETWORKS.idFromName(privateRelayObjectName(route.org, route.hostId))).fetch(
    request,
  );
}

/** Whether a hibernated socket belongs to this feature, so shared Durable Object handlers can hand it over. */
export function isPrivateRelaySocket(socket: WebSocket): boolean {
  return (socket.deserializeAttachment() as { privateRelay?: unknown } | null)?.privateRelay === 1;
}

const randomToken = (): string => Base64Url.encode(crypto.getRandomValues(new Uint8Array(32)));

function decodeCanonicalBase64Url256(value: string): Uint8Array | undefined {
  if (!BASE64URL_256.test(value)) return undefined;
  const bytes = Result.getOrUndefined(Base64Url.decode(value));
  return bytes !== undefined && bytes.length === 32 && Base64Url.encode(bytes) === value ? bytes : undefined;
}

function sameHash(left: string, right: string): boolean {
  const a = decodeCanonicalBase64Url256(left);
  const b = decodeCanonicalBase64Url256(right);
  return a !== undefined && b !== undefined && timingSafeEqual(a, b);
}

function control(message: string | ArrayBuffer): Record<string, unknown> | undefined {
  if (typeof message !== 'string' || message.length > MAX_CONTROL_CHARS) return undefined;
  try {
    const value: unknown = JSON.parse(message);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export class PrivateRelayBroker {
  readonly #window = new WeakMap<WebSocket, { start: number; inbound: number; outbound: number }>();
  readonly #pendingCloud = new Map<string, { cancelled: boolean; deviceAdmissionId: string }>();
  readonly #timings: PrivateRelayTimings;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: PrivateRelayEnv,
    timings: Partial<PrivateRelayTimings> = {},
    private readonly previewForRequest?: (requestId: string) => SessionRemoteHost | undefined,
  ) {
    this.#timings = { ...DEFAULT_TIMINGS, ...timings };
  }

  /** True while this object holds relay sockets, which is when its alarm belongs to the relay. */
  owns(): boolean {
    return this.ctx.getWebSockets().some((socket) => isPrivateRelaySocket(socket));
  }

  /** Everything here runs before the first await, so a socket is counted and accepted in one step. */
  fetch(request: Request): Response {
    const route = privateRelayRoute(request);
    if (
      !route ||
      !admissible(request, this.env) ||
      this.ctx.id.toString() !==
        this.env.PO_NETWORKS.idFromName(privateRelayObjectName(route.org, route.hostId)).toString()
    )
      return refused();
    const sockets = this.#open();
    const pendingOfRole = sockets.filter((socket) => {
      const attachment = this.#attachment(socket);
      return attachment?.role === route.role && (attachment.state === 'challenged' || attachment.state === 'pending');
    }).length;
    if (
      sockets.length >= MAX_SOCKETS ||
      pendingOfRole >= (route.role === 'host' ? MAX_PENDING_HOSTS : MAX_PENDING_CLIENTS)
    )
      return refused(429);
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    const expiresAt = Date.now() + this.#timings.pendingMs;
    this.ctx.acceptWebSocket(server, [route.role]);
    if (route.role === 'host') {
      const nonce = randomToken();
      server.serializeAttachment({
        privateRelay: 1,
        role: 'host',
        org: route.org,
        hostId: route.hostId,
        state: 'challenged',
        nonce,
        expiresAt,
      } satisfies Attachment);
      // The same challenge goes to everyone who asks, so a refusal here reveals nothing about enrollment.
      server.send(JSON.stringify({ type: 'challenge', nonce, expiresAt }));
    } else {
      server.serializeAttachment({
        privateRelay: 1,
        role: 'client',
        org: route.org,
        hostId: route.hostId,
        state: 'pending',
        expiresAt,
      } satisfies Attachment);
    }
    this.ctx.waitUntil(
      this.#schedule().catch((error: unknown) => {
        defaultEdgeLogger.warn(
          '[po-private-relay] alarm schedule failed',
          error instanceof Error ? error.name : 'unknown',
        );
        this.#refuse(server);
      }),
    );
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Reachability of a link the gateway has already checked. Never treats enrollment alone as online. */
  cloudOnline(org: string, hostId: string, generation: number): boolean {
    const host = this.#admittedHost()?.attachment;
    return (
      host?.state === 'admitted' &&
      host.source === 'member' &&
      host.org === org &&
      host.hostId === hostId &&
      host.generation === generation
    );
  }

  async cloudStatus(org: string, hostId: string, generation: number, deviceAdmissionId?: string) {
    if (deviceAdmissionId) {
      const blocked = await this.ctx.storage.get<number | boolean>('private-relay:blocked:' + deviceAdmissionId);
      if (blocked === true || blocked === generation)
        return { state: 'linked_off', protocolVersion: 1, terminal: 'device_disconnected' };
    }
    const saved = await this.ctx.storage.get<RelayScope>(SCOPE_KEY);
    const online = this.cloudOnline(org, hostId, generation);
    const host = this.#admittedHost()?.attachment;
    const scope = online && host?.state === 'admitted' ? host.scope : undefined;
    const grant = scope ?? (saved?.generation === generation ? saved : undefined);
    const terminal = grant?.terminal;
    if (terminal)
      return { state: terminal === 'host_stopped' ? 'host_stopped' : 'linked_off', protocolVersion: 1, terminal };
    if (online && !scope) return { state: 'incompatible' };
    if (!grant) return { state: 'linked_off', protocolVersion: 1 };
    return {
      state: online ? 'online' : 'offline',
      protocolVersion: 1,
      grantEpoch: grant.grantEpoch,
      linkBinding: grant.linkBinding,
      authorizedCount: grant.authorizedCount,
    };
  }

  async invalidateAdmission(generation: number, deviceAdmissionId?: string, revokedAt?: number) {
    this.invalidateCloud(generation, deviceAdmissionId);
    // A pre-switch request may still be between the gateway and broker. Only a fresh lookup can pass.
    if (deviceAdmissionId && revokedAt)
      await this.ctx.storage.put('private-relay:switched:' + deviceAdmissionId, revokedAt);
  }

  // One object owns one org/host. Only Cloud exchanges carry a device admission.
  invalidateCloud(generation: number, deviceAdmissionId?: string) {
    const host = this.#admittedHost()?.attachment;
    if (host?.state !== 'admitted' || host.generation !== generation) return;
    for (const pending of this.#pendingCloud.values())
      if (!deviceAdmissionId || pending.deviceAdmissionId === deviceAdmissionId) pending.cancelled = true;
    for (const socket of this.#clients(host.epoch)) {
      const client = this.#attachment(socket);
      if (
        client?.role === 'client' &&
        client.state === 'admitted' &&
        client.deviceAdmissionId &&
        (!deviceAdmissionId || client.deviceAdmissionId === deviceAdmissionId)
      )
        this.#refuse(socket);
    }
  }
  /** When this link's host last said it closed at its time limit. Only while the same link is still offline. */
  async cloudClosedAtLimit(org: string, hostId: string, generation: number): Promise<string | undefined> {
    if (this.cloudOnline(org, hostId, generation)) return undefined;
    const saved = await this.ctx.storage.get<ClosedAtLimit>(CLOSED_AT_LIMIT_KEY);
    return saved?.org === org && saved.hostId === hostId && saved.generation === generation
      ? new Date(saved.at).toISOString()
      : undefined;
  }
  /** Internal RPC only. The caller admits the Cloud account; this object admits the transport to its exact host. */
  async cloudFetch(
    org: string,
    hostId: string,
    generation: number,
    requestId: string,
    request: Request,
  ): Promise<Response> {
    const issuer = this.env.PO_IDENTITY_ISSUER;
    const route = `${ROUTE_PREFIX}${org}/${hostId}`;
    if (
      !issuer ||
      !ROUTE.test(route) ||
      hostId === '.' ||
      hostId === '..' ||
      !CLOUD_REQUEST_ID.test(requestId) ||
      new URL(request.url).origin !== new URL(issuer).origin ||
      this.ctx.id.toString() !== this.env.PO_NETWORKS.idFromName(privateRelayObjectName(org, hostId)).toString()
    )
      return refused();
    const host = this.#admittedHost();
    if (!host) return refused(503);
    const tag = `cloud:${requestId}`;
    if (this.#pendingCloud.has(requestId) || this.ctx.getWebSockets(tag).some((socket) => socket.readyState === OPEN))
      return refused(409);
    if (this.#pendingCloud.size >= MAX_PENDING_CLIENTS) return refused(429);
    const caller = control(request.headers.get('x-po-cloud-caller') ?? '');
    if (
      !caller ||
      caller.protocolVersion !== 1 ||
      caller.org !== org ||
      caller.hostId !== hostId ||
      caller.issuer !== this.#origin() ||
      typeof caller.subject !== 'string' ||
      !caller.subject ||
      caller.enrollmentGeneration !== String(generation) ||
      typeof caller.deviceAdmissionId !== 'string' ||
      !BASE64URL_256.test(caller.deviceAdmissionId)
    )
      return refused();
    const target = new URL(request.url);
    const disconnect = target.pathname === '/api/relay/disconnect';
    const pending = { cancelled: false, deviceAdmissionId: caller.deviceAdmissionId };
    this.#pendingCloud.set(requestId, pending);
    try {
      if (disconnect) {
        if (request.method !== 'POST' || target.search) return refused(400);
        // Workerd may send a zero-length POST across RPC as an empty stream.
        // Require EOF before admission revalidation, without buffering a payload.
        if (request.body) {
          const reader = request.body.getReader();
          if (!(await reader.read()).done) {
            await reader.cancel();
            return refused(400);
          }
        }
      }
      if (!(await this.#current(host.socket)) || pending.cancelled) return refused(503);
      const admittedAt = Number(request.headers.get('x-po-relay-admitted-at'));
      const switched = await this.ctx.storage.get<number>('private-relay:switched:' + pending.deviceAdmissionId);
      if (switched && (!Number.isSafeInteger(admittedAt) || admittedAt <= switched)) return refused();
      const blocked = await this.ctx.storage.get<number | boolean>(
        'private-relay:blocked:' + pending.deviceAdmissionId,
      );
      if (blocked === true || blocked === generation)
        return Response.json({ error: 'device_disconnected' }, { status: 410 });
      if (pending.cancelled) return refused(503);
    } finally {
      this.#pendingCloud.delete(requestId);
    }
    const current = this.#admittedHost();
    if (
      current?.socket !== host.socket ||
      current.attachment.state !== 'admitted' ||
      current.attachment.source !== 'member' ||
      current.attachment.org !== org ||
      current.attachment.hostId !== hostId ||
      current.attachment.generation !== generation
    )
      return refused(503);
    const scope = current.attachment.scope;
    if (!scope || scope.terminal || caller.linkBinding !== scope.linkBinding || caller.grantEpoch !== scope.grantEpoch)
      return refused(409);
    if (disconnect) {
      // No device selector: only the admission stamped by the gateway can end itself.
      this.invalidateCloud(generation, pending.deviceAdmissionId);
      await this.ctx.storage.put('private-relay:blocked:' + pending.deviceAdmissionId, generation);
      return new Response(null, { status: 204 });
    }
    if (target.pathname.startsWith(DEV_PROXY_PREFIX)) {
      if (!this.previewForRequest) return refused(501);
      const preview = this.previewForRequest(requestId);
      if (!preview) return refused();
      this.#pendingCloud.set(requestId, pending);
      try {
        return await createSessionRemoteRuntime(preview)(
          request,
          { kind: 'relay', orgId: org, hostId, generation },
          async () =>
            (await this.#current(host.socket)) && !pending.cancelled && this.#admittedHost()?.socket === host.socket,
        );
      } finally {
        this.#pendingCloud.delete(requestId);
      }
    }
    const { epoch, nextId: id, publicKey } = current.attachment;
    if (this.#open().length >= MAX_SOCKETS || this.#clients(epoch).length >= MAX_CLIENTS || id > 0xffff_fffe)
      return refused(429);

    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, ['client', tag]);
    server.serializeAttachment({
      privateRelay: 1,
      role: 'client',
      org,
      hostId,
      state: 'admitted',
      epoch,
      id,
      deviceAdmissionId: pending.deviceAdmissionId,
    } satisfies Attachment);
    client.binaryType = 'arraybuffer';
    client.accept();
    let phase = 'handshake';
    try {
      current.socket.serializeAttachment({ ...current.attachment, nextId: id + 1 });
      current.socket.send(JSON.stringify({ type: 'client', id, source: 'cloud' }));
      const relay = await connectAdmittedPrivateRelay(
        { origin: new URL(issuer).origin, route, signer: publicKey },
        client,
      );
      phase = 'fetch';
      const response = await relay.fetch(request);
      if (!response.body) {
        relay.close();
        return response;
      }
      // The RPC can return a response stream, but cannot transfer the WebSocket itself.
      // Close the request-owned connection once the response is consumed or cancelled.
      const stream = new TransformStream<Uint8Array>();
      this.ctx.waitUntil(
        response.body
          .pipeTo(stream.writable)
          .finally(() => relay.close())
          .catch((error: unknown) => {
            // The reader receives the stream error; diagnostics must not include the request or credentials.
            defaultEdgeLogger.warn(
              '[po-private-relay] Cloud response stream ended',
              error instanceof Error ? error.name : 'unknown',
            );
          }),
      );
      return new Response(stream.readable, response);
    } catch (error) {
      client.close(1000);
      // Counts only, never the request: two admitted hosts here would mean a replaced one was still being used.
      defaultEdgeLogger.warn(
        '[po-private-relay] Cloud transport failed',
        error instanceof Error ? error.name : 'unknown',
        phase,
        `admittedHosts=${String(this.#admittedHosts().length)}`,
      );
      return refused(502);
    }
  }

  /** RPC response cancellation does not reliably reach the broker. The gateway closes the stream explicitly. */
  async cancelCloudFetch(requestId: string): Promise<void> {
    if (!CLOUD_REQUEST_ID.test(requestId)) return;
    const pending = this.#pendingCloud.get(requestId);
    if (pending) pending.cancelled = true;
    const [socket] = this.ctx.getWebSockets(`cloud:${requestId}`).filter((entry) => entry.readyState === OPEN);
    if (socket) await this.close(socket, 1000);
  }
  async message(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    try {
      const attachment = this.#attachment(socket);
      if (!attachment) throw new Error('refused');
      if (attachment.role === 'host') await this.#hostMessage(socket, attachment, message);
      else await this.#clientMessage(socket, attachment, message);
    } catch (error) {
      // The name only: a refusal is normal for a bad peer, and the message must never reach logs.
      defaultEdgeLogger.warn('[po-private-relay] socket refused', error instanceof Error ? error.name : 'unknown');
      this.#refuse(socket);
    }
  }

  async close(socket: WebSocket, code: number): Promise<void> {
    this.#gone(socket);
    try {
      socket.close(code === 1005 || code === 1006 || code === 1015 ? 1000 : code, 'Closed');
    } catch {
      // Already closed.
    }
    await this.#schedule();
  }

  error(socket: WebSocket): void {
    this.#gone(socket);
    this.#refuse(socket);
  }

  /** Expires unadmitted sockets and reads the admitted host's enrollment again. */
  async alarm(): Promise<void> {
    const now = Date.now();
    for (const socket of this.#open()) {
      const attachment = this.#attachment(socket);
      if (!attachment || ('expiresAt' in attachment && now >= attachment.expiresAt)) this.#refuse(socket);
    }
    const host = this.#admittedHost();
    if (host && host.attachment.state === 'admitted' && now - host.attachment.checkedAt >= this.#timings.revalidateMs)
      await this.#current(host.socket).catch(() => false);
    await this.#schedule();
  }

  // A proof on a challenged socket is never host admission. In particular, it cannot replace
  // the host or interrupt the independent paired streams sharing its transport.
  async #terminal(
    socket: WebSocket,
    generation: number,
    previous: RelayScope | undefined,
    value: Record<string, unknown>,
  ) {
    const { notificationId, reason, deviceAdmissionId } = value;
    const linkBinding = notificationId === undefined ? previous?.linkBinding : value.linkBinding;
    const grantEpoch = notificationId === undefined ? previous?.grantEpoch : value.grantEpoch;
    if (
      !previous ||
      previous.generation !== generation ||
      linkBinding !== previous.linkBinding ||
      typeof grantEpoch !== 'string' ||
      !/^[1-9]\d{0,19}$/u.test(grantEpoch) ||
      (notificationId !== undefined &&
        (typeof notificationId !== 'string' || !notificationId || value.enrollmentGeneration !== String(generation)))
    )
      throw new Error('refused');
    if (reason === 'device_disconnected') {
      if (typeof deviceAdmissionId !== 'string' || !BASE64URL_256.test(deviceAdmissionId)) throw new Error('refused');
      this.invalidateCloud(generation, deviceAdmissionId);
      await this.ctx.storage.put('private-relay:blocked:' + deviceAdmissionId, generation);
    } else if (reason === 'host_stopped' || reason === 'grant_revoked') {
      // A lost acknowledgement may be retried after a new, explicitly reviewed grant.
      if (
        BigInt(grantEpoch) >= BigInt(previous.grantEpoch) &&
        !(grantEpoch === previous.grantEpoch && previous.terminal === 'host_stopped')
      ) {
        const scope: RelayScope = { generation, linkBinding, grantEpoch, authorizedCount: 0, terminal: reason };
        const host = this.#admittedHost();
        if (
          host?.attachment.state === 'admitted' &&
          host.attachment.generation === generation &&
          host.attachment.source === 'member'
        ) {
          this.invalidateCloud(generation);
          host.socket.serializeAttachment({ ...host.attachment, scope });
        }
        await Promise.all([this.ctx.storage.put(SCOPE_KEY, scope), this.ctx.storage.delete(CLOSED_AT_LIMIT_KEY)]);
      }
    } else throw new Error('refused');
    if (notificationId !== undefined) socket.send(JSON.stringify({ type: 'terminalAck', notificationId }));
  }

  async #hostMessage(socket: WebSocket, attachment: HostAttachment, message: string | ArrayBuffer): Promise<void> {
    if (attachment.state === 'challenged') {
      const value = control(message);
      const terminal = value?.type === 'terminalProof';
      if (
        !value ||
        (!terminal && value.type !== 'hostProof') ||
        typeof value.signature !== 'string' ||
        !SIGNATURE.test(value.signature) ||
        (!terminal &&
          (typeof value.capabilityHash !== 'string' || !decodeCanonicalBase64Url256(value.capabilityHash))) ||
        attachment.attempted ||
        Date.now() >= attachment.expiresAt
      )
        throw new Error('refused');
      const {
        signature,
        capabilityHash,
        notificationId,
        reason,
        linkBinding,
        grantEpoch,
        enrollmentGeneration,
        deviceAdmissionId,
      } = value;
      if (
        terminal &&
        (typeof notificationId !== 'string' ||
          typeof reason !== 'string' ||
          typeof linkBinding !== 'string' ||
          typeof grantEpoch !== 'string' ||
          typeof enrollmentGeneration !== 'string' ||
          (deviceAdmissionId !== undefined && typeof deviceAdmissionId !== 'string'))
      )
        throw new Error('refused');
      const proof = terminal
        ? ['terminal', notificationId, reason, linkBinding, grantEpoch, enrollmentGeneration, deviceAdmissionId ?? '']
        : [capabilityHash];
      // One attempt per challenge, recorded before the first await so a second message cannot race it.
      socket.serializeAttachment({ ...attachment, attempted: true });
      const enrolled = await this.#enrollment(attachment.org, attachment.hostId);
      const saved = enrolled?.source === 'member' ? await this.ctx.storage.get<RelayScope>(SCOPE_KEY) : undefined;
      const fresh = this.#attachment(socket);
      if (
        !enrolled ||
        socket.readyState !== OPEN ||
        fresh?.role !== 'host' ||
        fresh.state !== 'challenged' ||
        Date.now() >= fresh.expiresAt ||
        !verifyDeviceSignature(
          enrolled.publicKey,
          PRIVATE_RELAY_HOST_TAG,
          [
            this.#origin(),
            attachment.org,
            attachment.hostId,
            attachment.nonce,
            String(attachment.expiresAt),
            ...(proof as string[]),
          ],
          signature,
          workerWebSecurityCrypto,
        )
      )
        throw new Error('refused');
      if (terminal) {
        if (enrolled.source !== 'member') throw new Error('refused');
        await this.#terminal(socket, enrolled.generation, saved, value);
        this.#retire(socket);
        socket.close(1000);
        return;
      }
      await this.#admitHost(socket, attachment, enrolled, capabilityHash as string, saved);
      return;
    }
    // A replaced or evicted host may still deliver frames while its transport closes. They go nowhere.
    if (attachment.state !== 'admitted') throw new Error('refused');
    if (message instanceof ArrayBuffer) {
      if (message.byteLength <= CLIENT_ID_BYTES || message.byteLength > CLIENT_ID_BYTES + PRIVATE_RELAY_MAX_FRAME_BYTES)
        throw new Error('refused');
      this.#account(socket, 'outbound', message.byteLength);
      const id = new DataView(message).getUint32(0);
      const target = this.#client(id, attachment.epoch);
      // A client that just left is a normal race, not a protocol fault.
      target?.send(message.slice(CLIENT_ID_BYTES));
      return;
    }
    const value = control(message);
    if (attachment.source === 'member' && value?.type === 'scope') {
      const { protocolVersion, linkBinding, grantEpoch, authorizedCount } = value;
      if (
        protocolVersion !== 1 ||
        typeof linkBinding !== 'string' ||
        !linkBinding ||
        typeof grantEpoch !== 'string' ||
        !/^[1-9]\d{0,19}$/u.test(grantEpoch) ||
        typeof authorizedCount !== 'number' ||
        !Number.isSafeInteger(authorizedCount) ||
        authorizedCount < 0
      )
        throw new Error('refused');
      const scope: RelayScope = { generation: attachment.generation, linkBinding, grantEpoch, authorizedCount };
      const previous = attachment.scope;
      if (
        previous?.grantEpoch &&
        (BigInt(grantEpoch) < BigInt(previous.grantEpoch) ||
          (previous.grantEpoch === grantEpoch && (previous.terminal || previous.linkBinding !== linkBinding)))
      )
        throw new Error('refused');
      if (attachment.scope?.grantEpoch !== grantEpoch || attachment.scope.linkBinding !== linkBinding)
        this.invalidateCloud(attachment.generation);
      socket.serializeAttachment({ ...attachment, scope });
      await this.ctx.storage.put(SCOPE_KEY, scope);
      return;
    }
    if (value?.type === 'closing') {
      if (attachment.source === 'member' && value.reason !== 'time-limit')
        return this.#terminal(socket, attachment.generation, attachment.scope, value);
      if (value.reason !== 'time-limit') throw new Error('refused');
      // Only an admitted host's own socket can say why it went, and only for the link it was admitted under.
      await this.ctx.storage.put(CLOSED_AT_LIMIT_KEY, {
        org: attachment.org,
        hostId: attachment.hostId,
        generation: attachment.generation,
        at: Date.now(),
      } satisfies ClosedAtLimit);
      return;
    }
    if (value?.type !== 'close' || typeof value.id !== 'number' || !Number.isInteger(value.id))
      throw new Error('refused');
    this.#client(value.id, attachment.epoch)?.close(1000, 'Closed');
  }

  async #clientMessage(socket: WebSocket, attachment: ClientAttachment, message: string | ArrayBuffer): Promise<void> {
    if (attachment.state === 'pending') {
      const value = control(message);
      if (
        !value ||
        value.type !== 'join' ||
        typeof value.capability !== 'string' ||
        !BASE64URL_256.test(value.capability) ||
        attachment.attempted ||
        Date.now() >= attachment.expiresAt
      )
        throw new Error('refused');
      const capabilityHash = createHash('sha256').update(value.capability).digest('base64url');
      socket.serializeAttachment({ ...attachment, attempted: true });
      const host = this.#admittedHost();
      if (!host || host.attachment.state !== 'admitted' || !sameHash(capabilityHash, host.attachment.capabilityHash))
        throw new Error('refused');
      const epoch = host.attachment.epoch;
      // The capability matched; now confirm the host is still the one enrollment names.
      if (!(await this.#current(host.socket))) throw new Error('refused');
      const current = this.#admittedHost();
      const fresh = this.#attachment(socket);
      if (
        socket.readyState !== OPEN ||
        fresh?.role !== 'client' ||
        fresh.state !== 'pending' ||
        Date.now() >= fresh.expiresAt ||
        !current ||
        current.attachment.state !== 'admitted' ||
        current.attachment.epoch !== epoch ||
        this.#clients(epoch).length >= MAX_CLIENTS
      )
        throw new Error('refused');
      const id = current.attachment.nextId;
      if (id > 0xffff_fffe) throw new Error('refused');
      current.socket.serializeAttachment({ ...current.attachment, nextId: id + 1 });
      // Built fresh, never spread: a pending deadline carried over would make the alarm drop an admitted client.
      socket.serializeAttachment({
        privateRelay: 1,
        role: 'client',
        org: attachment.org,
        hostId: attachment.hostId,
        state: 'admitted',
        epoch,
        id,
      } satisfies Attachment);
      current.socket.send(JSON.stringify({ type: 'client', id }));
      socket.send(JSON.stringify({ type: 'ready' }));
      return;
    }
    if (
      attachment.state !== 'admitted' ||
      !(message instanceof ArrayBuffer) ||
      message.byteLength === 0 ||
      message.byteLength > PRIVATE_RELAY_MAX_FRAME_BYTES
    )
      throw new Error('refused');
    const host = this.#admittedHost();
    if (!host || host.attachment.state !== 'admitted' || host.attachment.epoch !== attachment.epoch)
      throw new Error('refused');
    this.#account(host.socket, 'inbound', CLIENT_ID_BYTES + message.byteLength);
    const framed = new Uint8Array(CLIENT_ID_BYTES + message.byteLength);
    new DataView(framed.buffer).setUint32(0, attachment.id);
    framed.set(new Uint8Array(message), CLIENT_ID_BYTES);
    host.socket.send(framed);
  }

  /** Atomic: the old host and its clients leave in the same step the new host is recorded. */
  async #admitHost(
    socket: WebSocket,
    attachment: HostAttachment,
    enrolled: RelayEnrollment,
    capabilityHash: string,
    saved?: RelayScope,
  ): Promise<void> {
    const epoch = crypto.randomUUID();
    for (const other of this.#open()) {
      const value = this.#attachment(other);
      if (other !== socket && value?.role === 'host' && value.state === 'admitted') {
        this.#retire(other);
        other.close(1000, 'Replaced');
      }
      if (value?.role === 'client' && value.state === 'admitted') other.close(1001, 'Host changed');
    }
    socket.serializeAttachment({
      privateRelay: 1,
      role: 'host',
      org: attachment.org,
      hostId: attachment.hostId,
      state: 'admitted',
      epoch,
      publicKey: enrolled.publicKey,
      generation: enrolled.generation,
      source: enrolled.source,
      ...(saved?.terminal && saved.generation === enrolled.generation ? { scope: saved } : {}),
      capabilityHash,
      nextId: 1,
      checkedAt: Date.now(),
    } satisfies Attachment);
    // Admission is not durable without an alarm to revalidate it. Refuse rather than leave an unmonitored host.
    try {
      // Back online: an earlier time-limit close no longer explains anything.
      await this.ctx.storage.delete(CLOSED_AT_LIMIT_KEY);
      await this.#schedule();
    } catch (error) {
      defaultEdgeLogger.warn(
        '[po-private-relay] alarm schedule failed',
        error instanceof Error ? error.name : 'unknown',
      );
      this.#evict(socket, epoch);
      return;
    }
    if (socket.readyState === OPEN)
      socket.send(
        JSON.stringify({
          type: 'ready',
          ...(enrolled.source === 'member'
            ? { protocolVersion: 1, enrollmentGeneration: String(enrolled.generation) }
            : {}),
        }),
      );
  }

  /** A host that is still enrolled under the same key and generation. Anything else evicts it. */
  async #current(host: WebSocket): Promise<boolean> {
    const before = this.#attachment(host);
    if (before?.role !== 'host' || before.state !== 'admitted') return false;
    let enrolled: RelayEnrollment | undefined;
    try {
      enrolled = await this.#enrollment(before.org, before.hostId);
    } catch (error) {
      defaultEdgeLogger.warn('relay.enrollment.unavailable', error instanceof Error ? error.name : typeof error);
      enrolled = undefined;
    }
    const after = this.#attachment(host);
    if (
      after?.role !== 'host' ||
      after.state !== 'admitted' ||
      after.epoch !== before.epoch ||
      host.readyState !== OPEN
    )
      return false;
    if (
      !enrolled ||
      enrolled.source !== (after.source ?? 'legacy') ||
      enrolled.publicKey !== after.publicKey ||
      enrolled.generation !== after.generation
    ) {
      this.#evict(host, after.epoch);
      return false;
    }
    host.serializeAttachment({ ...after, checkedAt: Date.now() });
    return true;
  }

  async #enrollment(org: string, hostId: string): Promise<RelayEnrollment | undefined> {
    const auth = this.env.PO_AUTH;
    if (!auth) return undefined;
    const home = auth.get(auth.idFromName('identity-1')) as unknown as {
      calendarHostEnrollment(org: string, hostId: string): Promise<HostEnrollment | undefined>;
      privateRelayHostEnrollment(org: string, hostId: string): Promise<HostEnrollment | undefined>;
    };
    const legacy = await home.calendarHostEnrollment(org, hostId);
    const enrollment = legacy ?? (await home.privateRelayHostEnrollment(org, hostId));
    if (!enrollment || typeof enrollment.publicKey !== 'string' || !Number.isSafeInteger(enrollment.generation))
      return undefined;
    return { ...enrollment, source: legacy ? 'legacy' : 'member' };
  }

  #origin(): string {
    return new URL(this.env.PO_IDENTITY_ISSUER ?? '').origin;
  }

  #attachment(socket: WebSocket): Attachment | undefined {
    const value = socket.deserializeAttachment() as Attachment | null;
    return value?.privateRelay === 1 ? value : undefined;
  }

  /** Sockets that count against the limits and the alarm. One accepted inside `fetch` is still connecting. */
  #open(): WebSocket[] {
    return this.ctx.getWebSockets().filter((socket) => socket.readyState === OPEN || socket.readyState === CONNECTING);
  }

  #admittedHosts(): { socket: WebSocket; attachment: HostAttachment }[] {
    return this.ctx.getWebSockets('host').flatMap((socket) => {
      const attachment = this.#attachment(socket);
      return socket.readyState === OPEN && attachment?.role === 'host' && attachment.state === 'admitted'
        ? [{ socket, attachment }]
        : [];
    });
  }

  #admittedHost(): { socket: WebSocket; attachment: HostAttachment } | undefined {
    return this.#admittedHosts()[0];
  }

  /** Marks a socket closed in the broker's own record before its transport finishes closing. */
  #retire(socket: WebSocket): void {
    const attachment = this.#attachment(socket);
    if (!attachment) return;
    try {
      socket.serializeAttachment({
        privateRelay: 1,
        role: attachment.role,
        org: attachment.org,
        hostId: attachment.hostId,
        state: 'closed',
      } satisfies Attachment);
    } catch {
      // Already gone, which is the outcome wanted.
    }
  }

  #clients(epoch: string): WebSocket[] {
    return this.ctx.getWebSockets('client').filter((socket) => {
      const attachment = this.#attachment(socket);
      return (
        socket.readyState === OPEN &&
        attachment?.role === 'client' &&
        attachment.state === 'admitted' &&
        attachment.epoch === epoch
      );
    });
  }

  #client(id: number, epoch: string): WebSocket | undefined {
    return this.#clients(epoch).find((socket) => {
      const attachment = this.#attachment(socket);
      return attachment?.role === 'client' && attachment.state === 'admitted' && attachment.id === id;
    });
  }

  /** Counts forwarded bytes and ends the socket past the ceiling. */
  #account(socket: WebSocket, direction: 'inbound' | 'outbound', bytes: number): void {
    const now = Date.now();
    let entry = this.#window.get(socket);
    if (!entry || now - entry.start >= WINDOW_MS) {
      entry = { start: now, inbound: 0, outbound: 0 };
      this.#window.set(socket, entry);
    }
    if (entry[direction] + bytes > WINDOW_BYTES) throw new Error('refused');
    entry[direction] += bytes;
  }

  #evict(host: WebSocket, epoch: string): void {
    for (const client of this.#clients(epoch)) client.close(1008, 'Relay refused');
    this.#retire(host);
    host.close(1008, 'Relay refused');
  }

  /** What a socket's departure means for the others. */
  #gone(socket: WebSocket): void {
    const attachment = this.#attachment(socket);
    if (attachment?.role === 'host' && attachment.state === 'admitted') {
      this.#retire(socket);
      for (const client of this.#clients(attachment.epoch)) client.close(1001, 'Host disconnected');
    } else if (attachment?.role === 'client' && attachment.state === 'admitted') {
      const host = this.#admittedHost();
      if (host?.attachment.state === 'admitted' && host.attachment.epoch === attachment.epoch)
        host.socket.send(JSON.stringify({ type: 'close', id: attachment.id }));
    }
  }

  /** Ends a socket now. A transport that is slow to close cannot keep a deadline or a stream alive. */
  #refuse(socket: WebSocket): void {
    this.#gone(socket);
    this.#retire(socket);
    try {
      socket.close(1008, 'Relay refused');
    } catch {
      // Already closed.
    }
  }

  async #schedule(): Promise<void> {
    const deadlines: number[] = [];
    for (const socket of this.#open()) {
      const attachment = this.#attachment(socket);
      if (attachment && 'expiresAt' in attachment) deadlines.push(attachment.expiresAt);
      else if (attachment?.role === 'host' && attachment.state === 'admitted')
        deadlines.push(attachment.checkedAt + this.#timings.revalidateMs);
    }
    await new DoDeadlines(this.ctx.storage).reconcile({
      'socket-expiry': deadlines.length ? Math.max(Date.now() + MIN_ALARM_MS, Math.min(...deadlines)) : null,
    });
  }
}
