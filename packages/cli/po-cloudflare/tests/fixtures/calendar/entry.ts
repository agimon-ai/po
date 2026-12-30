/// <reference types="@cloudflare/workers-types" />
import type { FederationEnvelope, FederationFireRequest } from '@agimon-ai/po-core';
import { DurableObject } from 'cloudflare:workers';

import { createCloudCalendarClient } from '../../../src/composition/calendarFederation';
import { openCalendarAuthority, type OpenCalendarAuthority } from '../../../src/composition/cloudCalendar';
import { identityStub } from '../../../src/composition/cloudRouting';
import type { PoWorkerEnv } from '../../../src/composition/poSessionObject';

// Far ahead of real time, so workerd never fires a real alarm mid-test.
const clock = 4_000_000_000_000;
const token = () => `e30.${btoa(JSON.stringify({ exp: clock / 1000 + 600 }))}.signature`;

/** The org Calendar as the network object composes it, minus the network object's roster and host key. */
export class CalendarObject extends DurableObject<Env> {
  #instance = crypto.randomUUID();
  #directoryReads = 0;
  #errors: string[] = [];
  #calendar?: Promise<OpenCalendarAuthority>;

  #open() {
    return (this.#calendar ??= createCloudCalendarClient({
      storage: this.ctx.storage,
      hostId: 'cloud',
      issuer: 'https://identity.example',
      networkId: 'org',
      now: () => clock,
      fetch: (input, init) => identityStub(this.env).fetch(new Request(input, init)),
      sign: async () => 'fixture-signature',
      endpoint: async () => undefined,
    }).then((client) =>
      openCalendarAuthority({
        storage: this.ctx.storage,
        arm: async (at) => {
          if (at === undefined) await this.ctx.storage.deleteAlarm();
          else await this.ctx.storage.setAlarm(at);
        },
        hostId: 'cloud',
        now: () => clock,
        client,
        onError: (error) => {
          this.#errors.push(error instanceof Error ? error.message : String(error));
        },
        resolveSession: async () => undefined,
        resolveWorkspace: async () => ({ id: 'workspace', name: 'Workspace' }),
        directory: async () => {
          this.#directoryReads++;
          return { workspaces: [{ id: 'workspace', name: 'Workspace' }], sessions: [] };
        },
        createSession: async () => undefined,
        caller: (workspaceId, sessionId) => ({ workspaceId, sessionId }),
        session: () => {
          throw new Error('This fixture fires only to other hosts.');
        },
      }),
    ));
  }

  async calendar(operation: 'create' | 'list', input: unknown): Promise<Record<string, unknown>> {
    const owner = { level: 'workspace' as const, workspaceId: 'workspace' };
    return (await (await this.#open()).federated(operation, owner, input)) as Record<string, unknown>;
  }

  override async alarm() {
    await (await this.#open()).alarm();
  }

  async invokeAlarm() {
    await this.alarm();
  }

  async inspect() {
    return {
      instance: this.#instance,
      directoryReads: this.#directoryReads,
      errors: this.#errors,
      alarm: await this.ctx.storage.getAlarm(),
      outbox: this.ctx.storage.sql
        .exec<{ data: string }>('SELECT data FROM calendar_outbox')
        .toArray()
        .map((row) => JSON.parse(row.data)),
      history: this.ctx.storage.sql
        .exec<{ data: string }>('SELECT data FROM calendar_occurrences')
        .toArray()
        .map((row) => JSON.parse(row.data)),
    };
  }
}

export class IdentityObject extends DurableObject {
  override async fetch(): Promise<Response> {
    return Response.json({ token: token() });
  }
}

export class FireObject extends DurableObject {
  override async fetch(request: Request): Promise<Response> {
    const input = (await request.json()) as {
      grant: FederationEnvelope<'po/grant/v1'>;
      request: FederationFireRequest;
      mode: string;
    };
    return Response.json(await this.run(input.grant, input.request, input.mode));
  }
  async run(
    grant: FederationEnvelope<'po/grant/v1'>,
    request: FederationFireRequest,
    mode: string,
  ): Promise<Record<string, unknown>> {
    const calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
    const client = await createCloudCalendarClient({
      storage: this.ctx.storage,
      hostId: 'cloud',
      issuer: 'https://identity.example',
      networkId: 'org',
      now: () => clock,
      endpoint: async () => 'https://destination.example',
      sign: async () => 'fixture-signature',
      fetch: async (input, init) => {
        const call = new Request(input, init);
        calls.push({
          url: call.url,
          body: (await call.json()) as Record<string, unknown>,
          headers: Object.fromEntries(call.headers),
        });
        if (call.url.includes('delegated-token')) return Response.json({ token: token() });
        if (mode === 'offline') return new Response('unavailable', { status: 503 });
        return Response.json({ receiptId: 'receipt', firstAdmission: true, admittedAt: clock, sessionId: 'session' });
      },
    });
    await client.saveGrant('cloud/event', { ...grant, signature: 'old' });
    await client.saveGrant('cloud/event', grant);
    return { outcome: await client.fire('cloud/event', request), calls };
  }
}

interface Env extends Pick<PoWorkerEnv, 'PO_IDENTITY' | 'PO_IDENTITY_ISSUER'> {
  PO_WORKSPACES: DurableObjectNamespace<CalendarObject>;
  FIRE: DurableObjectNamespace<FireObject>;
}

export const worker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    // The generic RPC stub type hides these methods' promises, so name the ones this entry calls.
    const object = env.PO_WORKSPACES.get(env.PO_WORKSPACES.idFromName('org')) as unknown as Pick<
      CalendarObject,
      'calendar' | 'invokeAlarm' | 'inspect'
    >;
    const path = new URL(request.url).pathname;
    if (path === '/create') {
      try {
        return Response.json(await object.calendar('create', await request.json()));
      } catch {
        return Response.json({ error: 'Create refused' }, { status: 400 });
      }
    }
    if (path === '/list') return Response.json(await object.calendar('list', await request.json()));
    if (path === '/alarm') await object.invokeAlarm();
    if (path === '/fire') {
      const input = (await request.json()) as {
        grant: FederationEnvelope<'po/grant/v1'>;
        request: FederationFireRequest;
        mode: string;
      };
      return env.FIRE.get(env.FIRE.idFromName(input.mode)).fetch(
        new Request(request.url, { method: 'POST', body: JSON.stringify(input) }),
      );
    }
    return Response.json(await object.inspect());
  },
};
export default worker;
