/// <reference types="@cloudflare/workers-types" />
import { DurableObject } from 'cloudflare:workers';

import {
  PrivateRelayBroker,
  privateRelayObjectName,
  privateRelayRequest,
  type PrivateRelayEnv,
} from '../../src/composition/privateRelay';

interface Env extends PrivateRelayEnv {
  readonly RELAY_PENDING_MS: string;
  readonly RELAY_REVALIDATE_MS: string;
  readonly PO_NETWORKS: DurableObjectNamespace<RelayObject>;
  readonly PO_AUTH: DurableObjectNamespace<AuthObject>;
}

interface Enrollment {
  readonly publicKey: string;
  readonly generation: number;
}

/** The hosted sign-in object's relay lookups, with enrollments the test sets directly. */
export class AuthObject extends DurableObject<Env> {
  async calendarHostEnrollment(org: string, hostId: string): Promise<Enrollment | undefined> {
    return await this.ctx.storage.get<Enrollment>(`${org}/${hostId}`);
  }

  async privateRelayHostEnrollment(org: string, hostId: string): Promise<Enrollment | undefined> {
    return await this.ctx.storage.get<Enrollment>(`member:${org}/${hostId}`);
  }

  async setEnrollment(org: string, hostId: string, enrollment: Enrollment | null, member: boolean): Promise<void> {
    const key = `${member ? 'member:' : ''}${org}/${hostId}`;
    if (enrollment) await this.ctx.storage.put(key, enrollment);
    else await this.ctx.storage.delete(key);
  }
}

/** Production wires the same broker into PoNetworkObject; the timings come from vars so a test can shorten them. */
export class RelayObject extends DurableObject<Env> {
  readonly #broker = new PrivateRelayBroker(this.ctx, this.env, {
    pendingMs: Number(this.env.RELAY_PENDING_MS),
    revalidateMs: Number(this.env.RELAY_REVALIDATE_MS),
  });

  override fetch(request: Request): Response {
    return this.#broker.fetch(request);
  }

  cloudFetch(org: string, hostId: string, generation: number, requestId: string, request: Request): Promise<Response> {
    return this.#broker.cloudFetch(org, hostId, generation, requestId, request);
  }

  cancelCloudFetch(requestId: string): Promise<void> {
    return this.#broker.cancelCloudFetch(requestId);
  }

  override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return this.#broker.message(socket, message);
  }

  override webSocketClose(socket: WebSocket, code: number): Promise<void> {
    return this.#broker.close(socket, code);
  }

  override webSocketError(socket: WebSocket): void {
    this.#broker.error(socket);
  }

  override async alarm(): Promise<void> {
    const before = this.ctx.getWebSockets().map((socket) => socket.readyState);
    await this.#broker.alarm();
    const after = this.ctx.getWebSockets().map((socket) => socket.readyState);
    await this.ctx.storage.put('alarm-log', { before, after });
  }

  async alarmLog(): Promise<{ before: number[]; after: number[] } | undefined> {
    return await this.ctx.storage.get<{ before: number[]; after: number[] }>('alarm-log');
  }
}

export const worker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/__enroll') {
      const { org, host, enrollment, member } = (await request.json()) as {
        org: string;
        host: string;
        enrollment: Enrollment | null;
        member?: boolean;
      };
      await env.PO_AUTH.get(env.PO_AUTH.idFromName('identity-1')).setEnrollment(org, host, enrollment, member === true);
      return new Response('ok');
    }
    if (url.pathname === '/__cloud-fetch') {
      const org = url.searchParams.get('org') ?? '';
      const host = url.searchParams.get('host') ?? '';
      const generation = Number(url.searchParams.get('generation') ?? '1');
      const broker = env.PO_NETWORKS.getByName(privateRelayObjectName(org, host));
      const requestId = url.searchParams.get('request') ?? '';
      if (request.method === 'DELETE') {
        await broker.cancelCloudFetch(requestId);
        return new Response(null, { status: 204 });
      }
      const forwarded = new Request(new URL('/api/remote/protocol', url), request);
      forwarded.headers.set(
        'x-po-cloud-caller',
        JSON.stringify({
          issuer: url.origin,
          org,
          hostId: host,
          protocolVersion: 1,
          subject: 'user',
          enrollmentGeneration: String(generation),
          grantEpoch: '1',
          linkBinding: 'binding',
          deviceAdmissionId: 'a'.repeat(43),
        }),
      );
      return broker.cloudFetch(org, host, generation, requestId, forwarded);
    }
    // The org-wide object, which must never serve the relay.
    if (url.pathname === '/__org-object') {
      const org = url.searchParams.get('org') ?? '';
      const target = new Request(url.searchParams.get('target') ?? '', request);
      return env.PO_NETWORKS.get(env.PO_NETWORKS.idFromName(org)).fetch(target);
    }
    // What the last alarm saw and left behind, for sockets whose close a never-writing client cannot observe locally.
    if (url.pathname === '/__alarm')
      return Response.json(
        (await env.PO_NETWORKS.get(env.PO_NETWORKS.idFromName(url.searchParams.get('name') ?? '')).alarmLog()) ?? null,
      );
    const relay = privateRelayRequest(request, env);
    return relay ?? new Response('not found', { status: 404 });
  },
};
export default worker;
