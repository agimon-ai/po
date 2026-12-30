import { generateKeyPairSync } from 'node:crypto';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import type { FederationCapabilities, FederationGrant, FederationProviderConsent } from '@agimon-ai/po-core';
import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { createTestPoDb, testNamespace } from '@agimon-ai/po-db/testing';
import { createFederationHomeAccess, FEDERATION_DB_PREFIX } from '@agimon-ai/po-federation';
import type { HubFederationPlatform } from '@agimon-ai/po-federation';
import type { HubTrustState } from '@agimon-ai/po-federation';
import migrationsPostgres from '@agimon-ai/po-federation/extensions/migrations.postgres';
import migrationsSqlite from '@agimon-ai/po-federation/extensions/migrations.sqlite';
import modelsPostgres from '@agimon-ai/po-federation/extensions/models.postgres';
import modelsSqlite from '@agimon-ai/po-federation/extensions/models.sqlite';
import { createNodePlatform, NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import {
  federationDigest as rawFederationDigest,
  signEnvelope as rawSignEnvelope,
} from '@agimon-ai/po-web-security/deviceProof';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createDefaultHubFederation } from '../../../src/services/hubFederation';
import { hostCrypto } from '../hostCrypto';

const federationDigest = (value: Parameters<typeof rawFederationDigest>[0]) =>
  rawFederationDigest(value, NodeWebSecurityCryptoLive);
const signEnvelope = <
  T extends Parameters<typeof rawSignEnvelope>[2],
  Tag extends Parameters<typeof rawSignEnvelope>[1],
>(
  privateKey: Parameters<typeof rawSignEnvelope>[0],
  tag: Tag,
  payload: T,
) => rawSignEnvelope(privateKey, tag, payload, NodeWebSecurityCryptoLive);

// C3's verifier has separate real-crypto coverage. These tests isolate owner C5 admission and durable consent state.
const OWNER = { issuer: 'https://issuer.example', subject: 'owner' };
const captured = vi.hoisted(() => ({
  access: undefined as Awaited<ReturnType<typeof createFederationHomeAccess>> | undefined,
  authorize: undefined as
    | undefined
    | ((
        caller: {
          principal: { issuer: string; subject: string };
          via?: unknown;
          org: string;
          device: { keyId: string };
        },
        input: {
          workspaceId: string;
          sessionId?: string;
          operation: string;
          body: string;
          method?: string;
          canonicalTarget?: string;
        },
        grant?: unknown,
      ) => Promise<boolean>),
}));
const boundary = vi.hoisted(() => ({
  principal: { issuer: 'https://issuer.example', subject: 'owner' },
  device: { keyId: 'device' },
  org: 'n',
  via: undefined as { callingHostId: string; grantId: string } | undefined,
}));
vi.mock('@agimon-ai/po-federation', async (original) => {
  const actual = await original<typeof import('@agimon-ai/po-federation')>();
  return {
    ...actual,
    createHubFederationBoundary: async (ports: {
      database: Parameters<typeof actual.createFederationReplayStore>[0];
      authorize: NonNullable<typeof captured.authorize>;
    }) => {
      captured.authorize = ports.authorize;
      captured.access = await actual.createFederationHomeAccess(ports.database);
      await actual.createFederationReplayStore(ports.database);
      return { verify: async () => boundary };
    },
  };
});
const pin = vi.hoisted(() => ({ publicKey: '', revocationEpoch: 0, canControl: true }));
vi.mock('../../../src/services/hubDeviceTrust', () => ({
  createHubDeviceTrust: () => ({
    canUnlink: async () => pin.canControl,
    canControl: async () => pin.canControl,
    pinnedDevice: () => pin,
  }),
  createHubQrEnrollment: () => undefined,
}));
const services: ReturnType<typeof createDefaultHubFederation>[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  pin.canControl = true;
  boundary.via = undefined;
  boundary.principal = OWNER;
  boundary.device = { keyId: 'device' };
});
const now = 1_000_000;
async function fixture(
  options: Partial<HubFederationPlatform> & { crossPersonExecutionEnabled?(): boolean } = {},
  packageName = 'calendar',
) {
  const device = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const rosterIssuer = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const rosterPublicKey = rosterIssuer.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  pin.publicKey = device.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  let state: HubTrustState = {
    hostId: 'home',
    publicKey: pin.publicKey,
    owner: boundary.principal,
    ownerNetworkId: 'n',
    issuers: [{ issuer: boundary.principal.issuer, jwks: { keys: [] }, rosterPublicKey }],
    pins: [
      { person: boundary.principal, deviceKeyId: 'device', publicKey: pin.publicKey, revocationEpoch: 0, source: 'qr' },
    ],
    usedProofs: [],
  };
  let consentRows: readonly FederationProviderConsent[] = [];
  const manifest: FederationCapabilities = {
    hostId: 'provider',
    networkId: 'n',
    issuedAt: now,
    expiresAt: now + 86400_000,
    templates: [],
    packages: [
      {
        name: packageName,
        version: '1',
        contractFingerprint: 'a'.repeat(64),
        operations: [{ scope: 'workspace', names: ['list', 'create'] }],
      },
    ],
  };
  let networkPorts: Parameters<NonNullable<HubFederationPlatform['network']>>[0] | undefined;
  const service = createDefaultHubFederation({
    hostCrypto,
    crypto: NodeWebSecurityCryptoLive,
    sqlite: createNodePlatform().sqlite,
    databaseFile: ':memory:',
    now: () => now,
    runEffect: Effect.runPromise,
    store: {
      read: () => state,
      save: (next) => {
        state = next;
        return true;
      },
    },
    publicKey: () => pin.publicKey,
    attest: () => 'signature',
    fetch: async () => new Response(null, { status: 503 }),
    resolve: async () => undefined,
    workspaceExists: (workspaceId) => workspaceId === 'w',
    // The pure package/operation validator is injected by the CLI and tested by po-network.
    validateProviderGrants: (grants) => ({ ok: true, expiresAt: Math.min(...grants.map((grant) => grant.expiresAt)) }),
    network: async (ports) => {
      networkPorts = ports;
      return {
        endpoints: () => ['https://provider.example'],
        hostKey: () => undefined,
        request: async () => undefined,
        close: async () => undefined,
        rosterHostIds: () => ['home', 'verified', 'unverified', 'expired'],
        manifest: async (id) => (id === 'unverified' || id === 'expired' ? undefined : manifest),
        providers: async (_workspaceId, _owner, consents) => {
          consentRows = consents;
          return [];
        },
        candidates: async () => [],
      };
    },
    ...options,
  });
  services.push(service);
  const payload = (operations: string[]): FederationGrant => ({
    ...boundary.principal,
    grantId: operations[0],
    deviceKeyId: 'device',
    networkId: 'n',
    workspaceId: 'w',
    callingHostId: 'home',
    targetHostId: 'provider',
    issuedAt: now,
    notBefore: now,
    expiresAt: now + 3600_000,
    redelegable: false,
    constraints: { package: packageName },
    operations,
  });
  const grants = [payload(['list']), payload(['create'])];
  const post = (values = grants, signingKey = device.privateKey) =>
    service.requestNetwork(
      new Request('https://home/api/network/workspaces/w/consents', {
        method: 'POST',
        body: JSON.stringify({
          providerHostId: 'provider',
          packageName,
          grants: values.map((p) => signEnvelope(signingKey, 'po/grant/v1', p)),
        }),
      }),
    );
  return {
    service,
    grants,
    post,
    networkPorts: () => networkPorts,
    rows: () => consentRows,
    manifest,
    device,
    rosterIssuer,
    state: () => state,
  };
}

it('requires explicit live workspace permissions and team membership for direct and delegated chat operations', async () => {
  const member = { issuer: OWNER.issuer, subject: 'participant' };
  let joined = true;
  const f = await fixture({
    team: () => ({
      issuer: OWNER.issuer,
      org: 'n',
      size: 2,
      role: (subject) => (joined && subject === member.subject ? 'member' : undefined),
    }),
  });
  await f.service.verify(new Request('https://home/'));
  const caller = { principal: member, org: 'n', device: { keyId: 'participant-device' } };
  const permits = (operation: string, via?: unknown, grant?: unknown) =>
    captured.authorize!({ ...caller, via }, { workspaceId: 'w', sessionId: 's', operation, body: '{}' }, grant);
  expect(await permits('chat.join')).toBe(false);
  await captured.access!.share('w', member, ['view']);
  for (const operation of ['chat.join', 'chat.read', 'chat.attachment', 'chat.observe'])
    expect(await permits(operation)).toBe(true);
  expect(await permits('chat.post')).toBe(false);
  await captured.access!.share('w', member, ['view', 'edit']);
  expect(await permits('chat.post')).toBe(true);
  expect(await permits('chat.prompt')).toBe(false);
  const via = { callingHostId: 'peer', grantId: 'delegated' };
  const grant = {
    ...f.grants[0],
    ...member,
    ...via,
    deviceKeyId: caller.device.keyId,
    constraints: {},
    operations: ['chat.post'],
  };
  expect(await permits('chat.post', via)).toBe(false);
  expect(await permits('chat.post', undefined, grant)).toBe(false);
  expect(await permits('chat.post', via, grant)).toBe(false);
  await captured.access!.consent('w', member, 'peer', ['chat.post']);
  expect(await permits('chat.post', via, grant)).toBe(true);
  expect(await permits('chat.post', via, { ...grant, grantId: 'other' })).toBe(false);
  expect(await permits('chat.post', via, { ...grant, constraints: { unknown: true } })).toBe(false);
  expect(await permits('chat.read', via, grant)).toBe(false);
  joined = false;
  expect(await permits('chat.post', via, grant)).toBe(false);
  expect(await permits('chat.observe')).toBe(false);
});

describe('home-hub provider consent admission', () => {
  it('uses migrated consent and pair tables without owning or initializing the injected connection', () =>
    exerciseAuthority('sqlite'));
  it('uses migrated consent and pair tables on PostgreSQL', { timeout: 30_000 }, () => exerciseAuthority('postgres'));
  async function exerciseAuthority(dialect: 'sqlite' | 'postgres') {
    const handle = await createTestPoDb(
      dialect === 'sqlite'
        ? await createNodePlatform().sqlite.open(':memory:', BACKGROUND_CONTEXT)
        : await openPgliteConnection(),
    );
    const database = handle.connection;
    const authority = await testNamespace(handle, dialect === 'sqlite' ? migrationsSqlite[0] : migrationsPostgres[0], {
      sqlite: modelsSqlite,
      postgres: modelsPostgres,
    });
    try {
      const exec = vi.spyOn(database, 'exec');
      const openAuthority = vi.fn(async () => authority);
      const f = await fixture({ openAuthority });
      expect((await f.post())?.status).toBe(201);
      expect((await f.post())?.status).toBe(201);
      expect(openAuthority).toHaveBeenCalledWith(':memory:');
      expect(exec).not.toHaveBeenCalled();
      expect(f.networkPorts()?.databaseFile).toBe(':memory:.network');
      expect(await database.all(`SELECT host FROM ${FEDERATION_DB_PREFIX}_provider_consents`)).toEqual([
        { host: 'provider' },
      ]);
      await database.run(
        `INSERT INTO ${FEDERATION_DB_PREFIX}_host_pair_grants VALUES ${dialect === 'sqlite' ? '(?, ?, ?)' : '($1, $2, $3)'}`,
        'home',
        'provider',
        '{}',
      );
      await f.networkPorts()!.removedHosts!([{ hostId: 'home', generation: 1 }]);
      await f.service.close();
      expect(await database.all(`SELECT host FROM ${FEDERATION_DB_PREFIX}_provider_consents`)).toEqual([]);
      expect(await database.all(`SELECT calling FROM ${FEDERATION_DB_PREFIX}_host_pair_grants`)).toEqual([]);
    } finally {
      await handle.close();
    }
  }

  it('sends central Calendar work to the grant issuer without cookies and refuses missing consent', async () => {
    const fetch = vi.fn<HubFederationPlatform['fetch']>(async () => Response.json({ jobs: [] }));
    const f = await fixture({ fetch, refreshGrant: async () => ({ token: 'delegation', expiresAt: now + 60_000 }) });
    const request = { operation: 'receive' as const, input: {} };
    await expect(f.service.client.calendarWorker!(request, 'missing')).rejects.toThrow('consent denied');
    expect(fetch).not.toHaveBeenCalled();
    const grant = signEnvelope(f.device.privateKey, 'po/grant/v1', {
      ...f.grants[0],
      operations: ['calendar.worker.receive'],
      constraints: { securityScope: 'scope', setupDigest: 'digest' },
    });
    await f.service.client.saveGrant('calendar/w', grant);
    expect(await f.service.client.calendarAuthorities!()).toEqual([
      { workId: 'calendar/w', workspaceId: 'w', securityScope: 'scope', setupDigest: 'digest' },
    ]);
    expect(await f.service.client.calendarWorker!(request, 'calendar/w')).toEqual({ jobs: [] });
    const [url, init] = fetch.mock.calls[0];
    expect(url instanceof URL ? url.href : url).toBe('https://issuer.example/api/calendar/worker/n/w');
    expect(init?.credentials).toBe('omit');
    expect(init?.redirect).toBe('manual');
    const headers = new Headers(init?.headers);
    expect(headers.get('x-po-identity-token')).toBe('delegation');
    expect(JSON.parse(headers.get('x-po-federation-envelope')!).payload.canonicalTarget).toBe(
      '/api/calendar/worker/n/w',
    );
    await expect(f.service.client.calendarWorker!({ operation: 'start', input: {} }, 'calendar/w')).rejects.toThrow(
      'consent denied',
    );
    fetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(f.service.client.calendarWorker!(request, 'calendar/w')).rejects.toThrow('(403)');
  });
  it('binds central Calendar calls to the saved workspace and exact method grant', async () => {
    const fetch = vi.fn<HubFederationPlatform['fetch']>(async () => Response.json({ ok: true, value: 'created' }));
    const f = await fixture({ fetch, refreshGrant: async () => ({ token: 'delegation', expiresAt: now + 60_000 }) });
    await f.service.client.saveGrant(
      'calendar/w',
      signEnvelope(f.device.privateKey, 'po/grant/v1', {
        ...f.grants[0],
        operations: ['calendar.call.writeSourced'],
      }),
    );
    const request = {
      workspaceId: 'w',
      owner: { level: 'workspace', workspaceId: 'w' },
      method: 'writeSourced',
      args: [],
    };
    expect(await f.service.client.calendarCall!(request, 'calendar/w')).toEqual({ ok: true, value: 'created' });
    expect(fetch.mock.calls[0][0]).toEqual(new URL('https://issuer.example/api/calendar/call/n/w'));
    await expect(f.service.client.calendarCall!({ ...request, workspaceId: 'other' }, 'calendar/w')).rejects.toThrow(
      'workspace consent denied',
    );
    await expect(f.service.client.calendarCall!({ ...request, method: 'create' }, 'calendar/w')).rejects.toThrow(
      'consent denied',
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('admits only pinned owner settings grants and uses the existing delegated refresh path', async () => {
    const refreshGrant = vi.fn(async () => ({ token: 'delegation', expiresAt: now + 3_600_000 }));
    const fetch = vi.fn<HubFederationPlatform['fetch']>(async () =>
      Response.json({ ok: true, yaml: '', binding: { ...boundary.principal, org: 'n' } }),
    );
    const f = await fixture({
      refreshGrant,
      fetch,
      network: async () => ({
        hostKey: () => pin.publicKey,
        endpoints: () => ['https://issuer.example'],
        request: async () => undefined,
        close: async () => undefined,
      }),
    });
    expect(await f.service.accountCall('settings.global.read', {})).toEqual([]);
    const payload: FederationGrant = {
      ...f.grants[0],
      workspaceId: 'account',
      operations: ['settings.global.read'],
      constraints: {},
    };
    const post = (grant = signEnvelope(f.device.privateKey, 'po/grant/v1', payload)) =>
      f.service.requestNetwork(
        new Request('https://home/api/network/settings-consent', {
          method: 'POST',
          body: JSON.stringify(grant),
        }),
      );
    pin.canControl = false;
    expect((await post())?.status).toBe(403);
    pin.canControl = true;
    expect((await post(signEnvelope(f.rosterIssuer.privateKey, 'po/grant/v1', payload)))?.status).toBe(403);
    expect((await post())?.status).toBe(200);
    expect(await f.service.accountCall('settings.global.read', {})).toMatchObject([{ ok: true }]);
    expect(refreshGrant).toHaveBeenCalledOnce();
    const headers = new Headers(fetch.mock.calls[0]![1]?.headers);
    expect(headers.get('x-po-identity-token')).toBe('delegation');
    expect(JSON.parse(headers.get('x-po-federation-envelope')!).payload).toMatchObject({
      grantId: payload.grantId,
      workspaceId: 'account',
      subject: 'owner',
    });
    delete f.state().owner;
    expect(await f.service.accountCall('settings.global.read', {})).toBeUndefined();
  });
  it("takes a team member's own settings grant from the device they paired, and reads each person apart", async () => {
    const mate = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const members: Record<string, string> = { owner: 'owner', mate: 'member' };
    const yaml: Record<string, string> = { owner: 'voice:\n  language: fr\n', mate: 'voice:\n  language: de\n' };
    const settings = vi.fn<NonNullable<HubFederationPlatform['memberSettings']>>(async (person, org) =>
      org === 'n' || members[person.subject] ? { yaml: yaml[person.subject] } : 'left',
    );
    const settingsGranted = vi.fn();
    let clock = now;
    const f = await fixture({
      refreshGrant: async () => ({ token: 'delegation', expiresAt: now + 3_600_000 }),
      // The team is its own organization, apart from the network of the owner's computers.
      team: () => ({
        issuer: OWNER.issuer,
        org: 'team',
        size: Object.keys(members).length,
        role: (subject) => members[subject],
      }),
      memberSettings: settings,
      settingsGranted,
      ...({ now: () => clock } as Partial<HubFederationPlatform>),
      network: async () => ({
        hostKey: () => pin.publicKey,
        request: async () => undefined,
        close: async () => undefined,
      }),
    });
    const pinned = {
      person: { issuer: OWNER.issuer, subject: 'mate' },
      deviceKeyId: 'mate-device',
      publicKey: mate.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
      revocationEpoch: 0,
      source: 'approval' as const,
    };
    f.state().pins.push(pinned);
    const grant = (subject: string, patch: Partial<FederationGrant> = {}): FederationGrant => ({
      ...f.grants[0],
      subject,
      deviceKeyId: subject === 'owner' ? 'device' : 'mate-device',
      grantId: `settings-${subject}`,
      networkId: 'team',
      targetHostId: 'home',
      workspaceId: 'account',
      operations: ['settings.global.read'],
      constraints: {},
      ...patch,
    });
    // Who the sealed channel says the device is.
    const paired = (subject: string, keyId = 'mate-device') => ({
      access: 'member' as const,
      caller: { principal: { issuer: OWNER.issuer, subject }, org: 'team', device: { keyId } },
    });
    const post = (
      key: typeof mate.privateKey,
      payload: FederationGrant,
      from?: ReturnType<typeof paired> | 'refused',
    ) =>
      f.service.requestNetwork(
        new Request('https://home/api/network/settings-consent', {
          method: 'POST',
          body: JSON.stringify(signEnvelope(key, 'po/grant/v1', payload)),
        }),
        from,
      );
    const read = () => f.service.accountCall('settings.global.read', {});
    const answer = (subject: string, org = 'team') => ({
      ok: true,
      yaml: yaml[subject],
      binding: { issuer: OWNER.issuer, subject, org },
    });
    const left = (subject: string) => ({ ...answer(subject), ok: false, yaml: undefined, code: 'removed' });
    // The owner's grant for their own network, as before.
    expect(
      (await post(f.device.privateKey, grant('owner', { networkId: 'n', targetHostId: 'provider' })))?.status,
    ).toBe(200);
    expect(settingsGranted).toHaveBeenCalledOnce();

    // From here the request proves nobody: only the paired device speaks.
    boundary.principal = { issuer: OWNER.issuer, subject: 'nobody' };
    const refusals: [typeof mate.privateKey, FederationGrant, (ReturnType<typeof paired> | 'refused')?][] = [
      // Not through a paired device, or through one the team refuses.
      [mate.privateKey, grant('mate')],
      [mate.privateKey, grant('mate'), 'refused'],
      // Someone the team does not list, another team, or a device this person never paired.
      [mate.privateKey, grant('zed'), paired('zed')],
      [mate.privateKey, grant('mate'), { ...paired('mate'), caller: { ...paired('mate').caller, org: 'other' } }],
      [mate.privateKey, grant('mate', { deviceKeyId: 'stolen' }), paired('mate', 'stolen')],
      // The grant is their own: signed by their device, naming them, this team and this host.
      [f.device.privateKey, grant('mate'), paired('mate')],
      [mate.privateKey, grant('owner', { deviceKeyId: 'mate-device' }), paired('mate')],
      [mate.privateKey, grant('mate', { networkId: 'n' }), paired('mate')],
      [mate.privateKey, grant('mate', { targetHostId: 'provider' }), paired('mate')],
      [mate.privateKey, grant('mate', { callingHostId: 'provider' }), paired('mate')],
    ];
    for (const refusal of refusals) expect((await post(...refusal))?.status).toBe(403);
    expect(await read()).toEqual([answer('owner', 'n')]);
    expect((await post(mate.privateKey, grant('mate'), paired('mate')))?.status).toBe(200);
    expect(await read()).toEqual([answer('owner', 'n'), answer('mate')]);
    expect(settings).toHaveBeenLastCalledWith({ issuer: OWNER.issuer, subject: 'mate' }, 'team');

    // The owner is on the team too, so their own phone may hand over their team settings, proof and all.
    boundary.principal = OWNER;
    expect((await post(f.device.privateKey, grant('owner'), paired('owner', 'device')))?.status).toBe(200);
    expect((await post(f.device.privateKey, grant('owner')))?.status).toBe(403);
    boundary.principal = { issuer: OWNER.issuer, subject: 'nobody' };
    expect(await read()).toEqual([answer('owner', 'n'), answer('mate'), answer('owner')]);

    // Unpairing the device ends the copy and the grant, as does leaving the team.
    f.state().pins.splice(f.state().pins.indexOf(pinned), 1);
    expect(await read()).toEqual([answer('owner', 'n'), left('mate'), answer('owner')]);
    expect(await read()).toEqual([answer('owner', 'n'), answer('owner')]);
    f.state().pins.push(pinned);
    expect((await post(mate.privateKey, grant('mate'), paired('mate')))?.status).toBe(200);
    delete members.mate;
    members.ann = 'member';
    expect(await read()).toEqual([answer('owner', 'n'), left('mate'), answer('owner')]);

    // A grant that has run out is no consent.
    members.mate = 'member';
    expect((await post(mate.privateKey, grant('mate', { expiresAt: now + 60_000 }), paired('mate')))?.status).toBe(200);
    expect(await read()).toEqual([answer('owner', 'n'), answer('mate'), answer('owner')]);
    clock = now + 60_000;
    expect(await read()).toEqual([answer('owner', 'n'), left('mate'), answer('owner')]);
    clock = now;

    // With the team gone, only the owner's own network is left.
    delete members.ann;
    delete members.mate;
    expect(await read()).toEqual([answer('owner', 'n'), left('owner')]);
  });
  it('stores verified grants, lists them with candidates, renews, and revokes', async () => {
    const f = await fixture();
    expect((await f.post())?.status).toBe(201);
    await f.service.workspaceProviders('w');
    expect(f.rows()).toHaveLength(1);
    expect(f.rows()[0]).toMatchObject({ providerHostId: 'provider', expiresAt: now + 3600_000 });
    const listed = await f.service.requestNetwork(new Request('https://home/api/network/workspaces/w/consents'));
    expect(await listed?.json()).toMatchObject({
      consents: [expect.objectContaining({ packageName: 'calendar' })],
      candidates: [],
    });
    f.grants.forEach((p) => {
      p.expiresAt += 1000;
    });
    expect((await f.post())?.status).toBe(201);
    const revoked = await f.service.requestNetwork(
      new Request('https://home/api/network/workspaces/w/consents/provider/calendar', { method: 'DELETE' }),
    );
    expect(revoked?.status).toBe(204);
    await f.service.workspaceProviders('w');
    expect(f.rows()).toEqual([]);
  });
  it.each([
    ['device key', { deviceKeyId: 'wrong' }],
    ['issuer', { issuer: 'https://wrong.example' }],
    ['subject', { subject: 'wrong' }],
    ['target host', { targetHostId: 'wrong' }],
    ['workspace', { workspaceId: 'wrong' }],
    ['network', { networkId: 'wrong' }],
    ['calling host', { callingHostId: 'wrong' }],
    ['expired', { expiresAt: now - 1 }],
    ['near expiry', { expiresAt: now + 29_999 }],
    ['future start', { notBefore: now + 30_001 }],
    ['future issuance', { issuedAt: now + 30_001, notBefore: now + 30_001 }],
    ['grant lifetime', { expiresAt: now + 31 * 86400_000 }],
    ['redelegation', { redelegable: true }],
  ])('refuses %s in either signed grant', async (_name, patch) => {
    const f = await fixture();
    for (const index of [0, 1]) {
      const values = structuredClone(f.grants);
      Object.assign(values[index], patch);
      expect((await f.post(values))?.status).toBe(400);
    }
  });
  it('refuses another signing key and an unpinned owner request', async () => {
    const f = await fixture();
    expect((await f.post(f.grants, generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey))?.status).toBe(
      400,
    );
    pin.canControl = false;
    expect((await f.post())?.status).toBe(403);
  });
  it('refuses consent without a current verified provider manifest', async () => {
    const f = await fixture();
    f.manifest.packages = [];
    const response = await f.post();
    expect(response?.status).toBe(400);
    expect(await response?.json()).toMatchObject({ error: 'A verified provider manifest is required' });
  });
});

it('cleans account authority only for a terminal receipt bound to the pinned host, key, owner and enrollment', async () => {
  const f = await fixture();
  await f.post();
  const removal = signEnvelope(f.device.privateKey, 'po/hub-removal/v1', {
    ...boundary.principal,
    hostId: 'home',
    hostPublicKey: pin.publicKey,
    deviceKeyId: 'device',
    nonce: 'durable-removal-operation',
    changes: [],
    issuedAt: now,
    expiresAt: now + 60_000,
  });
  const receipt = signEnvelope(f.rosterIssuer.privateKey, 'po/hub-removal-receipt/v1', {
    removal,
    removedAt: now,
    voterChange: 'not-required' as const,
    issuedAt: now,
    expiresAt: now + 86400_000,
  });
  const accept = (input: unknown) => f.service.acceptRemovalReceipt(input);
  expect(await accept({ ...receipt, signature: 'forged' })).toBe(false);
  expect(await accept({ status: 401, error: 'gone' })).toBe(false);
  for (const patch of [
    { hostId: 'other' },
    { hostPublicKey: 'other-key' },
    { enrollmentGeneration: 2 },
    { subject: 'other' },
  ]) {
    const changed = signEnvelope(f.device.privateKey, 'po/hub-removal/v1', { ...removal.payload, ...patch });
    expect(
      await accept(
        signEnvelope(f.rosterIssuer.privateKey, 'po/hub-removal-receipt/v1', { ...receipt.payload, removal: changed }),
      ),
    ).toBe(false);
  }
  expect(f.state().owner).toEqual(boundary.principal);
  expect(await accept(receipt)).toBe(true);
  expect(f.state()).toMatchObject({
    hostId: 'home',
    enrollmentGeneration: 1,
    removedEnrollments: [{ ...boundary.principal, generation: 1 }],
  });
  expect(f.state().owner).toBeUndefined();
  expect(await accept(receipt)).toBe(false);
  expect(await f.service.networkComposition()).toEqual({});
});

it('reports the claimed owner to the federation client, so the host can give its events to that person', async () => {
  const f = await fixture();
  expect(f.service.client.owner?.()).toEqual(f.state().owner);
  expect(f.service.client.owner?.()).toBeDefined();
  f.state().owner = undefined;
  expect(f.service.client.owner?.()).toBeUndefined();
});

it('advertises the generation the next enrollment must use, so a re-QR after removal can claim it', async () => {
  const f = await fixture();
  expect(f.service.federationHost()?.enrollmentGeneration).toBe(1);
  const state = f.state();
  state.enrollmentGeneration = 2;
  expect(f.service.federationHost()?.enrollmentGeneration).toBe(2);
  const owner = state.owner!;
  state.owner = undefined;
  state.removedEnrollments = [{ ...owner, generation: 2 }];
  expect(f.service.federationHost()?.enrollmentGeneration).toBe(3);
  state.removedEnrollments = [];
  state.enrollmentGeneration = undefined;
  expect(f.service.federationHost()?.enrollmentGeneration).toBe(1);
});

it('reports the enrollment generation with the network composition, so phones bind removals to it', async () => {
  const f = await fixture();
  expect(await f.service.networkComposition()).toEqual({
    network: { hostId: 'home', networkId: 'n', enrollmentGeneration: 1 },
  });
  const next = await fixture();
  next.state().enrollmentGeneration = 3;
  expect((await next.service.networkComposition()).network?.enrollmentGeneration).toBe(3);
});
it('joins an in-progress network generation close without retiring the same owner twice', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const close = vi.fn(() => gate);
  const network = vi.fn(async () => ({ hostKey: () => undefined, request: async () => undefined, close }));
  const { service } = await fixture({ network });
  await service.networkComposition();
  const closing = service.close();
  expect(service.close()).toBe(closing);
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  release();
  await closing;
  expect(network).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

it('the host fire route admits duplicate requests once and refuses a different destination', async () => {
  const admitFire = vi.fn(async () => 'session');
  const f = await fixture({ admitFire });
  boundary.via = { callingHostId: 'provider', grantId: 'fire-grant' };
  const fields = {
    record: { hostId: 'provider', recordId: 'event' },
    occurrenceId: 'occurrence',
    destinationHostId: 'home',
    workspaceId: 'w',
    title: 'Event',
    prompt: 'Do work',
  };
  const send = (destinationHostId = 'home') =>
    f.service.requestNetwork(
      new Request('https://home/api/network/fire', {
        method: 'POST',
        body: JSON.stringify({
          ...fields,
          destinationHostId,
          actionDigest: federationDigest(JSON.stringify({ ...fields, destinationHostId })),
        }),
      }),
    );
  const first = await send();
  expect(first?.status).toBe(200);
  expect(await first?.json()).toMatchObject({ firstAdmission: true, sessionId: 'session' });
  expect(await (await send())?.json()).toMatchObject({ firstAdmission: false, sessionId: 'session' });
  expect((await send('another-host'))?.status).toBe(403);
  expect(admitFire).toHaveBeenCalledOnce();
});

it.each([
  [45_000, 120_000],
  [120_000, 45_000],
  [600_000, 3600_000],
])('clamps C4 to token (%s) and grant (%s) expiry and the named destination', async (tokenLifetime, grantLifetime) => {
  const refreshGrant = vi.fn(async () => ({ token: 'delegated', expiresAt: now + tokenLifetime }));
  const request = vi.fn(async () =>
    Response.json({ receiptId: 'receipt', firstAdmission: true, admittedAt: now, sessionId: 'session' }),
  );
  const f = await fixture({ refreshGrant, fetch: request });
  const grant = {
    ...f.grants[0],
    operations: ['fire'],
    constraints: { package: '@agimon-ai/po-calendar', eventId: 'event' },
    expiresAt: now + grantLifetime,
  };
  await f.service.client.saveGrant('home/event', { tag: 'po/grant/v1', payload: grant, signature: 'device-signature' });
  const fire = {
    record: { hostId: 'home', recordId: 'event' },
    occurrenceId: 'occurrence',
    destinationHostId: 'provider',
    workspaceId: 'w',
    title: 'Event',
    prompt: 'Work',
    actionDigest: 'digest',
  };
  expect(await f.service.client.fire('home/event', fire)).toMatchObject({
    ok: true,
    receipt: { receiptId: 'receipt' },
  });
  expect(refreshGrant).toHaveBeenCalledOnce();
  const [url, init] = request.mock.calls[0] as unknown as [URL, RequestInit];
  expect(url.toString()).toBe('https://provider.example/api/network/fire');
  const headers = new Headers(init.headers);
  expect(headers.get('x-po-identity-token')).toBe('delegated');
  expect(JSON.parse(headers.get('x-po-federation-envelope')!)).toMatchObject({
    tag: 'po/host-request/v1',
    payload: {
      destinationHostId: 'provider',
      callingHostId: 'home',
      delegatedTokenHash: expect.any(String),
      grantId: grant.grantId,
      expiresAt: Math.min(now + 60_000, now + tokenLifetime, grant.expiresAt),
    },
  });
  expect(await f.service.client.fire('home/event', { ...fire, destinationHostId: 'elsewhere' })).toEqual({
    ok: false,
    reason: 'denied',
    retryable: false,
  });
  expect(request).toHaveBeenCalledOnce();
});

it('expires fire work even when the destination has no reachable endpoint', async () => {
  const emitPaused = vi.fn();
  const refreshGrant = vi.fn(async () => undefined);
  const f = await fixture({
    emitPaused,
    refreshGrant,
    network: async () => ({ hostKey: () => undefined, request: async () => undefined, close: async () => {} }),
  });
  const grant = { ...f.grants[0], operations: ['fire'], expiresAt: now - 1 };
  await f.service.client.saveGrant('home/event', { tag: 'po/grant/v1', payload: grant, signature: 'device-signature' });
  expect(
    await f.service.client.fire('home/event', {
      record: { hostId: 'home', recordId: 'event' },
      occurrenceId: 'occurrence',
      destinationHostId: 'provider',
      workspaceId: 'w',
      title: 'Event',
      prompt: 'Work',
      actionDigest: 'digest',
    }),
  ).toEqual({ ok: false, reason: 'grant-expired', retryable: false });
  expect(refreshGrant).not.toHaveBeenCalled();
  expect(emitPaused).toHaveBeenCalledWith(expect.objectContaining({ workId: 'home/event', reason: 'grant-expired' }));
});

it('unlinks idempotently, drops grants and network authority, and keeps local work', async () => {
  const sqlite = createNodePlatform().sqlite;
  let database: Awaited<ReturnType<typeof sqlite.open>> | undefined;
  const unlink = vi.fn(async () => undefined);
  const f = await fixture({
    sqlite: {
      ...sqlite,
      open: async (...args) => {
        database = await sqlite.open(...args);
        await database.exec("CREATE TABLE local_work (title TEXT); INSERT INTO local_work VALUES ('keep');");
        return database;
      },
    },
    network: async () => ({
      unlink,
      hostKey: () => undefined,
      request: async () => undefined,
      close: async () => undefined,
    }),
  });
  await f.service.client.saveGrant('saved', { tag: 'po/grant/v1', payload: f.grants[0], signature: 'signed' });
  pin.canControl = false;
  expect(await f.service.unlinkAccount('other')).toBe(false);
  pin.canControl = true;
  expect(await f.service.unlinkAccount('paired-owner')).toBe(true);
  expect(await f.service.unlinkAccount('paired-owner')).toBe(true);
  expect(unlink).toHaveBeenCalledTimes(2);
  expect(await database!.all('SELECT * FROM po_federation_work')).toEqual([]);
  expect(await database!.all('SELECT * FROM local_work')).toEqual([{ title: 'keep' }]);
  expect(await f.service.networkComposition()).toEqual({});
  await expect(
    f.service.client.saveGrant('again', { tag: 'po/grant/v1', payload: f.grants[0], signature: 'signed' }),
  ).rejects.toThrow('Unclaimed hub');
});

it('reads sharing on every mounted calendar request without reseeding a downgraded role', async () => {
  const sqlite = createNodePlatform().sqlite;
  let database: Awaited<ReturnType<typeof sqlite.open>> | undefined;
  const f = await fixture({ sqlite: { ...sqlite, open: async (...args) => (database = await sqlite.open(...args)) } });
  const request = (operation: string) =>
    f.service.requestNetwork(
      new Request(`https://home/api/network/workspaces/w/calendar/${operation}`, {
        method: 'POST',
        body: JSON.stringify({ destinationHostId: 'provider' }),
      }),
    );
  expect((await request('list'))?.status).toBe(200);
  const access = await (await import('@agimon-ai/po-federation')).createFederationHomeAccess(database!);
  await access.share('w', boundary.principal, ['view']);
  expect((await request('create'))?.status).toBe(403);
  expect((await request('list'))?.status).toBe(200);
  await access.share('w', boundary.principal, []);
  expect((await request('list'))?.status).toBe(403);
});

it('forwards the workspace history cursor and preserves the returned history page', async () => {
  const request = vi.fn(async () => Response.json({ occurrences: [{ id: 'run' }], cursor: 'next/page' }));
  const f = await fixture(
    { fetch: request, refreshGrant: async () => ({ token: 'delegated', expiresAt: now + 60_000 }) },
    '@agimon-ai/po-calendar',
  );
  f.grants[0].operations = ['calendar.workspace.history'];
  f.grants[1].operations = ['calendar.workspace.list'];
  expect((await f.post())?.status).toBe(201);
  const response = await f.service.requestNetwork(
    new Request('https://home/api/network/workspaces/w/calendar/history', {
      method: 'POST',
      body: JSON.stringify({ destinationHostId: 'provider', input: { id: 'event/id', cursor: 'old/page&x' } }),
    }),
  );
  expect(response?.status).toBe(200);
  expect(await response?.json()).toEqual([
    {
      hostId: 'provider',
      fetchedAt: now,
      status: 'ok',
      items: [{ occurrences: [{ id: 'run' }], cursor: 'next/page' }],
    },
  ]);
  expect((request.mock.calls[0] as unknown as [URL])[0].toString()).toBe(
    'https://provider.example/api/workspaces/w/plugins/calendar/events/event%2Fid/history?cursor=old%2Fpage%26x',
  );
});

it('inventories only roster manifests accepted by the verified manifest accessor', async () => {
  const f = await fixture();
  f.manifest.webPlugins = [{ packageName: 'calendar', pluginId: 'calendar', fingerprint: 'verified' }];
  const response = await f.service.requestNetwork(new Request('https://home/api/web-plugin-inventory'));
  expect(response?.headers.get('cache-control')).toBe('no-store');
  expect(await response?.json()).toEqual({
    networkId: 'n',
    hostId: 'home',
    webPlugins: { home: f.manifest.webPlugins, verified: f.manifest.webPlugins },
  });
});

describe('owner operation authorization', () => {
  const caller = (via?: { callingHostId: string; grantId: string }) => ({
    principal: OWNER,
    org: 'n',
    device: { keyId: 'device' },
    ...(via ? { via } : {}),
  });
  const authorize = async (
    operation: string,
    workspaceId: string,
    via?: { callingHostId: string; grantId: string },
  ) => {
    const f = await fixture();
    // Opening the service builds the boundary, which hands this test its authorizer.
    await f.service.requestNetwork(new Request('https://home/api/network/workspaces/w/consents'));
    return captured.authorize!(caller(via), { workspaceId, operation, body: '{}' });
  };

  it('allows the traced owner operations from the owner directly', async () => {
    expect(await authorize('roster.read', '')).toBe(true);
    expect(await authorize('voters', '')).toBe(true);
    expect(await authorize('coordinator.lease', '')).toBe(true);
    expect(await authorize('settings-consent', '')).toBe(true);
    expect(await authorize('host-pair-consent', '')).toBe(true);
    expect(await authorize('provider-consent', 'w')).toBe(true);
    expect(await authorize('sessions.list', 'w')).toBe(true);
  });

  it('denies an unknown host operation', async () => {
    expect(await authorize('unknown-operation', '')).toBe(false);
    expect(await authorize('configuration.genesis', '')).toBe(false);
  });

  it('denies a delegated caller on owner-only operations', async () => {
    const via = { callingHostId: 'provider', grantId: 'g' };
    expect(await authorize('roster.read', '', via)).toBe(false);
    expect(await authorize('provider-consent', 'w', via)).toBe(false);
    expect(await authorize('sessions.list', 'w', via)).toBe(false);
  });
});

it('requires session-bound execution grants, an explicit run share and live consent for direct and relayed requests', async () => {
  let generation = 1;
  let prepare: Parameters<NonNullable<HubFederationPlatform['network']>>[0]['prepareNetwork'];
  let recheck: (() => Promise<boolean>) | undefined;
  const f = await fixture({
    network: async (ports) => {
      prepare = ports.prepareNetwork;
      return {
        hostEnrollmentGeneration: () => generation,
        hostKey: () => undefined,
        request: async () => undefined,
        close: async () => undefined,
      };
    },
    execution: async (_request, _caller, _host, _workspace, consent) => {
      recheck = consent;
      return Response.json({ ok: true });
    },
  });
  await f.service.verify(new Request('https://home/'));
  const operation = 'execution.admit';
  const grant = {
    ...f.grants[0],
    callingHostId: 'provider',
    targetHostId: 'home',
    operations: [operation],
    constraints: { package: '@agimon-ai/po-network', sessionId: 's', parentGeneration: 4 },
  };
  boundary.via = { callingHostId: 'provider', grantId: grant.grantId };
  const body = JSON.stringify({ sessionId: 's', parentGeneration: 4, input: {} });
  const permits = (payload: FederationGrant) =>
    captured.authorize!(
      boundary,
      {
        workspaceId: 'w',
        operation,
        body,
        method: 'POST',
        canonicalTarget: '/api/network/workspaces/w/execution/admit',
      },
      payload,
    );
  expect(await permits(grant)).toBe(false);
  await captured.access!.share('w', OWNER, ['run']);
  expect(await permits(grant)).toBe(false);
  await captured.access!.consent('w', OWNER, 'provider', [operation]);
  expect(await permits(grant)).toBe(true);
  for (const constraints of [
    { ...grant.constraints, sessionId: 't' },
    { ...grant.constraints, parentGeneration: 5 },
    { ...grant.constraints, extra: true },
  ])
    expect(await permits({ ...grant, constraints })).toBe(false);
  const request = () =>
    new Request('https://home/api/network/workspaces/w/execution/admit', {
      method: 'POST',
      body,
      headers: { 'x-po-federation-grant': JSON.stringify({ payload: grant }) },
    });
  expect((await f.service.requestNetwork(request()))?.status).toBe(200);
  expect(await recheck?.()).toBe(true);
  const deliver = await prepare?.(request());
  expect((await deliver?.(new AbortController().signal))?.status).toBe(200);
  const stale = await prepare?.(request());
  generation = 2;
  expect((await stale?.(new AbortController().signal))?.status).toBe(403);
  expect(await recheck?.()).toBe(false);
  expect((await f.service.requestNetwork(request()))?.status).toBe(403);
  generation = 1;
  await captured.access!.consent('w', OWNER, 'provider', []);
  expect(await recheck?.()).toBe(false);
});

it('dispatches only the exact C5 session and operation over the signed federation transport', async () => {
  const request = vi.fn(async () => Response.json({ state: 'pending' }));
  const f = await fixture({
    refreshGrant: async () => ({ token: 'delegation', expiresAt: now + 60_000 }),
    network: async () => ({
      hostEnrollmentGeneration: () => 1,
      hostKey: () => pin.publicKey,
      transport: { request },
      request: async () => undefined,
      close: async () => undefined,
    }),
  });
  const grant = {
    ...f.grants[0],
    operations: ['execution.admit'],
    constraints: { package: '@agimon-ai/po-network', sessionId: 's', parentGeneration: 4 },
  };
  const input = {
    workId: 'execution/1',
    workspaceId: 'w',
    networkId: 'n',
    hostId: 'provider',
    operation: 'admit' as const,
    body: { sessionId: 's', parentGeneration: 4, input: {} },
  };
  await f.service.client.saveGrant(input.workId, signEnvelope(f.device.privateKey, 'po/grant/v1', grant));
  await expect(f.service.executionRequest({ ...input, operation: 'probe' })).rejects.toThrow('denied');
  await expect(f.service.executionRequest({ ...input, body: { ...input.body, parentGeneration: 5 } })).rejects.toThrow(
    'denied',
  );
  expect(request).not.toHaveBeenCalled();
  expect((await f.service.executionRequest(input)).status).toBe(200);
  expect(request).toHaveBeenCalledWith(
    { networkId: 'n', hostId: 'provider' },
    expect.objectContaining({
      url: 'https://po.local/api/network/workspaces/w/execution/admit',
      method: 'POST',
      body: JSON.stringify(input.body),
      headers: expect.arrayContaining([
        ['x-po-identity-token', 'delegation'],
        ['x-po-federation-envelope', expect.any(String)],
        ['x-po-federation-grant', expect.any(String)],
      ]),
    }),
    expect.any(AbortSignal),
  );
});

it('requires exact directory C5, view ACL, live consent and both C6 generations at relay delivery', async () => {
  let generation = 1;
  let prepare: Parameters<NonNullable<HubFederationPlatform['network']>>[0]['prepareNetwork'];
  const directoryResponse = vi.fn(() => Response.json({ sessions: [] }));
  const f = await fixture({
    network: async (ports) => {
      prepare = ports.prepareNetwork;
      return {
        directoryResponse,
        hostEnrollmentGeneration: () => generation,
        hostKey: () => undefined,
        request: async () => undefined,
        close: async () => undefined,
      };
    },
  });
  await f.service.verify(new Request('https://home/'));
  const operation = 'directory.discover';
  const constraints = { package: '@agimon-ai/po-network', sessionId: 's', parentGeneration: 4 };
  const grant = {
    ...f.grants[0],
    callingHostId: 'provider',
    targetHostId: 'home',
    operations: [operation],
    constraints,
  };
  boundary.via = { callingHostId: 'provider', grantId: grant.grantId };
  const input = { kind: 'sessions', workspaceId: 'w', groupIds: ['g' + '1'.repeat(64)] };
  const body = JSON.stringify({ sessionId: 's', parentGeneration: 4, input });
  const permits = (payload: FederationGrant) =>
    captured.authorize!(
      boundary,
      {
        workspaceId: 'w',
        operation,
        body,
        method: 'POST',
        canonicalTarget: '/api/network/workspaces/w/directory/discover',
      },
      payload,
    );
  expect(await permits(grant)).toBe(false);
  await captured.access!.share('w', OWNER, ['view']);
  expect(await permits(grant)).toBe(false);
  await captured.access!.consent('w', OWNER, 'provider', [operation]);
  expect(await permits(grant)).toBe(true);
  for (const change of [
    { operations: ['execution.probe'] },
    { operations: [operation, 'execution.admit'] },
    { constraints: { ...constraints, parentGeneration: 2 } },
    { constraints: { ...constraints, extra: true } },
    { targetEnrollmentGeneration: 2 },
    { callingEnrollmentGeneration: 2 },
  ])
    expect(await permits({ ...grant, ...change })).toBe(false);
  const request = () =>
    new Request('https://home/api/network/workspaces/w/directory/discover', {
      method: 'POST',
      body,
      headers: { 'x-po-federation-grant': JSON.stringify({ payload: grant }) },
    });
  const deliver = async () => (await prepare?.(request()))?.(new AbortController().signal);
  expect((await deliver())?.status).toBe(200);
  expect(directoryResponse).toHaveBeenCalledWith('provider', input);
  const stale = await prepare?.(request());
  generation = 2;
  expect((await stale?.(new AbortController().signal))?.status).toBe(403);
  generation = 1;
  await captured.access!.consent('w', OWNER, 'provider', []);
  expect((await deliver())?.status).toBe(403);
  expect(directoryResponse).toHaveBeenCalledTimes(1);
});

it('sends only authorized directory snapshots over the transport and discards a rotated result', async () => {
  let generation = 1;
  let discover: Parameters<NonNullable<HubFederationPlatform['network']>>[0]['discoverDirectory'];
  const request = vi.fn(async () => Response.json({ sessions: [] }));
  const f = await fixture(
    {
      refreshGrant: async () => ({ token: 'delegation', expiresAt: now + 60000 }),
      network: async (ports) => {
        discover = ports.discoverDirectory;
        return {
          hostEnrollmentGeneration: () => generation,
          hostKey: () => pin.publicKey,
          manifest: async () => f.manifest,
          transport: { request },
          request: async () => undefined,
          close: async () => undefined,
        };
      },
    },
    '@agimon-ai/po-network',
  );
  const operation = 'directory.discover';
  f.manifest.packages[0].operations[0].names = [operation];
  const grant = {
    ...f.grants[0],
    operations: [operation],
    constraints: { package: '@agimon-ai/po-network', sessionId: 's', parentGeneration: 4 },
  };
  expect((await f.post([grant]))?.status).toBe(201);
  const input = { kind: 'sessions' as const, workspaceId: 'w', groupIds: ['g' + '1'.repeat(64)] };
  const send = (sessionId: string) =>
    discover?.('provider', { sessionId, parentGeneration: 4, input }, new AbortController().signal);
  expect(await send('wrong')).toBeUndefined();
  expect(request).not.toHaveBeenCalled();
  expect(await send('s')).toEqual({ sessions: [] });
  expect(request).toHaveBeenCalledWith(
    { networkId: 'n', hostId: 'provider' },
    expect.objectContaining({ url: 'https://po.local/api/network/workspaces/w/directory/discover' }),
    expect.any(AbortSignal),
  );
  request.mockImplementationOnce(async () => {
    generation = 2;
    return Response.json({ sessions: [{ name: 'private' }] });
  });
  expect(await send('s')).toBeUndefined();
});

it('checks cross-person signed action, target and rollout again after token refresh before exporting a brief', async () => {
  let enabled = false;
  const request = vi.fn(async () => Response.json({ state: 'pending' }));
  const peer = { issuer: OWNER.issuer, subject: 'peer' };
  const f = await fixture({
    crossPersonExecutionEnabled: () => enabled,
    refreshGrant: async () => {
      enabled = false;
      return { token: 'delegation', expiresAt: now + 60000 };
    },
    network: async () => ({
      hostEnrollmentGeneration: () => 1,
      hostKey: () => pin.publicKey,
      roster: () => ({
        expiresAt: now + 60000,
        hosts: [
          { hostId: 'home', owner: OWNER, enrollmentGeneration: 1 },
          { hostId: 'provider', owner: peer, enrollmentGeneration: 1 },
        ],
      }),
      transport: { request },
      request: async () => undefined,
      close: async () => {},
    }),
  });
  const admission = {
    kind: 'session',
    workspaceId: 'w',
    placement: { mode: 'host', target: { hostId: 'provider', networkId: 'n' } },
    name: 'work',
    brief: 'private',
    attemptId: 'one',
  };
  const grant = {
    ...f.grants[0],
    callingEnrollmentGeneration: 1,
    targetEnrollmentGeneration: 1,
    orgIncarnation: 1,
    orgRoleRevision: 1,
    orgRevocationEpoch: 0,
    operations: ['execution.admit'],
    constraints: {
      package: '@agimon-ai/po-network',
      sessionId: 's',
      parentGeneration: 1,
      providerSubject: 'peer',
      attemptId: 'one',
      actionDigest: federationDigest(JSON.stringify(admission)),
    },
  };
  const input = {
    workId: 'grant',
    workspaceId: 'w',
    networkId: 'n',
    hostId: 'provider',
    operation: 'admit' as const,
    body: { sessionId: 's', parentGeneration: 1, input: admission },
  };
  await f.service.client.saveGrant(input.workId, signEnvelope(f.device.privateKey, 'po/grant/v1', grant));
  await expect(f.service.executionRequest(input)).rejects.toThrow('denied');
  enabled = true;
  await expect(
    f.service.executionRequest({ ...input, body: { ...input.body, input: { ...admission, brief: 'changed' } } }),
  ).rejects.toThrow('denied');
  await expect(f.service.executionRequest(input)).rejects.toThrow('denied');
  expect(request).not.toHaveBeenCalled();
  enabled = true;
  expect((await f.service.executionRequest(input)).status).toBe(200);
  expect(request).toHaveBeenCalledTimes(1);
});
