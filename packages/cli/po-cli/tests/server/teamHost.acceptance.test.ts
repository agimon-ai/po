import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createIdentityHome, createIdentityPairing } from '@agimon-ai/po-auth-server';
import { AsyncContext, HostCrypto } from '@agimon-ai/po-contract';
import {
  AUTH_PAIRING_PROOF_PATH,
  identityProofFields,
  type FederationEnvelope,
  type IdentityProof,
} from '@agimon-ai/po-core';
import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { poProtocol } from '@agimon-ai/po-core/protocolTransport';
import { createNodePlatform, NodePlatformLive, nodeWebSecurityCrypto } from '@agimon-ai/po-host-node';
import { createRemoteRuntime, type RemoteRuntime } from '@agimon-ai/po-remote';
import { attestationBytes } from '@agimon-ai/po-web-security';
import { signEnvelope } from '@agimon-ai/po-web-security/deviceProof';
import { createClientHandshake } from '@agimon-ai/po-web-security/node';
import { Effect } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';

import { cliFederationPlatform } from '../../src/builders/server/federation';
import { serveHeadlessServer, type SessionShare } from '../../src/builders/server/headlessServer';
import { createTeamHost } from '../../src/builders/server/hostTeam';
import { remoteProtocolAcceptor } from '../../src/builders/server/runtime';
import { remoteStores } from './remoteStores';

const ISSUER = 'https://team.example';
const PUBLIC_ORIGIN = 'https://remote.example.com';
const TOKEN = 'attach-token';
const WORKSPACE = 'w';
const PEOPLE = 20;

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function key() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return { ...pair, spki: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') };
}

/** One request to the tunnel listener, as a paired device's browser or app sends it. */
function tunnel(
  port: number,
  body: unknown,
  cookie: string,
  pathname = '/api/remote/request',
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          host: 'remote.example.com',
          cookie,
          origin: PUBLIC_ORIGIN,
          'content-type': 'application/json',
          ...extraHeaders,
        },
      },
      async (response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of response) chunks.push(Buffer.from(chunk as Buffer));
        resolve(new Response(Buffer.concat(chunks), { status: response.statusCode }));
      },
    );
    request.on('error', reject);
    request.end(JSON.stringify(body));
  });
}

type Answer = { status: number; body: Record<string, unknown> };
type Person = {
  email: string;
  subject: string;
  cookie: string;
  device: ReturnType<typeof key>;
  deviceKeyId: string;
  /** A sealed request from this person's paired phone. */
  phone?: (method: string, target: string, body?: unknown, headers?: [string, string][]) => Promise<Answer>;
};

/** A real sign-in server, a real host with its remote gateway, and the team host wiring between them. */
async function fixture(issuerOrigin = ISSUER) {
  const directory = await mkdtemp(join(tmpdir(), 'po-team-host-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const sqlite = createNodePlatform().sqlite;
  const mail = new Map<string, string>();
  const invited: string[] = [];
  const home = await createIdentityHome(
    {
      issuer: issuerOrigin,
      cloud: false,
      jwtKeyWrap: 'acceptance-only-wrap-secret-0123456789',
      filename: join(directory, 'identity.sqlite'),
      invitationUrl: `${issuerOrigin}/invitations/`,
    },
    {
      crypto: nodeWebSecurityCrypto,
      sqlite,
      email: {
        async send(message) {
          mail.set(message.to, message.text);
        },
      },
      invited: async (invite) => {
        invited.push(invite.email);
      },
    },
  );
  cleanup.push(() => home.close());
  const pairing = createIdentityPairing(issuerOrigin, home);
  cleanup.push(async () => pairing.clear());

  const host = key();
  const notices: string[] = [];
  let remote: RemoteRuntime | undefined;
  let cockpit: Awaited<ReturnType<typeof serveHeadlessServer>> | undefined;
  const teamHost = createTeamHost({
    auditFile: join(directory, 'audit.jsonl'),
    onNotice: (message) => notices.push(message),
    remote: () => remote,
    cockpit: () => cockpit,
    refreshMs: 25,
  });
  cleanup.push(async () => teamHost.stop());
  // What the sign-in server's own extension does when it runs on this host.
  teamHost.service.setSource({
    issuer: issuerOrigin,
    team: (owner) => home.ownedTeam(owner),
    pairingAccount: pairing.consume,
    settings: async (subject, org) =>
      (await home.isOrgMember(subject, org)) ? { yaml: (await home.readMemberSettings(subject, org)).yaml } : undefined,
  });
  /** The browser or app talking to the sign-in server. Any change there may be a change of team. */
  const issuer = async (path: string, body?: unknown, cookie = ''): Promise<Response> => {
    const incoming = new Request(`${issuerOrigin}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'content-type': 'application/json',
        origin: issuerOrigin,
        'x-po-csrf': '1',
        ...(cookie ? { cookie } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const response = (await pairing.fetch(incoming)) ?? (await home.fetch(incoming));
    if (
      body !== undefined &&
      (response.ok || response.status >= 500) &&
      /^\/api\/auth\/(?:organization\/(?:create|delete|add-member|remove-member|update-member-role|accept-invitation|leave)|delete-user)$/u.test(
        path,
      )
    )
      teamHost.service.changed();
    return response;
  };

  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    manager: { closeSession: vi.fn(async () => undefined) } as never,
  });
  cleanup.push(() => hub.close());
  await hub.serveScope({ scope: 'workspace', workspaceId: WORKSPACE, workspaceRoot: '/repo', onNotice: vi.fn() });
  const shares = new Map<string, SessionShare>();
  cockpit = await serveHeadlessServer({
    protocol: poProtocol,
    headlessHub: hub,
    port: 0,
    token: TOKEN,
    teamMode: teamHost.teamMode,
    teamMember: teamHost.teamMember,
    audit: teamHost.audit,
    sessionShares: {
      get: (sessionId) => shares.get(sessionId),
      set: async (sessionId, share) => {
        shares.set(sessionId, share);
        return true;
      },
    },
    // The session itself is a stand-in; who started it comes from the caller the gateway named.
    createGeneralSession: async ({ startedBy }) => {
      const sessionId = randomUUID();
      hub.register({
        workspaceId: WORKSPACE,
        id: sessionId,
        name: 'Session',
        cwd: '/repo',
        createdAt: new Date().toISOString(),
        ...(startedBy === undefined ? {} : { startedBy }),
        host: {
          runtime: { exited: new Promise<number>(() => undefined) },
          host: undefined,
          preparePackages: () => undefined,
          activatePackages: async () => undefined,
          canDispatch: () => true,
          onPresentationFrame: () => () => undefined,
          respondToExtensionUi: () => false,
          dispose: async () => undefined,
        } as never,
      });
      return { sessionId };
    },
  });
  cleanup.push(() => cockpit!.close());

  remote = createRemoteRuntime({
    path: createNodePlatform().path,
    asyncContext: Effect.runSync(Effect.provide(AsyncContext, NodePlatformLive)),
    hostCrypto: Effect.runSync(Effect.provide(HostCrypto, NodePlatformLive)),
    createRemoteServer: (onRequest, tls) =>
      tls === undefined ? createServer(onRequest) : createHttpsServer(tls, onRequest),
    createWebSocketServer: (options) => new WebSocketServer(options),
    ...(await remoteStores(directory)),
    homeDirectory: directory,
    registrationToken: 'registration-token',
    bundleTrust: () => ({ publicKey: Buffer.alloc(32, 7).toString('base64url'), revision: 1 }),
    onNotice: (message) => notices.push(message),
    pairingAccount: teamHost.pairingAccount,
    publicAuth: {
      issuer: teamHost.issuer,
      fetch: async (request) => (await pairing.fetch(request)) ?? home.fetch(request),
    },
    forward: async (request) => {
      const from = new URL(request.url);
      const headers = new Headers(request.headers);
      headers.set('x-po-token', TOKEN);
      return fetch(new URL(`${from.pathname}${from.search}`, cockpit!.url), new Request(request, { headers }));
    },
    acceptProtocol: remoteProtocolAcceptor(() => cockpit),
    launchTunnel: async ({ acceptOrigin }) => {
      acceptOrigin?.(PUBLIC_ORIGIN);
      return { ok: true, publicOrigin: PUBLIC_ORIGIN, stop: async () => undefined };
    },
    federationPlatform: {
      ...cliFederationPlatform({
        sqlite,
        // The host reaches its own sign-in server and nothing else.
        fetch: async (input, init) => {
          const request = new Request(input, init);
          if (new URL(request.url).origin !== issuerOrigin) throw new Error(`Unexpected request to ${request.url}`);
          return home.fetch(request);
        },
        onNotice: (message) => notices.push(message),
        hub: { workspaces: () => hub.workspaces(), session: (id) => hub.session(id) },
        publicKey: () => host.spki,
        attest: (tag, fields) =>
          sign('sha256', attestationBytes(tag, fields), { key: host.privateKey, dsaEncoding: 'ieee-p1363' }).toString(
            'base64url',
          ),
      }),
      team: teamHost.team,
      memberSettings: teamHost.memberSettings,
    },
  });
  cleanup.push(() => remote!.close());
  await remote.remote.enable();

  /** Signs someone in with a mailed code and enrolls their phone's key with the sign-in server. */
  const signUp = async (index: number, enroll = true): Promise<Person> => {
    const email = `person-${index}@example.com`;
    expect((await issuer('/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' })).status).toBe(200);
    const otp = /\b\d{6}\b/.exec(mail.get(email) ?? '')?.[0];
    const signedIn = await issuer('/api/auth/sign-in/email-otp', { email, otp, name: `Person ${index}` });
    expect(signedIn.status, await signedIn.clone().text()).toBe(200);
    const { user } = (await signedIn.json()) as { user: { id: string } };
    const cookie = signedIn.headers.get('set-cookie')!.split(';')[0]!;
    const device = key();
    const deviceKeyId = `phone-${index}`;
    if (enroll) {
      const issuedAt = Date.now();
      const proof: IdentityProof = {
        deviceId: deviceKeyId,
        org: '',
        publicKey: device.spki,
        issuedAt,
        expiresAt: issuedAt + 60_000,
        nonce: randomUUID(),
        signature: '',
      };
      proof.signature = sign(
        'sha256',
        attestationBytes('po/identity-mint/v1', identityProofFields(issuerOrigin, user.id, 'enroll', proof)),
        { key: device.privateKey, dsaEncoding: 'ieee-p1363' },
      ).toString('base64url');
      const enrolled = await issuer('/api/auth/devices/enroll', proof, cookie);
      expect(enrolled.status, await enrolled.clone().text()).toBe(200);
    }
    return { email, subject: user.id, cookie, device, deviceKeyId };
  };

  /** Opens a sealed channel for a pairing already approved at the host. */
  const connectPairing = (session: { record: { id: string }; token: string }): NonNullable<Person['phone']> => {
    const handshake = createClientHandshake(nodeWebSecurityCrypto);
    const channel = handshake.accept(remote!.remote.channelPublicKey()!)!;
    expect(remote!.remote.openChannel(session.record.id, 'http', handshake.publicKey)).toBe(true);
    return async (method, target, body, headers = []) => {
      const sealed = channel.seal(
        Buffer.from(
          JSON.stringify({
            v: 1,
            method,
            target,
            headers: [['content-type', 'application/json'], ...headers],
            body: Buffer.from(body === undefined ? '' : JSON.stringify(body)).toString('base64'),
          }),
        ),
      );
      if (!sealed.ok) throw new Error('Could not seal the request.');
      const response = await tunnel(remote!.remote.tunnelPort()!, sealed.envelope, `__Host-po_device=${session.token}`);
      const opened = channel.open(await response.json());
      if (!opened.ok) throw new Error('Could not open the response.');
      const inner = JSON.parse(Buffer.from(opened.plaintext).toString('utf8')) as { status: number; body: string };
      const text = Buffer.from(inner.body, 'base64').toString('utf8');
      return {
        status: inner.status,
        body: (text.startsWith('{') ? JSON.parse(text) : { text }) as Record<string, unknown>,
      };
    };
  };

  /** Pairs a phone at the computer using the existing owner-approved QR flow. */
  const pair = (): NonNullable<Person['phone']> => {
    const minted = remote!.remote.mintPairing()!;
    const claim = remote!.remote.claim({
      code: minted.code,
      userAgent: 'Phone',
      edgeIp: undefined,
      sourceAddress: undefined,
    });
    if (!claim.ok) throw new Error('Could not claim the pairing.');
    remote!.remote.approve(claim.requestId);
    return connectPairing(remote!.remote.redeem(claim.requestId)!);
  };

  /**
   * What the phone app does after a QR scan when its person is signed in: enroll the device with the host, then
   * offer to claim it. Returns the host's answer to the claim.
   */
  const link = async (person: Person): Promise<Answer> => {
    const phone = pair();
    person.phone = phone;
    const state = (await phone('GET', '/api/remote')).body.state as {
      devices: { id: string; self?: boolean; createdAt: string }[];
    };
    const self = state.devices.find((device) => device.self)!;
    const pairedAt = Date.parse(self.createdAt);
    const identity = { issuer: issuerOrigin, subject: person.subject };
    const enrollment = signEnvelope(
      person.device.privateKey,
      'po/hub-enrollment/v1',
      {
        ...identity,
        pairingId: self.id,
        pairedAt,
        hostId: host.spki,
        hostPublicKey: host.spki,
        deviceKeyId: person.deviceKeyId,
        devicePublicKey: person.device.spki,
        issuedAt: pairedAt,
        expiresAt: pairedAt + 60_000,
      },
      nodeWebSecurityCrypto,
    );
    const enrolled = await phone('POST', '/api/remote/federation/enroll', { enrollment });
    if (enrolled.status !== 201) return enrolled;
    const hostEnrollment = enrolled.body.enrollment as FederationEnvelope<'po/hub-enrollment/v1'>;
    const claim = (networkId?: string) =>
      signEnvelope(
        person.device.privateKey,
        'po/hub-claim/v1',
        {
          ...identity,
          hostId: host.spki,
          hostPublicKey: host.spki,
          deviceKeyId: person.deviceKeyId,
          enrollment: hostEnrollment,
          ...(networkId ? { networkId } : {}),
          issuedAt: Date.now(),
          expiresAt: Math.min(Date.now() + 60_000, hostEnrollment.payload.expiresAt),
        },
        nodeWebSecurityCrypto,
      );
    const first = claim();
    const answer = await phone('POST', '/api/remote/federation/claim', { claim: first });
    if (answer.body.claimed !== true) return answer;
    // The owner's path: the sign-in server records the claim, names the network, lists the host, and the host
    // then learns its network.
    expect((await issuer('/api/auth/hubs/claim', { claim: first }, person.cookie)).status).toBe(200);
    const { networkId } = (await (await issuer('/api/networks/own-hub-link', {}, person.cookie)).json()) as {
      networkId: string;
    };
    const entry = signEnvelope(
      person.device.privateKey,
      'po/roster/v1',
      {
        networkId,
        hostId: host.spki,
        owner: identity,
        publicKey: host.spki,
        deviceKeyId: person.deviceKeyId,
        enrollmentGeneration: 1,
        voter: false,
        endpoints: [PUBLIC_ORIGIN],
        issuedAt: Date.now(),
        expiresAt: Date.now() + 3600_000,
      },
      nodeWebSecurityCrypto,
    );
    const listed = await issuer(`/api/networks/${networkId}/hosts`, { entry }, person.cookie);
    expect(listed.status, await listed.clone().text()).toBe(200);
    const linked = claim(networkId);
    expect((await issuer('/api/auth/hubs/claim', { claim: linked }, person.cookie)).status).toBe(200);
    return phone('POST', '/api/remote/federation/claim', { claim: linked });
  };

  const sessionsOf = async (person: Person): Promise<string[]> => {
    const listed = await person.phone!('GET', `/api/workspaces/${WORKSPACE}/sessions`);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    return (listed.body.sessions as { id: string }[]).map((session) => session.id).sort();
  };

  return {
    directory,
    home,
    issuer,
    signUp,
    pair,
    connectPairing,
    link,
    sessionsOf,
    teamHost,
    notices,
    invited,
    hostId: host.spki,
    remote,
  };
}

it('hosts a team of twenty on one Node server: join, private sessions, share, revoke, audit', async () => {
  const f = await fixture();
  const people: Person[] = [];
  for (let index = 0; index < PEOPLE; index++) people.push(await f.signUp(index));
  const [owner, ...teammates] = people as [Person, ...Person[]];

  // The owner pairs a phone and claims the computer while it is still theirs alone.
  expect((await f.link(owner)).body).toEqual({ claimed: true });
  // The host reads its owner's team once, and admits nobody it cannot name until it has.
  await vi.waitFor(() => expect(f.teamHost.teamMode()).toBe(false));
  const before = (await owner.phone!('POST', '/api/sessions', {})).body.sessionId as string;
  // A phone paired without an account works too, as on any personal host.
  const guest = f.pair();
  expect(await f.sessionsOf({ ...owner, phone: guest })).toEqual([before]);

  // The owner creates a team and invites nineteen people, who accept.
  const created = await f.issuer('/api/auth/organization/create', { name: 'Lab', slug: 'lab' }, owner.cookie);
  expect(created.status, await created.clone().text()).toBe(200);
  const team = (await created.json()) as { id: string };
  for (const person of teammates) {
    const invitation = await f.issuer(
      '/api/auth/organization/invite-member',
      { organizationId: team.id, email: person.email, role: 'member' },
      owner.cookie,
    );
    expect(invitation.status, await invitation.clone().text()).toBe(200);
    const { id } = (await invitation.json()) as { id: string };
    const accepted = await f.issuer('/api/auth/organization/accept-invitation', { invitationId: id }, person.cookie);
    expect(accepted.status, await accepted.clone().text()).toBe(200);
  }
  await vi.waitFor(() => expect(f.teamHost.teamMode()).toBe(true));

  // From now on the host admits nobody it cannot name: the account-free phone is out, the owner's is the owner's.
  expect((await guest('GET', `/api/workspaces/${WORKSPACE}/sessions`)).status).toBe(401);
  expect(await f.sessionsOf(owner)).toEqual([before]);
  expect((await owner.phone!('GET', '/api/remote/passkeys')).status).toBe(200);

  // Each teammate signs in on their phone and scans the host's QR code. Nothing is claimed.
  for (const person of teammates)
    expect((await f.link(person)).body, person.email).toEqual({ claimed: false, teammate: true });
  expect((await owner.phone!('GET', '/api/remote/passkeys')).status).toBe(200);
  // Someone with an account who is not on the team cannot bind a phone here, even once it is paired.
  const stranger = await f.signUp(PEOPLE);
  expect(await f.link(stranger)).toEqual({ status: 403, body: { error: 'Account enrollment refused.' } });
  expect((await stranger.phone!('GET', `/api/workspaces/${WORKSPACE}/sessions`)).status).toBe(401);

  // Everyone starts a session. Each sees their own and nobody else's.
  const mine = new Map<Person, string>();
  for (const person of teammates) {
    const started = await person.phone!('POST', '/api/sessions', {});
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    mine.set(person, started.body.sessionId as string);
  }
  for (const person of teammates) expect(await f.sessionsOf(person), person.email).toEqual([mine.get(person)]);
  expect(await f.sessionsOf(owner)).toEqual([before]);
  const [ann, bo, cy] = teammates as [Person, Person, Person];
  const session = (person: Person, rest = '') => `/api/workspaces/${WORKSPACE}/sessions/${mine.get(person)}${rest}`;
  expect((await bo.phone!('GET', session(ann))).status).toBe(404);
  expect((await owner.phone!('GET', session(ann))).status).toBe(404);
  // The host itself stays the owner's.
  expect((await ann.phone!('POST', '/api/remote/codes')).status).toBe(403);
  expect((await ann.phone!('POST', '/api/sessions', { cwd: '/etc' })).status).toBe(403);
  expect((await ann.phone!('GET', '/api/plugins/po/logins')).status).toBe(403);

  // Ann shows her session to the team and lets Bo act in it.
  const shared = await ann.phone!('PUT', session(ann, '/access'), { visibility: 'team', interact: [bo.subject] });
  expect(shared.status, JSON.stringify(shared.body)).toBe(200);
  expect(await f.sessionsOf(cy)).toEqual([mine.get(ann)!, mine.get(cy)!].sort());
  expect((await cy.phone!('GET', session(ann, '/access'))).body).toMatchObject({ visibility: 'team', level: 'view' });
  expect((await bo.phone!('GET', session(ann, '/access'))).body).toMatchObject({ level: 'interact' });
  expect((await cy.phone!('POST', session(ann, '/restart'))).status).toBe(403);
  expect((await bo.phone!('DELETE', session(ann))).status).toBe(403);
  expect((await cy.phone!('PUT', session(ann, '/access'), { visibility: 'private', interact: [] })).status).toBe(403);

  // She takes it back.
  expect((await ann.phone!('PUT', session(ann, '/access'), { visibility: 'private', interact: [] })).status).toBe(200);
  expect(await f.sessionsOf(cy)).toEqual([mine.get(cy)]);
  expect((await bo.phone!('GET', session(ann))).status).toBe(404);

  // Ann and Cy each save their own team settings, then hand this host a grant to read them, from the phone
  // each of them paired. Nobody else's settings come with it.
  const save = async (person: Person, yaml: string) => {
    const url = `${ISSUER}/api/account/settings?org=${team.id}`;
    const headers = { cookie: person.cookie, origin: ISSUER, 'x-po-csrf': '1', 'content-type': 'text/yaml' };
    const { hash, memberId } = (await (await f.home.fetch(new Request(url, { headers }))).json()) as {
      hash: string;
      memberId: string;
    };
    const saved = await f.home.fetch(
      new Request(`${url}&expectedHash=${hash}&expectedMemberId=${memberId}`, { method: 'PUT', headers, body: yaml }),
    );
    expect(saved.status, await saved.clone().text()).toBe(200);
  };
  const hand = async (person: Person, patch: Record<string, unknown> = {}, from = person) => {
    const issuedAt = Date.now();
    const proof: IdentityProof = {
      deviceId: from.deviceKeyId,
      org: team.id,
      issuedAt,
      expiresAt: issuedAt + 60_000,
      nonce: randomUUID(),
      signature: '',
    };
    proof.signature = sign(
      'sha256',
      attestationBytes('po/identity-mint/v1', identityProofFields(ISSUER, from.subject, 'mint', proof)),
      { key: from.device.privateKey, dsaEncoding: 'ieee-p1363' },
    ).toString('base64url');
    const minted = await f.issuer('/api/auth/identity-token', proof, from.cookie);
    expect(minted.status, await minted.clone().text()).toBe(200);
    const token = (await minted.json()) as string | { token: string };
    const grant = signEnvelope(
      person.device.privateKey,
      'po/grant/v1',
      {
        issuer: ISSUER,
        subject: person.subject,
        deviceKeyId: person.deviceKeyId,
        revocationEpoch: 0,
        grantId: randomUUID(),
        networkId: team.id,
        workspaceId: 'account',
        callingHostId: f.hostId,
        targetHostId: f.hostId,
        operations: ['settings.global.read'],
        constraints: {},
        notBefore: issuedAt,
        issuedAt,
        expiresAt: issuedAt + 3_600_000,
        redelegable: false as const,
        ...patch,
      },
      nodeWebSecurityCrypto,
    );
    return from.phone!('POST', '/api/network/settings-consent', grant, [
      ['x-po-identity-token', typeof token === 'string' ? token : token.token],
    ]);
  };
  const kept = async () =>
    (
      (await f.remote!.accountCall!('settings.global.read', {})) as {
        ok: boolean;
        code?: string;
        yaml?: string;
        binding: { subject: string; org: string };
      }[]
    ).map((answer) => [answer.binding.subject, answer.binding.org, answer.ok ? answer.yaml : answer.code]);
  // The phone learns which team this host admits, apart from the network of its owner's computers.
  const { network } = await f.remote!.networkComposition!();
  expect(network).toMatchObject({ hostId: f.hostId, team: team.id });
  expect(network!.networkId).not.toBe(team.id);
  await save(ann, 'voice:\n  language: de\n');
  await save(cy, 'voice:\n  language: fr\n');
  await save(bo, 'voice:\n  language: ja\n');
  expect(await kept()).toEqual([]);
  // Bo cannot hand over Ann's grant, and Ann cannot hand over one for the owner's network or another host.
  expect((await hand(ann, {}, bo)).status).toBe(403);
  expect((await hand(ann, { networkId: network!.networkId })).status).toBe(403);
  expect((await hand(ann, { targetHostId: 'po-cloud' })).status).toBe(403);
  expect(await kept()).toEqual([]);
  expect((await hand(ann)).status).toBe(200);
  expect((await hand(cy)).status).toBe(200);
  // Grants are read in the order their people are named, so compare without it.
  const both = await kept();
  expect(both).toHaveLength(2);
  expect(both).toContainEqual([ann.subject, team.id, 'voice:\n  language: de\n']);
  expect(both).toContainEqual([cy.subject, team.id, 'voice:\n  language: fr\n']);
  // The owner removes Cy from the team. Cy's phone is still paired, and reaches nothing.
  const removed = await f.issuer(
    '/api/auth/organization/remove-member',
    { organizationId: team.id, memberIdOrEmail: cy.email },
    owner.cookie,
  );
  expect(removed.status, await removed.clone().text()).toBe(200);
  await vi.waitFor(async () =>
    expect((await cy.phone!('GET', `/api/workspaces/${WORKSPACE}/sessions`)).status).toBe(401),
  );
  expect(await f.sessionsOf(ann)).toEqual([mine.get(ann)]);
  // Cy's copy of their settings ends with their place on the team. Ann's stays.
  const after = await kept();
  expect(after).toHaveLength(2);
  expect(after).toContainEqual([ann.subject, team.id, 'voice:\n  language: de\n']);
  expect(after).toContainEqual([cy.subject, team.id, 'removed']);
  expect(await kept()).toEqual([[ann.subject, team.id, 'voice:\n  language: de\n']]);

  // The audit log names who did what, and holds nothing secret.
  const audit = (await readFile(join(f.directory, 'audit.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(audit).toContainEqual(
    expect.objectContaining({
      actor: { issuer: ISSUER, subject: ann.subject, org: team.id },
      action: 'PUT',
      resource: session(ann, '/access'),
      outcome: 'allowed',
    }),
  );
  expect(audit).toContainEqual(
    expect.objectContaining({
      actor: { issuer: ISSUER, subject: cy.subject, org: team.id },
      action: 'PUT',
      resource: session(ann, '/access'),
      outcome: 'denied',
    }),
  );
  expect(JSON.stringify(audit)).not.toContain(TOKEN);
}, 120_000);

it.each([ISSUER, PUBLIC_ORIGIN])(
  'binds a cookie-authenticated account from %s to a host-approved narrow pairing, seals member access, and removes it live',
  async (issuerOrigin) => {
    const f = await fixture(issuerOrigin);
    const owner = await f.signUp(0);
    const member = await f.signUp(1, false);
    expect((await f.link(owner)).body).toEqual({ claimed: true });
    const created = await f.issuer('/api/auth/organization/create', { name: 'Lab', slug: 'lab' }, owner.cookie);
    expect(created.status).toBe(200);
    const org = ((await created.json()) as { id: string }).id;
    const invited = await f.issuer(
      '/api/auth/organization/invite-member',
      { organizationId: org, email: member.email, role: 'member' },
      owner.cookie,
    );
    expect(invited.status).toBe(200);
    const invitationId = ((await invited.json()) as { id: string }).id;
    expect((await f.issuer('/api/auth/organization/accept-invitation', { invitationId }, member.cookie)).status).toBe(
      200,
    );
    expect((await f.issuer('/api/auth/organization/set-active', { organizationId: org }, member.cookie)).status).toBe(
      200,
    );
    await vi.waitFor(() =>
      expect(f.teamHost.teamMember({ issuer: issuerOrigin, subject: member.subject, org })).toBe(true),
    );
    const cohosted = issuerOrigin === PUBLIC_ORIGIN;
    const port = f.remote!.remote.tunnelPort()!;
    const bootstrap = await tunnel(port, undefined, member.cookie, '/api/auth/bootstrap');
    expect(bootstrap.status).toBe(cohosted ? 200 : 404);
    if (cohosted)
      expect(await bootstrap.json()).toMatchObject({
        issuer: PUBLIC_ORIGIN,
        cloud: false,
        session: { userId: member.subject, org },
      });
    expect((await tunnel(f.remote!.remote.tunnelPort()!, {}, member.cookie, '/api/workspaces')).status).toBe(401);
    const ownersSession = await owner.phone!('POST', '/api/sessions', {});
    expect(ownersSession.status).toBe(201);
    const minted = f.remote!.remote.mintPairing()!;
    const claim = await tunnel(
      f.remote!.remote.tunnelPort()!,
      { code: minted.code, accountRequired: true },
      '',
      '/api/remote/pair',
    );
    expect(claim.status).toBe(202);
    const pending = (await claim.json()) as { requestId: string; hostPublicKey: string };
    expect(pending.hostPublicKey).toBe(f.hostId);
    expect(f.remote!.remote.approve(pending.requestId)).toBe('account-required');
    const proofRequest = { requestId: pending.requestId, hostPublicKey: pending.hostPublicKey };
    const proofResponse = cohosted
      ? await tunnel(port, proofRequest, member.cookie, AUTH_PAIRING_PROOF_PATH, { origin: 'po://', 'x-po-csrf': '1' })
      : await f.issuer(AUTH_PAIRING_PROOF_PATH, proofRequest, member.cookie);
    expect(proofResponse.status).toBe(200);
    const { proof } = (await proofResponse.json()) as { proof: string };
    const proofBody = { requestId: pending.requestId, proof };
    expect((await tunnel(f.remote!.remote.tunnelPort()!, proofBody, '', '/api/remote/pair/account')).status).toBe(202);
    expect((await tunnel(f.remote!.remote.tunnelPort()!, proofBody, '', '/api/remote/pair/account')).status).toBe(401);
    expect(f.remote!.remote.approve(pending.requestId)).toBe('approved');
    member.phone = f.connectPairing(f.remote!.remote.redeem(pending.requestId)!);
    expect(await f.sessionsOf(member)).toEqual([]);
    expect((await member.phone('POST', '/api/remote/codes')).status).toBe(403);
    expect((await member.phone('POST', '/api/remote/trusted-devices', {})).status).toBe(403);
    expect((await member.phone('POST', '/api/network/settings-consent', {})).status).toBe(403);
    const started = await member.phone('POST', '/api/sessions', {});
    expect(started.status).toBe(201);
    expect(await f.sessionsOf(member)).toEqual([started.body.sessionId]);
    expect(await f.sessionsOf(owner)).toEqual([ownersSession.body.sessionId]);
    const removed = await f.issuer(
      '/api/auth/organization/remove-member',
      { organizationId: org, memberIdOrEmail: member.email },
      owner.cookie,
    );
    expect(removed.status).toBe(200);
    expect((await member.phone('GET', `/api/workspaces/${WORKSPACE}/sessions`)).status).toBe(401);
    await vi.waitFor(async () =>
      expect((await owner.phone!('GET', `/api/workspaces/${WORKSPACE}/sessions`)).status).toBe(200),
    );
  },
  120_000,
);
