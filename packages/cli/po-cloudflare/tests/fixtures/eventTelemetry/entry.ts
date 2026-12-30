/// <reference types="@cloudflare/workers-types" />

import { DurableObject } from 'cloudflare:workers';

import { edgeEvent, type EdgeTelemetryBindings } from '../../../src/composition/eventTelemetry';

interface Env extends EdgeTelemetryBindings {
  PROBE: DurableObjectNamespace<Probe>;
}

export class Probe extends DurableObject<Env> {
  override fetch(request: Request): Promise<Response> {
    return edgeEvent(this.env, this.ctx, 'session', 'fetch', async () => {
      if (request.headers.get('upgrade') === 'websocket') {
        const [client, server] = Object.values(new WebSocketPair());
        this.ctx.acceptWebSocket(server);
        return new Response(null, { status: 101, webSocket: client });
      }
      await this.ctx.storage.setAlarm(Date.now());
      return new Response('scheduled');
    });
  }

  override alarm(): Promise<void> {
    return edgeEvent(this.env, this.ctx, 'session', 'alarm', () => this.ctx.storage.put('alarm', true));
  }

  override webSocketMessage(socket: WebSocket, message: string): Promise<void> {
    return edgeEvent(this.env, this.ctx, 'session', 'websocket', async () => socket.send(message));
  }

  read(): Promise<boolean | undefined> {
    return edgeEvent(this.env, this.ctx, 'session', 'rpc', () => this.ctx.storage.get<boolean>('alarm'));
  }
}

export const worker = {
  async fetch(request, env, ctx) {
    const route = new URL(request.url).pathname;
    if (route === '/drain-proof') {
      const pending: Promise<unknown>[] = [];
      const proof = {
        waitUntil(promise: Promise<unknown>) {
          pending.push(promise);
          ctx.waitUntil(promise);
        },
      };
      const started = Date.now();
      const status = await edgeEvent(
        env,
        proof,
        'worker',
        'fetch',
        async () => new Response('masked', { status: 503 }),
      );
      await Promise.all(pending);
      return Response.json({ status: status.status, drains: pending.length, elapsed: Date.now() - started });
    }
    if (route === '/rejection-proof') {
      const failure = new Error('private-business-failure');
      let calls = 0;
      try {
        await edgeEvent(env, ctx, 'owner', 'rpc', async () => {
          calls++;
          throw failure;
        });
      } catch (error) {
        return Response.json({ sameFailure: error === failure, calls });
      }
      return new Response(null, { status: 500 });
    }
    const probe = env.PROBE.get(env.PROBE.idFromName('test'));
    return edgeEvent(route === '/disabled' ? {} : env, ctx, 'worker', 'fetch', async () => {
      if (route === '/disabled' || route === '/health') return new Response('ok');
      if (route === '/rpc') return Response.json((await probe.read()) ?? false);
      return probe.fetch(request);
    });
  },
} satisfies ExportedHandler<Env>;

export default worker;
