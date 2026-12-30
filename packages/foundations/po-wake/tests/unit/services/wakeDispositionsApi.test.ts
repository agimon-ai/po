import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import {
  PO_API_CALLER_ACCESS_HEADER,
  PO_API_CALLER_DEVICE_ID_HEADER,
  PO_API_CALLER_FEDERATION_HEADER,
  PO_API_CALLER_LOCALITY_HEADER,
  PO_API_CALLER_STEP_UP_HEADER,
  type PoApiContext,
  type PoApi,
  type PoSessionStarter,
} from '@agimon-ai/po-core/packageApi';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { serverPlugin as dbPlugin } from '@agimon-ai/po-db/extensions/server';
import { scopedNamespace, createTestPoDb } from '@agimon-ai/po-db/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import contributions, { models } from '../../../generated/migrations';
import { admitted, serveStorage } from '../../wakeStorage';

const [migration] = contributions;
import { canonicalizeWakeOwnerPrincipal } from '../../../src/services/wakeDispositions';
import {
  createWakeDispositionsApiHandler,
  resolveWakeDispositionCallerFromRequest,
} from '../../../src/services/wakeDispositionsApi';
import { bindWakeOpportunityStore } from '../../../src/services/wakeOpportunityStore';
import { WAKE_ROOT_CONTRACT } from '../../../src/services/wakeRoot/type';

const OWNER = { workspaceId: 'ws-1', sessionId: 'sess-1' };
const ALICE: PoSessionStarter = { issuer: 'https://id.example.test', subject: 'alice' };
const BOB: PoSessionStarter = { issuer: 'https://id.example.test', subject: 'bob' };
const ALICE_PRINCIPAL = canonicalizeWakeOwnerPrincipal(ALICE.issuer, ALICE.subject);
const NOW = 1_700_000_000_000;

function federationHeaders(
  principal: { issuer: string; subject: string },
  access: 'owner' | 'member' = 'owner',
): Headers {
  const headers = new Headers();
  headers.set(PO_API_CALLER_LOCALITY_HEADER, 'remote');
  headers.set(PO_API_CALLER_DEVICE_ID_HEADER, 'dev-1');
  headers.set(PO_API_CALLER_STEP_UP_HEADER, 'verified');
  headers.set(PO_API_CALLER_ACCESS_HEADER, access);
  headers.set(
    PO_API_CALLER_FEDERATION_HEADER,
    JSON.stringify({
      principal,
      org: 'org-1',
      device: { keyId: 'key-1' },
    }),
  );
  return headers;
}

function localHeaders(): Headers {
  const headers = new Headers();
  headers.set(PO_API_CALLER_LOCALITY_HEADER, 'local');
  headers.set(PO_API_CALLER_STEP_UP_HEADER, 'not-required');
  return headers;
}

function remoteWithoutPrincipalHeaders(): Headers {
  const headers = new Headers();
  headers.set(PO_API_CALLER_LOCALITY_HEADER, 'remote');
  headers.set(PO_API_CALLER_DEVICE_ID_HEADER, 'dev-1');
  headers.set(PO_API_CALLER_STEP_UP_HEADER, 'verified');
  return headers;
}

function accountRelayHeaders(principal: { issuer: string; subject: string }): Headers {
  const headers = new Headers();
  headers.set(PO_API_CALLER_LOCALITY_HEADER, 'remote');
  headers.set(PO_API_CALLER_DEVICE_ID_HEADER, 'adm-1');
  headers.set(PO_API_CALLER_STEP_UP_HEADER, 'unavailable');
  headers.set(PO_API_CALLER_ACCESS_HEADER, 'member');
  headers.set(
    'x-po-api-caller-account-relay',
    JSON.stringify({
      protocolVersion: 1,
      issuer: principal.issuer,
      subject: principal.subject,
      org: 'org-1',
      hostId: 'host-1',
      enrollmentGeneration: 'gen-1',
      linkBinding: 'link-1',
      deviceAdmissionId: 'adm-1',
      grantEpoch: 'epoch-1',
    }),
  );
  return headers;
}

function postJson(path: string, body: unknown, headers?: Headers): Request {
  const reqHeaders = new Headers(headers);
  reqHeaders.set('content-type', 'application/json');
  return new Request(`https://session.local${path}`, {
    method: 'POST',
    headers: reqHeaders,
    body: JSON.stringify(body),
  });
}

async function openFixture() {
  const db = await createTestPoDb();
  const namespace = db.namespace(migration.prefix, { ownerPackage: '@agimon-ai/po-wake' });
  await namespace.migrate(migration.migrations, models);
  const store = bindWakeOpportunityStore(scopedNamespace(namespace));
  const registered = await store.register({
    owner: OWNER,
    itemId: 'item-1',
    ownerPrincipal: ALICE_PRINCIPAL,
    partitionKey: 'personal:alice',
    opportunityKey: 'opp:pr-1',
    evidenceRevision: 'rev-1',
    eligibleAt: NOW,
    expiresAt: NOW + 60 * 60_000,
  });
  expect(registered.created).toBe(true);
  return { db, store };
}

describe('wakeDispositionsApi', () => {
  it('allows verified owner dismiss, replay, and snooze against a real SQLite store', async () => {
    const { db, store } = await openFixture();
    try {
      const handler = createWakeDispositionsApiHandler({
        owner: OWNER,
        startedBy: ALICE,
        getStore: () => store,
        now: () => NOW,
      });

      const dismissRes = await handler.fetch(
        postJson(
          '/dismiss',
          { itemId: 'item-1', expectedRevision: 'rev-1', requestId: 'req-d-1' },
          federationHeaders(ALICE),
        ),
      );
      expect(dismissRes.status).toBe(200);
      expect(dismissRes.headers.get('cache-control')).toBe('no-store');
      const dismissJson = (await dismissRes.json()) as { status: string; disposition: { ownerPrincipal: string } };
      expect(dismissJson.status).toBe('applied');
      expect(dismissJson.disposition.ownerPrincipal).toBe(ALICE_PRINCIPAL);

      const replayRes = await handler.fetch(
        postJson(
          '/dismiss',
          { itemId: 'item-1', expectedRevision: 'rev-1', requestId: 'req-d-1' },
          federationHeaders(ALICE),
        ),
      );
      expect(replayRes.status).toBe(200);
      expect(((await replayRes.json()) as { status: string }).status).toBe('replayed');

      const snoozeRes = await handler.fetch(
        postJson(
          '/snooze',
          { itemId: 'item-1', expectedRevision: 'rev-1', until: NOW + 30 * 60_000, requestId: 'req-s-1' },
          federationHeaders(ALICE),
        ),
      );
      expect(snoozeRes.status).toBe(200);
      expect(((await snoozeRes.json()) as { status: string }).status).toBe('applied');
    } finally {
      await db.close();
    }
  });

  it('accepts host-bound admittedMember matching startedBy', async () => {
    const { db, store } = await openFixture();
    try {
      const handler = createWakeDispositionsApiHandler({
        owner: OWNER,
        startedBy: ALICE,
        getStore: () => store,
        now: () => NOW,
      });

      const res = await handler.fetch(
        postJson('/dismiss', { itemId: 'item-1', expectedRevision: 'rev-1', requestId: 'req-adm-1' }),
        ALICE,
      );
      expect(res.status).toBe(200);
      expect(((await res.json()) as { status: string }).status).toBe('applied');
    } finally {
      await db.close();
    }
  });

  it('fails closed for unauthenticated, local-without-principal, remote-without-principal, partial headers, and mismatched admittedMember', async () => {
    const { db, store } = await openFixture();
    try {
      const handler = createWakeDispositionsApiHandler({
        owner: OWNER,
        startedBy: ALICE,
        getStore: () => store,
        now: () => NOW,
      });
      const body = { itemId: 'item-1', expectedRevision: 'rev-1', requestId: 'req-deny-1' };

      const cases: Array<{ name: string; headers?: Headers; admittedMember?: PoSessionStarter }> = [
        { name: 'unauthenticated' },
        { name: 'local without principal', headers: localHeaders() },
        { name: 'remote without principal', headers: remoteWithoutPrincipalHeaders() },
        { name: 'partial header', headers: new Headers({ [PO_API_CALLER_LOCALITY_HEADER]: 'remote' }) },
        { name: 'mismatched admittedMember', headers: federationHeaders(ALICE), admittedMember: BOB },
      ];

      for (const testCase of cases) {
        const req = postJson('/dismiss', body, testCase.headers);
        expect(
          resolveWakeDispositionCallerFromRequest({
            request: req,
            admittedMember: testCase.admittedMember,
            startedBy: ALICE,
          }),
          testCase.name,
        ).toBeUndefined();

        const res = await handler.fetch(postJson('/dismiss', body, testCase.headers), testCase.admittedMember);
        expect(res.status, testCase.name).toBe(401);
        expect(((await res.json()) as { status: string }).status, testCase.name).toBe('unauthenticated');
      }
    } finally {
      await db.close();
    }
  });

  it('rejects voice/agent headers, cross-owner callers, and unattributed account-relay member callers', async () => {
    const { db, store } = await openFixture();
    try {
      const attributedHandler = createWakeDispositionsApiHandler({
        owner: OWNER,
        startedBy: ALICE,
        getStore: () => store,
        now: () => NOW,
      });
      const unattributedHandler = createWakeDispositionsApiHandler({
        owner: OWNER,
        getStore: () => store,
        now: () => NOW,
      });
      const body = { itemId: 'item-1', expectedRevision: 'rev-1', requestId: 'req-forbid-1' };

      const voiceHeaders = federationHeaders(ALICE);
      voiceHeaders.set('x-po-voice-actor', 'assistant');
      const voiceRes = await attributedHandler.fetch(postJson('/dismiss', body, voiceHeaders));
      expect(voiceRes.status).toBe(403);
      expect(((await voiceRes.json()) as { status: string }).status).toBe('forbidden_agent');

      const crossOwnerStartedBy = await attributedHandler.fetch(postJson('/dismiss', body, federationHeaders(BOB)));
      expect(crossOwnerStartedBy.status).toBe(403);
      expect(((await crossOwnerStartedBy.json()) as { status: string }).status).toBe('forbidden_owner');

      const crossOwnerStore = await unattributedHandler.fetch(postJson('/dismiss', body, federationHeaders(BOB)));
      expect(crossOwnerStore.status).toBe(403);
      expect(((await crossOwnerStore.json()) as { status: string }).status).toBe('forbidden_owner');

      const relayUnattributed = await unattributedHandler.fetch(postJson('/dismiss', body, accountRelayHeaders(ALICE)));
      expect(relayUnattributed.status).toBe(403);
      expect(((await relayUnattributed.json()) as { status: string }).status).toBe('forbidden_owner');
    } finally {
      await db.close();
    }
  });

  it('rejects body-provided identity, query params, bad methods/paths, malformed JSON, and store conflicts', async () => {
    const { db, store } = await openFixture();
    try {
      const handler = createWakeDispositionsApiHandler({
        owner: OWNER,
        startedBy: ALICE,
        getStore: () => store,
        now: () => NOW,
      });

      const injected = await handler.fetch(
        postJson(
          '/dismiss',
          { itemId: 'item-1', expectedRevision: 'rev-1', requestId: 'req-inj', ownerPrincipal: ALICE_PRINCIPAL },
          federationHeaders(ALICE),
        ),
      );
      expect(injected.status).toBe(403);
      expect(((await injected.json()) as { status: string }).status).toBe('caller_principal_rejected');

      const withQuery = await handler.fetch(
        postJson(
          '/dismiss?issuer=fake&subject=alice',
          { itemId: 'item-1', expectedRevision: 'rev-1', requestId: 'req-q' },
          federationHeaders(ALICE),
        ),
      );
      expect(withQuery.status).toBe(400);

      const getMethod = await handler.fetch(new Request('https://session.local/dismiss', { method: 'GET' }));
      expect(getMethod.status).toBe(405);
      expect(getMethod.headers.get('allow')).toBe('POST');

      const unknownPath = await handler.fetch(postJson('/other', {}, federationHeaders(ALICE)));
      expect(unknownPath.status).toBe(404);

      const badJson = await handler.fetch(
        new Request('https://session.local/dismiss', {
          method: 'POST',
          headers: federationHeaders(ALICE),
          body: 'not-json',
        }),
      );
      expect(badJson.status).toBe(400);

      const stale = await handler.fetch(
        postJson(
          '/dismiss',
          { itemId: 'item-1', expectedRevision: 'rev-999', requestId: 'req-stale' },
          federationHeaders(ALICE),
        ),
      );
      expect(stale.status).toBe(409);
      expect(((await stale.json()) as { status: string }).status).toBe('stale_revision');

      const missing = await handler.fetch(
        postJson(
          '/dismiss',
          { itemId: 'item-missing', expectedRevision: 'rev-1', requestId: 'req-miss' },
          federationHeaders(ALICE),
        ),
      );
      expect(missing.status).toBe(404);

      const pastUntil = await handler.fetch(
        postJson(
          '/snooze',
          { itemId: 'item-1', expectedRevision: 'rev-1', until: NOW - 1000, requestId: 'req-past' },
          federationHeaders(ALICE),
        ),
      );
      expect(pastUntil.status).toBe(400);
      expect(((await pastUntil.json()) as { status: string }).status).toBe('invalid_until');
    } finally {
      await db.close();
    }
  });

  it('fails closed with 503 when host opportunityStore is unavailable', async () => {
    const handler = createWakeDispositionsApiHandler({
      owner: OWNER,
      startedBy: ALICE,
      getStore: () => undefined,
      now: () => NOW,
    });
    const body = { itemId: 'item-1', expectedRevision: 'rev-1', requestId: 'req-unavail' };

    const unauth = await handler.fetch(postJson('/dismiss', body));
    expect(unauth.status).toBe(401);

    const injected = await handler.fetch(
      postJson('/dismiss', { ...body, principal: 'spoof' }, federationHeaders(ALICE)),
    );
    expect(injected.status).toBe(403);

    const auth = await handler.fetch(postJson('/dismiss', body, federationHeaders(ALICE)));
    expect(auth.status).toBe(503);
    expect(((await auth.json()) as { status: string }).status).toBe('store_unavailable');
  });

  it('discovers and invokes the packaged wake-dispositions route through PoServerScope with bound root.opportunities and trusted identity', async () => {
    const host = await PoServerScope.open('host');
    let cleanup: (() => void) | undefined;
    const routes: PoApi[] = [];
    const registration = () => ({ mounted: true, dispose: vi.fn() });
    const serverHost = (level: 'host' | 'session'): PoServerHostService =>
      ({
        scope: level,
        context: {
          scope: level,
          cwd: '/repo',
          onNotice: vi.fn(),
          ...(level === 'host'
            ? { sessionService: { scopes: () => [] } }
            : { workspaceId: OWNER.workspaceId, sessionId: OWNER.sessionId }),
        },
        registerApi: (route: PoApi) => (routes.push(route), registration()),
        registerChannel: registration,
        registerMethod: registration,
        mounted: () => [],
        mountedChannels: () => [],
      }) as unknown as PoServerHostService;
    try {
      cleanup = await serveStorage(host, serverHost('host'));

      await host.install(await admitted('host'));
      await host.install([dbPlugin]);
      await vi.waitFor(() => expect(host.resolve(WAKE_ROOT_CONTRACT)).toBeDefined());
      // The host mount no longer serves wake model settings; wake checks use the host fast model tier.
      expect(routes.map((entry) => entry.basePath)).toEqual([]);
      const wakeRoot = host.resolve(WAKE_ROOT_CONTRACT)!;
      expect(wakeRoot.opportunities).toBeDefined();
      await wakeRoot.opportunities!.register({
        owner: OWNER,
        itemId: 'item-route-1',
        ownerPrincipal: ALICE_PRINCIPAL,
        partitionKey: 'personal:alice',
        opportunityKey: 'opp:route-1',
        evidenceRevision: 'rev-1',
        eligibleAt: NOW,
        expiresAt: NOW + 60 * 60_000,
      });

      const session = await PoServerScope.open('session', host);
      try {
        await session.serve({ host: serverHost('session'), platform: createNodePlatform() });
        await session.bind(PoHeadlessHost, {
          forOwner() {
            return this;
          },
          context: { sessionId: OWNER.sessionId, environment: {}, client: { notify: vi.fn() } },
          registerCommand: registration,
          registerResource: registration,
          registerHook: registration,
          registerTool: registration,
          registerToolRestriction: registration,
          registerActivity: (activity: { start: () => void | (() => void) }) => {
            const stop = activity.start();
            return { mounted: true, dispose: () => (typeof stop === 'function' ? stop() : undefined) };
          },
        } as unknown as PoHeadlessHostService);
        await session.install(await admitted('session'));
        expect(routes.map((entry) => entry.basePath)).toEqual(['wake-dispositions']);
        const route = routes[0];
        const handler = route!.start({
          workspaceId: OWNER.workspaceId,
          sessionId: OWNER.sessionId,
          startedBy: ALICE,
        } as PoApiContext);
        try {
          const body = { itemId: 'item-route-1', expectedRevision: 'rev-1', requestId: 'req-route-1' };

          const unauth = await handler.fetch(postJson('/dismiss', body));
          expect(unauth.status).toBe(401);

          const spoofedVoiceHeaders = federationHeaders(ALICE);
          spoofedVoiceHeaders.set('x-po-voice-actor', 'assistant');
          const voiceDenied = await handler.fetch(postJson('/dismiss', body, spoofedVoiceHeaders));
          expect(voiceDenied.status).toBe(403);
          expect(((await voiceDenied.json()) as { status: string }).status).toBe('forbidden_agent');

          const partialHeader = new Headers({ [PO_API_CALLER_LOCALITY_HEADER]: 'remote' });
          const partialDenied = await handler.fetch(postJson('/dismiss', body, partialHeader));
          expect(partialDenied.status).toBe(401);

          const mismatched = await handler.fetch(postJson('/dismiss', body, federationHeaders(ALICE)), BOB);
          expect(mismatched.status).toBe(401);

          const injectedBody = await handler.fetch(
            postJson('/dismiss', { ...body, ownerPrincipal: ALICE_PRINCIPAL }, federationHeaders(ALICE)),
          );
          expect(injectedBody.status).toBe(403);
          expect(((await injectedBody.json()) as { status: string }).status).toBe('caller_principal_rejected');

          const crossOwner = await handler.fetch(postJson('/dismiss', body, federationHeaders(BOB)));
          expect(crossOwner.status).toBe(403);
          expect(((await crossOwner.json()) as { status: string }).status).toBe('forbidden_owner');

          const applied = await handler.fetch(postJson('/dismiss', body), ALICE);
          expect(applied.status).toBe(200);
          expect(((await applied.json()) as { status: string }).status).toBe('applied');

          const replayed = await handler.fetch(postJson('/dismiss', body, federationHeaders(ALICE)));
          expect(replayed.status).toBe(200);
          expect(((await replayed.json()) as { status: string }).status).toBe('replayed');
        } finally {
          handler.close();
        }
      } finally {
        await session.dispose();
      }
    } finally {
      await host.dispose();
      cleanup?.();
    }
  });
});
